import * as path from 'path';
import * as JSZip from 'jszip';
import {
  ClassificationResult,
  PASSIVE_PREVIEW_LIMITS,
  ViewerKind,
  WEB_BUNDLE_LIMITS,
  WebBundleFileEntry,
  WebBundleManifestSummary,
} from './mxd-file-viewer.types';

const BUNDLE_ALLOWED_MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
};

const PASSIVE_KIND_BY_EXT: Record<
  string,
  'markdown' | 'text' | 'csv' | 'tsv' | 'json'
> = {
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.txt': 'text',
  '.log': 'text',
  '.csv': 'csv',
  '.tsv': 'tsv',
  '.json': 'json',
};

const NATIVE_KIND_BY_EXT: Record<string, 'pdf' | 'image' | 'audio' | 'video'> =
  {
    '.pdf': 'pdf',
    '.png': 'image',
    '.jpg': 'image',
    '.jpeg': 'image',
    '.webp': 'image',
    '.gif': 'image',
    '.mp3': 'audio',
    '.wav': 'audio',
    '.ogg': 'audio',
    '.m4a': 'audio',
    '.mp4': 'video',
    '.mov': 'video',
    '.webm': 'video',
  };

const FORMULA_PREFIX_RE = /^[=+\-@]/;

export function getBundleMimeType(filePath: string): string | null {
  const ext = path.posix.extname(filePath).toLowerCase();
  return BUNDLE_ALLOWED_MIME_BY_EXT[ext] ?? null;
}

export function isExplicitWebBundleFilename(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith('.webbundle.zip') || lower.endsWith('.bundle.zip');
}

export function normalizeBundleRelativePath(raw: string): string | null {
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null;
  // Reject control characters
  if (/[\x00-\x1f\x7f]/.test(raw)) return null;
  if (raw.startsWith('/')) return null;

  const trimmed = raw.replace(/^\.\//, '');
  if (!trimmed || trimmed.endsWith('/')) return null;

  const segments = trimmed.split('/');
  if (segments.length > WEB_BUNDLE_LIMITS.MAX_DEPTH) return null;

  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
  }

  return segments.join('/');
}

function isSymlinkEntry(entry: JSZip.JSZipObject): boolean {
  const unixPermissions = (entry as any).unixPermissions;
  if (typeof unixPermissions !== 'number') return false;
  return (unixPermissions & 0o170000) === 0o120000;
}

function isIgnoredMetadataEntry(rawName: string): boolean {
  const parts = rawName.split('/');
  return (
    rawName.startsWith('__MACOSX/') ||
    parts.some((p) => p === '.DS_Store' || p === 'Thumbs.db')
  );
}

function getRawZipEntryName(entry: JSZip.JSZipObject): string {
  const raw = (entry as any).unsafeOriginalName;
  return typeof raw === 'string' && raw.length > 0 ? raw : entry.name;
}

/**
 * Fast metadata-only classification that avoids reading attachment bytes from
 * storage for non-ZIP formats and oversized generic ZIPs.
 * Returns `null` when a `.zip` within the archive size limit must be inspected
 * for an explicit `mxd-bundle.json` manifest or web-bundle structure.
 */
export function classifyAttachmentMeta(
  fileName: string,
  fileExt: string,
  fileSize: number,
): ClassificationResult | null {
  const ext = (fileExt || path.extname(fileName)).toLowerCase();

  if (ext === '.html' || ext === '.htm') {
    if (fileSize <= 0) {
      return {
        viewerKind: 'html',
        manifest: null,
        validationError: 'HTML file is empty.',
      };
    }
    return {
      viewerKind: 'html',
      manifest: null,
      validationError: null,
    };
  }

  if (ext === '.zip') {
    if (fileSize > WEB_BUNDLE_LIMITS.MAX_ARCHIVE_BYTES) {
      if (isExplicitWebBundleFilename(fileName)) {
        return {
          viewerKind: 'web_bundle',
          manifest: null,
          validationError: `Web bundle archive exceeds the ${Math.round(
            WEB_BUNDLE_LIMITS.MAX_ARCHIVE_BYTES / (1024 * 1024),
          )} MB limit.`,
        };
      }
      return {
        viewerKind: 'download_only',
        manifest: null,
        validationError: null,
      };
    }
    return null;
  }

  if (PASSIVE_KIND_BY_EXT[ext]) {
    return {
      viewerKind: PASSIVE_KIND_BY_EXT[ext],
      manifest: null,
      validationError: null,
    };
  }

  if (NATIVE_KIND_BY_EXT[ext]) {
    return {
      viewerKind: NATIVE_KIND_BY_EXT[ext],
      manifest: null,
      validationError: null,
    };
  }

  return {
    viewerKind: 'download_only',
    manifest: null,
    validationError: null,
  };
}

