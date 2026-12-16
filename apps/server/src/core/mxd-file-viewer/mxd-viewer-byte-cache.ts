import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { WebBundleManifestSummary } from './mxd-file-viewer.types';

export type SupportedEncoding = 'br' | 'gzip';

export interface PrecompressedPayload {
  raw: Buffer;
  mimeType: string;
  br?: Buffer;
  gzip?: Buffer;
}

export interface CachedHtmlEntry {
  kind: 'html';
  payload: PrecompressedPayload;
  bytes: number;
  expiresAt: number;
}

export interface CachedBundleEntry {
  kind: 'web_bundle';
  files: Map<string, PrecompressedPayload>;
  bytes: number;
  expiresAt: number;
}

export type CachedRevisionEntry = CachedHtmlEntry | CachedBundleEntry;

export interface ByteCacheOptions {
  maxTotalBytes?: number;
  ttlMs?: number;
}

const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024; // 64 MiB cap
const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MIN_COMPRESS_BYTES = 1024;

function isCompressibleMime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return (
    lower.startsWith('text/') ||
    lower.startsWith('application/json') ||
    lower.startsWith('application/javascript') ||
    lower.startsWith('image/svg+xml')
  );
}

export function negotiateEncoding(
  acceptEncodingHeader: string | undefined,
): SupportedEncoding | null {
  if (!acceptEncodingHeader) return null;
  const lower = acceptEncodingHeader.toLowerCase();
  // Prefer brotli when supported (better ratio than gzip and native in all modern browsers)
  if (/\bbr\b/.test(lower) && !/\bbr\s*;\s*q=0(?:\.0+)?\b/.test(lower)) {
    return 'br';
  }
  if (/\bgzip\b/.test(lower) && !/\bgzip\s*;\s*q=0(?:\.0+)?\b/.test(lower)) {
    return 'gzip';
  }
  return null;
}

/**
 * Bounded in-memory LRU cache with single-flight deduplication and lazy
 * pre-compression (br/gzip) for IMMUTABLE attachment revisions
 * (keyed by `${revisionId}:${sha256}`).
 *
 * Security invariant: callers MUST only read from this cache AFTER live
 * per-request authorisation (`verifyGrantLive`) has succeeded.
 */
export class MxdViewerByteCache {
  private readonly maxTotalBytes: number;
  private readonly ttlMs: number;
  private readonly entries = new Map<string, CachedRevisionEntry>();
  private readonly inFlight = new Map<string, Promise<CachedRevisionEntry>>();
  private currentBytes = 0;

  constructor(opts: ByteCacheOptions = {}) {
    this.maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  }

  static keyFor(revisionId: string, sha256: string): string {
    return `${revisionId}:${sha256}`;
  }

  /**
   * Return raw or cached pre-compressed buffer for the requested encoding.
   * Pre-compressed buffers are computed ONCE per immutable revision and reused
   * on every subsequent request with zero per-request CPU cost.
   */
  encodePayload(
    entry: CachedRevisionEntry,
    payload: PrecompressedPayload,
    acceptEncoding?: string,
  ): { buffer: Buffer; contentEncoding: SupportedEncoding | null } {
    if (
      payload.raw.length < MIN_COMPRESS_BYTES ||
      !isCompressibleMime(payload.mimeType)
    ) {
      return { buffer: payload.raw, contentEncoding: null };
    }

    const enc = negotiateEncoding(acceptEncoding);
    if (!enc) {
      return { buffer: payload.raw, contentEncoding: null };
    }

    if (enc === 'br') {
      if (!payload.br) {
        const compressed = brotliCompressSync(payload.raw, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          },
        });
        if (compressed.length < payload.raw.length) {
          payload.br = compressed;
          entry.bytes += compressed.length;
          this.currentBytes += compressed.length;
        }
      }
      if (payload.br) {
        return { buffer: payload.br, contentEncoding: 'br' };
      }
      return { buffer: payload.raw, contentEncoding: null };
    }

    if (!payload.gzip) {
      const compressed = gzipSync(payload.raw, { level: 6 });
      if (compressed.length < payload.raw.length) {
        payload.gzip = compressed;
        entry.bytes += compressed.length;
        this.currentBytes += compressed.length;
      }
    }
    if (payload.gzip) {
      return { buffer: payload.gzip, contentEncoding: 'gzip' };
    }
    return { buffer: payload.raw, contentEncoding: null };
  }

  get(key: string): CachedRevisionEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.delete(key);
      return undefined;
    }
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  setHtml(key: string, buffer: Buffer): CachedHtmlEntry {
    const entry: CachedHtmlEntry = {
      kind: 'html',
      payload: { raw: buffer, mimeType: 'text/html; charset=utf-8' },
      bytes: buffer.length,
      expiresAt: Date.now() + this.ttlMs,
    };
    this.put(key, entry);
    return entry;
  }

  setBundle(
    key: string,
    rawFiles: Map<string, { buffer: Buffer; mimeType: string }>,
  ): CachedBundleEntry {
    const files = new Map<string, PrecompressedPayload>();
    let bytes = 0;
    for (const [relPath, item] of rawFiles.entries()) {
      files.set(relPath, { raw: item.buffer, mimeType: item.mimeType });
      bytes += item.buffer.length;
    }
    const entry: CachedBundleEntry = {
      kind: 'web_bundle',
      files,
      bytes,
      expiresAt: Date.now() + this.ttlMs,
    };
    this.put(key, entry);
    return entry;
  }

  async getOrLoad(
    key: string,
    loader: () => Promise<CachedRevisionEntry>,
  ): Promise<CachedRevisionEntry> {
    const cached = this.get(key);
    if (cached) return cached;

    const existingFlight = this.inFlight.get(key);
    if (existingFlight) return existingFlight;

    const promise = loader()
      .then((loaded) => {
        this.put(key, loaded);
        return loaded;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  delete(key: string): void {
    const prev = this.entries.get(key);
    if (!prev) return;
    this.entries.delete(key);
    this.currentBytes = Math.max(0, this.currentBytes - prev.bytes);
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
    this.currentBytes = 0;
  }

  get totalBytes(): number {
    return this.currentBytes;
  }

  get size(): number {
    return this.entries.size;
  }

  private put(key: string, entry: CachedRevisionEntry): void {
    if (entry.bytes > this.maxTotalBytes) {
      return;
    }

    this.delete(key);
    this.evictExpired();

    while (
      this.currentBytes + entry.bytes > this.maxTotalBytes &&
      this.entries.size > 0
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }

    this.entries.set(key, entry);
    this.currentBytes += entry.bytes;
  }

  private evictExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries.entries()) {
      if (now > entry.expiresAt) {
        this.entries.delete(key);
        this.currentBytes = Math.max(0, this.currentBytes - entry.bytes);
      }
    }
  }
}

export type WebBundleLoaderManifest = WebBundleManifestSummary;