/**
 * Classify an attachment by filename/extension and (for .zip) inspect whether
 * it is an explicit web bundle or a generic ZIP download.
 */
export async function classifyAttachmentBytes(
  fileName: string,
  fileExt: string,
  buffer: Buffer,
): Promise<ClassificationResult> {
  const fast = classifyAttachmentMeta(fileName, fileExt, buffer.length);
  if (fast) return fast;
  return inspectZipArchive(fileName, buffer);
}

export async function inspectZipArchive(
  fileName: string,
  buffer: Buffer,
): Promise<ClassificationResult> {
  const explicitByName = isExplicitWebBundleFilename(fileName);

  if (buffer.length > WEB_BUNDLE_LIMITS.MAX_ARCHIVE_BYTES) {
    if (explicitByName) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Web bundle archive exceeds the ${Math.round(
          WEB_BUNDLE_LIMITS.MAX_ARCHIVE_BYTES / (1024 * 1024),
        )} MB limit.`,
      };
    }
    return {
      viewerKind: 'download_only',
      manifest: null,
      validationError: null,
    };
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    if (explicitByName) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: 'Archive is not a valid ZIP file.',
      };
    }
    return {
      viewerKind: 'download_only',
      manifest: null,
      validationError: null,
    };
  }

  const rawEntries = Object.values(zip.files).filter(
    (entry) => !entry.dir && !isIgnoredMetadataEntry(getRawZipEntryName(entry)),
  );

  // Detect optional single top-level wrapper folder
  let rootPrefix = '';
  if (rawEntries.length > 0) {
    const firstRawName = getRawZipEntryName(rawEntries[0]);
    const firstSlash = firstRawName.indexOf('/');
    if (firstSlash > 0) {
      const candidate = firstRawName.slice(0, firstSlash + 1);
      if (
        !candidate.startsWith('..') &&
        !candidate.startsWith('/') &&
        rawEntries.every((e) => getRawZipEntryName(e).startsWith(candidate))
      ) {
        rootPrefix = candidate;
      }
    }
  }

  const manifestEntry = rawEntries.find((entry) => {
    const rawName = getRawZipEntryName(entry);
    const rel = rootPrefix ? rawName.slice(rootPrefix.length) : rawName;
    return rel === WEB_BUNDLE_LIMITS.MANIFEST_FILENAME;
  });

  // Generic ZIP without explicit manifest or explicit .webbundle.zip/.bundle.zip filename
  if (!manifestEntry && !explicitByName) {
    return {
      viewerKind: 'download_only',
      manifest: null,
      validationError: null,
    };
  }

  if (rawEntries.length === 0) {
    return {
      viewerKind: 'web_bundle',
      manifest: null,
      validationError: 'Web bundle archive is empty.',
    };
  }

  if (rawEntries.length > WEB_BUNDLE_LIMITS.MAX_ENTRIES) {
    return {
      viewerKind: 'web_bundle',
      manifest: null,
      validationError: `Web bundle contains ${rawEntries.length} entries, exceeding the limit of ${WEB_BUNDLE_LIMITS.MAX_ENTRIES}.`,
    };
  }

  let entryPath = 'index.html';
  if (manifestEntry) {
    try {
      const manifestRaw = await manifestEntry.async('nodebuffer');
      if (manifestRaw.length > 64 * 1024) {
        return {
          viewerKind: 'web_bundle',
          manifest: null,
          validationError: 'mxd-bundle.json exceeds 64 KB size limit.',
        };
      }
      const parsed = JSON.parse(manifestRaw.toString('utf8'));
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.type !== 'mxd-web-bundle' ||
        parsed.version !== 1
      ) {
        return {
          viewerKind: 'web_bundle',
          manifest: null,
          validationError:
            'Invalid mxd-bundle.json: expected {"type":"mxd-web-bundle","version":1,"entry":"index.html"}.',
        };
      }
      if (parsed.entry !== undefined) {
        if (typeof parsed.entry !== 'string') {
          return {
            viewerKind: 'web_bundle',
            manifest: null,
            validationError: 'Invalid mxd-bundle.json: entry must be a string.',
          };
        }
        const normalizedEntry = normalizeBundleRelativePath(parsed.entry);
        if (!normalizedEntry) {
          return {
            viewerKind: 'web_bundle',
            manifest: null,
            validationError: `Invalid web bundle entry path: ${parsed.entry}`,
          };
        }
        entryPath = normalizedEntry;
      }
    } catch (err: any) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Invalid mxd-bundle.json: ${err?.message || 'parse error'}`,
      };
    }
  }

  const entryExt = path.posix.extname(entryPath).toLowerCase();
  if (entryExt !== '.html' && entryExt !== '.htm') {
    return {
      viewerKind: 'web_bundle',
      manifest: null,
      validationError: 'Web bundle entry point must be an .html or .htm file.',
    };
  }

  const seenPaths = new Set<string>();
  const validatedFiles: WebBundleFileEntry[] = [];
  let totalUnpackedBytes = 0;

  for (const entry of rawEntries) {
    const rawName = getRawZipEntryName(entry);
    if (isSymlinkEntry(entry)) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Web bundle contains a symbolic link (${rawName}), which is not permitted.`,
      };
    }

    const stripped = rootPrefix
      ? rawName.slice(rootPrefix.length)
      : rawName;
    const normalized = normalizeBundleRelativePath(stripped);
    if (!normalized) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Web bundle contains an unsafe or overly deep path: ${rawName}`,
      };
    }

    if (seenPaths.has(normalized)) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Web bundle contains a duplicate path: ${normalized}`,
      };
    }
    seenPaths.add(normalized);

    const mimeType = getBundleMimeType(normalized);
    if (!mimeType) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Web bundle contains a disallowed file type: ${normalized}`,
      };
    }

    // Check declared header sizes before inflating to reject obvious zip bombs early
    const internalData = (entry as any)._data;
    const declaredUncompressed =
      typeof internalData?.uncompressedSize === 'number'
        ? internalData.uncompressedSize
        : 0;
    const declaredCompressed =
      typeof internalData?.compressedSize === 'number'
        ? internalData.compressedSize
        : 0;

    if (declaredUncompressed > WEB_BUNDLE_LIMITS.MAX_ENTRY_UNPACKED_BYTES) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Bundle file ${normalized} exceeds the per-file unpacked limit.`,
      };
    }
    if (
      declaredUncompressed > WEB_BUNDLE_LIMITS.RATIO_MIN_UNPACKED_BYTES &&
      declaredCompressed > 0 &&
      declaredUncompressed / declaredCompressed >
        WEB_BUNDLE_LIMITS.MAX_COMPRESSION_RATIO
    ) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Bundle file ${normalized} exceeds the maximum safe compression ratio.`,
      };
    }

    // Read bounded bytes to measure true unpacked length
    let actualSize = 0;
    try {
      actualSize = await readBoundedEntrySize(
        entry,
        WEB_BUNDLE_LIMITS.MAX_ENTRY_UNPACKED_BYTES,
      );
    } catch (err: any) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError:
          err?.message || `Failed to inspect bundle file ${normalized}.`,
      };
    }

    if (
      actualSize > WEB_BUNDLE_LIMITS.RATIO_MIN_UNPACKED_BYTES &&
      declaredCompressed > 0 &&
      actualSize / declaredCompressed > WEB_BUNDLE_LIMITS.MAX_COMPRESSION_RATIO
    ) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Bundle file ${normalized} exceeds the maximum safe compression ratio.`,
      };
    }

    totalUnpackedBytes += actualSize;
    if (totalUnpackedBytes > WEB_BUNDLE_LIMITS.MAX_TOTAL_UNPACKED_BYTES) {
      return {
        viewerKind: 'web_bundle',
        manifest: null,
        validationError: `Web bundle expanded size exceeds the ${Math.round(
          WEB_BUNDLE_LIMITS.MAX_TOTAL_UNPACKED_BYTES / (1024 * 1024),
        )} MB limit.`,
      };
    }

    validatedFiles.push({
      path: normalized,
      zipEntryName: entry.name,
      size: actualSize,
      compressedSize: declaredCompressed,
      mimeType,
    });
  }

  if (!seenPaths.has(entryPath)) {
    return {
      viewerKind: 'web_bundle',
      manifest: null,
      validationError: `Web bundle entry point "${entryPath}" was not found in the archive.`,
    };
  }

  const manifest: WebBundleManifestSummary = {
    entry: entryPath,
    rootPrefix,
    fileCount: validatedFiles.length,
    totalUnpackedBytes,
    explicitSource: manifestEntry ? 'manifest' : 'filename',
    files: validatedFiles,
  };

  return {
    viewerKind: 'web_bundle',
    manifest,
    validationError: null,
  };
}

async function readBoundedEntrySize(
  entry: JSZip.JSZipObject,
  maxBytes: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    const stream = entry.nodeStream();
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes && !settled) {
        settled = true;
        (stream as any).destroy?.();
        reject(
          new Error(
            `Bundle file ${entry.name} exceeds the per-file unpacked limit.`,
          ),
        );
      }
    });
    stream.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    stream.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(total);
      }
    });
  });
}

export async function extractWebBundleFile(
  archiveBuffer: Buffer,
  manifest: WebBundleManifestSummary,
  relativePath: string,
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const normalized = normalizeBundleRelativePath(relativePath);
  if (!normalized) return null;

  const fileMeta = manifest.files.find((f) => f.path === normalized);
  if (!fileMeta) return null;

  const zip = await JSZip.loadAsync(archiveBuffer);
  const entry = zip.file(fileMeta.zipEntryName);
  if (!entry) return null;

  const buffer = await entry.async('nodebuffer');
  if (buffer.length > WEB_BUNDLE_LIMITS.MAX_ENTRY_UNPACKED_BYTES) {
    return null;
  }

  return {
    buffer,
    mimeType: fileMeta.mimeType,
  };
}

/**
 * Unpack every validated file from a web bundle in a single JSZip pass so
 * subsequent sub-asset requests are served directly from bounded memory
 * without re-downloading or re-decompressing the archive per asset.
 */
export async function extractAllWebBundleFiles(
  archiveBuffer: Buffer,
  manifest: WebBundleManifestSummary,
): Promise<Map<string, { buffer: Buffer; mimeType: string }>> {
  const zip = await JSZip.loadAsync(archiveBuffer);
  const files = new Map<string, { buffer: Buffer; mimeType: string }>();
  let totalBytes = 0;

  for (const fileMeta of manifest.files) {
    const entry = zip.file(fileMeta.zipEntryName);
    if (!entry) continue;
    const buffer = await entry.async('nodebuffer');
    if (buffer.length > WEB_BUNDLE_LIMITS.MAX_ENTRY_UNPACKED_BYTES) {
      throw new Error(
        `Bundle file ${fileMeta.path} exceeded unpacked limit during extraction.`,
      );
    }
    totalBytes += buffer.length;
    if (totalBytes > WEB_BUNDLE_LIMITS.MAX_TOTAL_UNPACKED_BYTES) {
      throw new Error('Bundle exceeded total unpacked limit during extraction.');
    }
    files.set(fileMeta.path, {
      buffer,
      mimeType: fileMeta.mimeType,
    });
  }

  return files;
}

export interface ParsedDelimitedTable {
  delimiter: ',' | '\t';
  headers: string[];
  rows: string[][];
  totalRows: number;
  totalColumns: number;
  truncatedRows: boolean;
  truncatedColumns: boolean;
  parseError: string | null;
  formulaCellCount: number;
}

/**
 * RFC 4180 CSV/TSV parser that treats all spreadsheet formula prefixes as
 * literal inert text and bounds rendered rows/columns.
 */
export function parseDelimitedText(
  text: string,
  delimiter: ',' | '\t',
  maxRows: number = PASSIVE_PREVIEW_LIMITS.MAX_TABLE_ROWS,
  maxCols: number = PASSIVE_PREVIEW_LIMITS.MAX_TABLE_COLUMNS,
): ParsedDelimitedTable {
  const cleanText = text.replace(/^\uFEFF/, '');
  if (cleanText.trim().length === 0) {
    return {
      delimiter,
      headers: [],
      rows: [],
      totalRows: 0,
      totalColumns: 0,
      truncatedRows: false,
      truncatedColumns: false,
      parseError: null,
      formulaCellCount: 0,
    };
  }

  const allRows: string[][] = [];
  let currentRow: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let parseError: string | null = null;

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];

    if (inQuotes) {
      if (ch === '"') {
        if (cleanText[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
          // Next char must be delimiter, CR, LF, or EOF
          const next = cleanText[i + 1];
          if (
            next !== undefined &&
            next !== delimiter &&
            next !== '\r' &&
            next !== '\n'
          ) {
            parseError = `Malformed quote in row ${allRows.length + 1}: unexpected character after closing quote.`;
            break;
          }
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === delimiter) {
      currentRow.push(field);
      field = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && cleanText[i + 1] === '\n') {
        i++;
      }
      currentRow.push(field);
      allRows.push(currentRow);
      currentRow = [];
      field = '';
      fieldStarted = false;
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  if (!parseError && inQuotes) {
    parseError = `Unclosed quoted field starting near row ${allRows.length + 1}.`;
  }

  if (!parseError && (fieldStarted || currentRow.length > 0)) {
    currentRow.push(field);
    allRows.push(currentRow);
  }

  // Drop trailing completely empty line if present
  while (
    allRows.length > 0 &&
    allRows[allRows.length - 1].length === 1 &&
    allRows[allRows.length - 1][0] === ''
  ) {
    allRows.pop();
  }

  if (allRows.length === 0) {
    return {
      delimiter,
      headers: [],
      rows: [],
      totalRows: 0,
      totalColumns: 0,
      truncatedRows: false,
      truncatedColumns: false,
      parseError,
      formulaCellCount: 0,
    };
  }

  const rawHeaders = allRows[0];
  const rawDataRows = allRows.slice(1);
  let totalColumns = rawHeaders.length;
  for (const r of rawDataRows) {
    if (r.length > totalColumns) totalColumns = r.length;
  }

  const truncatedColumns = totalColumns > maxCols;
  const colCount = Math.min(totalColumns, maxCols);

  const headers = Array.from({ length: colCount }, (_, idx) =>
    idx < rawHeaders.length ? rawHeaders[idx] : `Column ${idx + 1}`,
  );

  const truncatedRows = rawDataRows.length > maxRows;
  const boundedRows = rawDataRows.slice(0, maxRows).map((r) =>
    Array.from({ length: colCount }, (_, idx) => (idx < r.length ? r[idx] : '')),
  );

  let formulaCellCount = 0;
  for (const h of headers) {
    if (FORMULA_PREFIX_RE.test(h)) formulaCellCount++;
  }
  for (const row of boundedRows) {
    for (const cell of row) {
      if (FORMULA_PREFIX_RE.test(cell)) formulaCellCount++;
    }
  }

  return {
    delimiter,
    headers,
    rows: boundedRows,
    totalRows: rawDataRows.length,
    totalColumns,
    truncatedRows,
    truncatedColumns,
    parseError,
    formulaCellCount,
  };
}

export function isPassiveKind(
  kind: ViewerKind,
): kind is 'markdown' | 'text' | 'csv' | 'tsv' | 'json' {
  return (
    kind === 'markdown' ||
    kind === 'text' ||
    kind === 'csv' ||
    kind === 'tsv' ||
    kind === 'json'
  );
}

export function isActiveKind(kind: ViewerKind): kind is 'html' | 'web_bundle' {
  return kind === 'html' || kind === 'web_bundle';
}

export function isNativeKind(
  kind: ViewerKind,
): kind is 'pdf' | 'image' | 'audio' | 'video' {
  return (
    kind === 'pdf' ||
    kind === 'image' ||
    kind === 'audio' ||
    kind === 'video'
  );
}
