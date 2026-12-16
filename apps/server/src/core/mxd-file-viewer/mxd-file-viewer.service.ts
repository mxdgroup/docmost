import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import * as path from 'path';
import { v7 as uuid7 } from 'uuid';
import { InjectKysely } from 'nestjs-kysely';
import { sql } from 'kysely';
import { KyselyDB } from '@docmost/db/types/kysely.types';
import { executeTx } from '@docmost/db/utils';
import { Attachment, Page, User, Workspace } from '@docmost/db/types/entity.types';
import { AttachmentRepo } from '@docmost/db/repos/attachment/attachment.repo';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { UserSessionRepo } from '@docmost/db/repos/session/user-session.repo';
import { StorageService } from '../../integrations/storage/storage.service';
import { EnvironmentService } from '../../integrations/environment/environment.service';
import { PageAccessService } from '../page/page-access/page-access.service';
import { AttachmentType } from '../attachment/attachment.constants';
import {
  getAttachmentFolderPath,
  prepareFile,
} from '../attachment/attachment.utils';
import { MultipartFile } from '@fastify/multipart';
import {
  classifyAttachmentBytes,
  classifyAttachmentMeta,
  extractAllWebBundleFiles,
  isActiveKind,
  isNativeKind,
  isPassiveKind,
  normalizeBundleRelativePath,
  parseDelimitedText,
} from './mxd-file-viewer.classifier';
import {
  AttachmentRevisionRecord,
  LaunchGrantResponse,
  PASSIVE_PREVIEW_LIMITS,
  PassivePreviewResponse,
  VIEWER_GRANT_TTLS,
  ViewerLaunchMode,
  ViewerMetadataResponse,
  WebBundleManifestSummary,
} from './mxd-file-viewer.types';
import {
  CachedRevisionEntry,
  MxdViewerByteCache,
  PrecompressedPayload,
  SupportedEncoding,
} from './mxd-viewer-byte-cache';

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function generateOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/:\d+$/, '');
}

@Injectable()
export class MxdFileViewerService {
  private readonly logger = new Logger(MxdFileViewerService.name);
  private readonly byteCache = new MxdViewerByteCache();
  private lastGrantPruneAt = 0;
  private static readonly GRANT_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
  private static readonly GRANT_RETENTION_MS = 24 * 60 * 60 * 1000;

  constructor(
    @InjectKysely() private readonly db: KyselyDB,
    private readonly attachmentRepo: AttachmentRepo,
    private readonly pageRepo: PageRepo,
    private readonly userRepo: UserRepo,
    private readonly userSessionRepo: UserSessionRepo,
    private readonly storageService: StorageService,
    private readonly environmentService: EnvironmentService,
    private readonly pageAccessService: PageAccessService,
  ) {}

  isPilotAllowed(user: Pick<User, 'email'>, page: Pick<Page, 'spaceId'>): boolean {
    const pilotSpaces = this.environmentService.getMxdFileViewerPilotSpaceIds();
    const pilotEmails = this.environmentService.getMxdFileViewerPilotUserEmails();

    if (pilotSpaces.length === 0 && pilotEmails.length === 0) {
      return true;
    }

    const email = (user.email || '').trim().toLowerCase();
    const spaceId = (page.spaceId || '').trim().toLowerCase();
    return pilotSpaces.includes(spaceId) || pilotEmails.includes(email);
  }

  deriveSlotHost(
    workspaceId: string,
    userId: string,
    attachmentId: string,
  ): { slotHost: string; slotOrigin: string } {
    const rawOrigin = this.environmentService.getMxdFileViewerOrigin();
    const secret = this.environmentService.getMxdFileViewerInternalSecret();
    if (!rawOrigin || !secret || secret.length < 16) {
      throw new ServiceUnavailableException(
        'Isolated file viewer renderer is not configured',
      );
    }

    const parsed = new URL(rawOrigin);
    if (!this.environmentService.isMxdFileViewerSubdomainIsolationEnabled()) {
      return {
        slotHost: normalizeHost(parsed.host),
        slotOrigin: parsed.origin,
      };
    }

    const slot = createHmac('sha256', secret)
      .update(`slot:${workspaceId}:${userId}:${attachmentId}`)
      .digest('hex')
      .slice(0, 24);
    const slotHostname = `s-${slot}.${parsed.hostname.toLowerCase()}`;
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    return {
      slotHost: slotHostname,
      slotOrigin: `${parsed.protocol}//${slotHostname}${portSuffix}`,
    };
  }

  private async loadAuthorisedAttachmentAndPage(
    attachmentId: string,
    user: User,
    workspace: Workspace,
  ): Promise<{ attachment: Attachment; page: Page; canEdit: boolean }> {
    const attachment = await this.attachmentRepo.findById(attachmentId);
    if (
      !attachment ||
      attachment.deletedAt ||
      !attachment.pageId ||
      attachment.workspaceId !== workspace.id ||
      attachment.type !== AttachmentType.File
    ) {
      throw new NotFoundException('File not found');
    }

    const page = await this.pageRepo.findById(attachment.pageId);
    if (!page || page.deletedAt || page.workspaceId !== workspace.id) {
      throw new NotFoundException('File not found');
    }

    const { canEdit } =
      await this.pageAccessService.validateCanViewWithPermissions(page, user);

    return { attachment, page, canEdit };
  }

  async getLatestRevision(
    attachmentId: string,
  ): Promise<AttachmentRevisionRecord | null> {
    const row = await (this.db as any)
      .selectFrom('mxdAttachmentRevisions')
      .selectAll()
      .where('attachmentId', '=', attachmentId)
      .orderBy('revisionNumber', 'desc')
      .limit(1)
      .executeTakeFirst();

    return row ? this.mapRevisionRow(row) : null;
  }

  private mapRevisionRow(row: any): AttachmentRevisionRecord {
    return {
      id: row.id,
      attachmentId: row.attachmentId,
      workspaceId: row.workspaceId,
      revisionNumber: Number(row.revisionNumber),
      filePath: row.filePath,
      fileName: row.fileName,
      fileSize: Number(row.fileSize),
      fileExt: row.fileExt,
      mimeType: row.mimeType,
      sha256: row.sha256,
      viewerKind: row.viewerKind,
      manifestJson:
        typeof row.manifestJson === 'string'
          ? JSON.parse(row.manifestJson)
          : row.manifestJson ?? null,
      validationError: row.validationError ?? null,
      creatorId: row.creatorId ?? null,
      createdAt:
        row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
    };
  }

  private async computeStreamSha256(
    filePath: string,
  ): Promise<{ sha256: string; byteLength: number }> {
    if (typeof this.storageService.readStream === 'function') {
      const stream = await this.storageService.readStream(filePath);
      const hash = createHash('sha256');
      let byteLength = 0;
      for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        byteLength += buf.length;
        hash.update(buf);
      }
      return { sha256: hash.digest('hex'), byteLength };
    }
    const buf = await this.storageService.read(filePath);
    return { sha256: sha256Hex(buf), byteLength: buf.length };
  }

  /**
   * Pre-load immutable active revision bytes (and unpacked web-bundle entries)
   * into the bounded in-memory LRU cache so the follow-up /doc/ request serves
   * immediately from RAM. Single-flight deduplicated by revisionId:sha256.
   */
  private async loadRevisionIntoCache(
    revision: AttachmentRevisionRecord,
  ): Promise<CachedRevisionEntry> {
    const cacheKey = MxdViewerByteCache.keyFor(revision.id, revision.sha256);
    return this.byteCache.getOrLoad(cacheKey, async () => {
      if (revision.viewerKind === 'html') {
        const buffer = await this.storageService.read(revision.filePath);
        const entry: CachedRevisionEntry = {
          kind: 'html',
          payload: { raw: buffer, mimeType: 'text/html; charset=utf-8' },
          bytes: buffer.length,
          expiresAt: Date.now() + 5 * 60 * 1000,
        };
        // Pre-warm brotli during background warm so the very first /doc/ request has 0 ms compression CPU
        this.byteCache.encodePayload(entry, entry.payload, 'br');
        return entry;
      }
      if (revision.viewerKind === 'web_bundle' && revision.manifestJson) {
        const archiveBuffer = await this.storageService.read(revision.filePath);
        const rawFiles = await extractAllWebBundleFiles(
          archiveBuffer,
          revision.manifestJson as WebBundleManifestSummary,
        );
        const files = new Map<string, PrecompressedPayload>();
        let bytes = 0;
        for (const [relPath, item] of rawFiles.entries()) {
          files.set(relPath, { raw: item.buffer, mimeType: item.mimeType });
          bytes += item.buffer.length;
        }
        return {
          kind: 'web_bundle',
          files,
          bytes,
          expiresAt: Date.now() + 5 * 60 * 1000,
        };
      }
      throw new BadRequestException('Unsupported active viewer kind');
    });
  }

  private warmRevisionCache(revision: AttachmentRevisionRecord): void {
    if (!isActiveKind(revision.viewerKind) || revision.validationError) return;
    void this.loadRevisionIntoCache(revision).catch((err) => {
      this.logger.debug(
        `Pre-warm cache skipped for revision ${revision.id}: ${err?.message || err}`,
      );
    });
  }

  private maybePruneExpiredGrants(): void {
    const nowMs = Date.now();
    if (nowMs - this.lastGrantPruneAt < MxdFileViewerService.GRANT_PRUNE_INTERVAL_MS) {
      return;
    }
    this.lastGrantPruneAt = nowMs;
    const cutoff = new Date(nowMs - MxdFileViewerService.GRANT_RETENTION_MS);
    void (this.db as any)
      .deleteFrom('mxdViewerGrants')
      .where((eb: any) =>
        eb.or([
          eb('sessionExpiresAt', '<', cutoff),
          eb('revokedAt', '<', cutoff),
        ]),
      )
      .execute()
      .catch(() => undefined);
  }

  /**
   * Ensure an immutable revision record exists for an attachment.
   * Pre-existing or duplicated attachments are lazily recorded as revision 1
   * without touching or rewriting their original bytes.
   * Uses streaming SHA-256 for large non-active files to keep Node heap usage O(1).
   */
  async ensureCurrentRevision(
    attachment: Attachment,
  ): Promise<AttachmentRevisionRecord> {
    const existing = await this.getLatestRevision(attachment.id);
    if (
      existing &&
      existing.filePath === attachment.filePath &&
      existing.fileName === attachment.fileName &&
      existing.fileSize === Number(attachment.fileSize)
    ) {
      return existing;
    }

    const declaredSize = Number(attachment.fileSize) || 0;
    const fastClassification = classifyAttachmentMeta(
      attachment.fileName,
      attachment.fileExt,
      declaredSize,
    );

    let hash: string;
    let actualSize: number;
    let classification = fastClassification;
    let preloadedBuffer: Buffer | null = null;

    if (
      !classification ||
      classification.viewerKind === 'html'
    ) {
      // Read once for .zip inspection or .html (also primes byteCache immediately)
      preloadedBuffer = await this.storageService.read(attachment.filePath);
      hash = sha256Hex(preloadedBuffer);
      actualSize = preloadedBuffer.length;
      classification = await classifyAttachmentBytes(
        attachment.fileName,
        attachment.fileExt,
        preloadedBuffer,
      );
    } else {
      // Non-active / oversized ZIP: stream-hash with O(1) memory, never buffer 100 MB in RAM
      const streamed = await this.computeStreamSha256(attachment.filePath);
      hash = streamed.sha256;
      actualSize = streamed.byteLength;
    }

    const nextRevNumber = existing ? existing.revisionNumber + 1 : 1;
    const revId = uuid7();

    try {
      const inserted = await (this.db as any)
        .insertInto('mxdAttachmentRevisions')
        .values({
          id: revId,
          attachmentId: attachment.id,
          workspaceId: attachment.workspaceId,
          revisionNumber: nextRevNumber,
          filePath: attachment.filePath,
          fileName: attachment.fileName,
          fileSize: actualSize,
          fileExt: attachment.fileExt,
          mimeType: attachment.mimeType || 'application/octet-stream',
          sha256: hash,
          viewerKind: classification.viewerKind,
          manifestJson: classification.manifest
            ? JSON.stringify(classification.manifest)
            : null,
          validationError: classification.validationError,
          creatorId: attachment.creatorId ?? null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      const record = this.mapRevisionRow(inserted);

      // Immediately seed immutable byte cache from the already-read buffer
      if (preloadedBuffer && !record.validationError) {
        const cacheKey = MxdViewerByteCache.keyFor(record.id, record.sha256);
        if (record.viewerKind === 'html') {
          this.byteCache.setHtml(cacheKey, preloadedBuffer);
        } else if (record.viewerKind === 'web_bundle' && record.manifestJson) {
          void extractAllWebBundleFiles(preloadedBuffer, record.manifestJson)
            .then((files) => this.byteCache.setBundle(cacheKey, files))
            .catch(() => undefined);
        }
      }

      return record;
    } catch (err: any) {
      // Handle concurrent first-time lazy creation cleanly
      if (err?.code === '23505') {
        const retry = await this.getLatestRevision(attachment.id);
        if (retry) return retry;
      }
      throw err;
    }
  }

  async getMetadata(
    attachmentId: string,
    user: User,
    workspace: Workspace,
  ): Promise<ViewerMetadataResponse> {
    const { attachment, page, canEdit } =
      await this.loadAuthorisedAttachmentAndPage(attachmentId, user, workspace);

    const viewerEnabled = this.environmentService.isMxdFileViewerEnabled();
    const pilotAllowed = this.isPilotAllowed(user, page);

    const existing = await this.getLatestRevision(attachment.id);
    const matchesCurrent =
      existing &&
      existing.filePath === attachment.filePath &&
      existing.fileName === attachment.fileName &&
      existing.fileSize === Number(attachment.fileSize);

    let revision: AttachmentRevisionRecord | null = matchesCurrent
      ? existing
      : null;

    let viewerKind = revision?.viewerKind;
    let validationError = revision?.validationError ?? null;
    let manifestJson = revision?.manifestJson ?? null;

    if (!revision) {
      // Avoid downloading arbitrary files (e.g. 50 MB PDFs/videos) on page load.
      // Only inspect .zip archives within the bundle size cap on metadata fetch.
      const fast = classifyAttachmentMeta(
        attachment.fileName,
        attachment.fileExt,
        Number(attachment.fileSize) || 0,
      );
      if (fast === null) {
        revision = await this.ensureCurrentRevision(attachment);
        viewerKind = revision.viewerKind;
        validationError = revision.validationError;
        manifestJson = revision.manifestJson;
      } else {
        viewerKind = fast.viewerKind;
        validationError = fast.validationError;
        manifestJson = fast.manifest;
      }
    }

    const activeAllowed =
      viewerEnabled &&
      pilotAllowed &&
      isActiveKind(viewerKind!) &&
      !validationError &&
      Boolean(this.environmentService.getMxdFileViewerOrigin()) &&
      this.environmentService.getMxdFileViewerInternalSecret().length >= 16;

    const passiveAllowed =
      viewerEnabled && pilotAllowed && isPassiveKind(viewerKind!);

    const nativeAllowed = isNativeKind(viewerKind!);

    return {
      attachmentId: attachment.id,
      pageId: page.id,
      fileName: attachment.fileName,
      fileSize: Number(attachment.fileSize),
      fileExt: attachment.fileExt,
      mimeType: attachment.mimeType || 'application/octet-stream',
      revisionId: revision?.id ?? '',
      revisionNumber: revision?.revisionNumber ?? 1,
      sha256: revision?.sha256 ?? '',
      viewerKind: viewerKind!,
      viewerEnabled,
      pilotAllowed,
      canPreviewPassive: passiveAllowed,
      canOpenActive: activeAllowed,
      canPreviewNative: nativeAllowed,
      canDownload: true,
      canReplace: canEdit,
      validationError,
      manifestSummary: manifestJson
        ? {
            entry: manifestJson.entry,
            fileCount: manifestJson.fileCount,
            totalUnpackedBytes: manifestJson.totalUnpackedBytes,
          }
        : null,
      downloadUrl: `/api/files/${attachment.id}/${encodeURIComponent(attachment.fileName)}`,
    };
  }

  async getPassivePreview(
    attachmentId: string,
    user: User,
    workspace: Workspace,
  ): Promise<PassivePreviewResponse> {
    const { attachment, page } = await this.loadAuthorisedAttachmentAndPage(
      attachmentId,
      user,
      workspace,
    );

    if (!this.environmentService.isMxdFileViewerEnabled()) {
      throw new ForbiddenException('File viewer is currently disabled');
    }
    if (!this.isPilotAllowed(user, page)) {
      throw new ForbiddenException(
        'File viewer is restricted to the enabled pilot scope',
      );
    }

    const revision = await this.ensureCurrentRevision(attachment);
    if (!isPassiveKind(revision.viewerKind)) {
      throw new BadRequestException(
        'This file format does not support passive inline preview',
      );
    }

    const maxBytes = PASSIVE_PREVIEW_LIMITS.MAX_PREVIEW_BYTES;
    const truncated = revision.fileSize > maxBytes;
    const rawBuffer = truncated
      ? await this.readBoundedRange(revision.filePath, maxBytes)
      : await this.storageService.read(revision.filePath);

    const textContent = rawBuffer.toString('utf8');

    if (revision.viewerKind === 'markdown' || revision.viewerKind === 'text') {
      return {
        attachmentId: attachment.id,
        revisionId: revision.id,
        revisionNumber: revision.revisionNumber,
        fileName: revision.fileName,
        fileSize: revision.fileSize,
        viewerKind: revision.viewerKind,
        truncated,
        maxPreviewBytes: maxBytes,
        textContent,
      };
    }

    if (revision.viewerKind === 'json') {
      if (truncated) {
        return {
          attachmentId: attachment.id,
          revisionId: revision.id,
          revisionNumber: revision.revisionNumber,
          fileName: revision.fileName,
          fileSize: revision.fileSize,
          viewerKind: 'json',
          truncated: true,
          maxPreviewBytes: maxBytes,
          textContent,
          json: {
            valid: false,
            formatted: null,
            parseError:
              'File exceeds the 2 MB inline preview cap. Download the original file to inspect the full JSON.',
          },
        };
      }

      if (textContent.trim().length === 0) {
        return {
          attachmentId: attachment.id,
          revisionId: revision.id,
          revisionNumber: revision.revisionNumber,
          fileName: revision.fileName,
          fileSize: revision.fileSize,
          viewerKind: 'json',
          truncated: false,
          maxPreviewBytes: maxBytes,
          textContent,
          json: {
            valid: false,
            formatted: null,
            parseError: 'JSON file is empty.',
          },
        };
      }

      try {
        const parsed = JSON.parse(textContent);
        return {
          attachmentId: attachment.id,
          revisionId: revision.id,
          revisionNumber: revision.revisionNumber,
          fileName: revision.fileName,
          fileSize: revision.fileSize,
          viewerKind: 'json',
          truncated: false,
          maxPreviewBytes: maxBytes,
          textContent,
          json: {
            valid: true,
            formatted: JSON.stringify(parsed, null, 2),
            parseError: null,
          },
        };
      } catch (err: any) {
        return {
          attachmentId: attachment.id,
          revisionId: revision.id,
          revisionNumber: revision.revisionNumber,
          fileName: revision.fileName,
          fileSize: revision.fileSize,
          viewerKind: 'json',
          truncated: false,
          maxPreviewBytes: maxBytes,
          textContent,
          json: {
            valid: false,
            formatted: null,
            parseError: err?.message || 'Invalid JSON syntax.',
          },
        };
      }
    }

    const delimiter: ',' | '\t' = revision.viewerKind === 'tsv' ? '\t' : ',';
    const table = parseDelimitedText(textContent, delimiter);
    return {
      attachmentId: attachment.id,
      revisionId: revision.id,
      revisionNumber: revision.revisionNumber,
      fileName: revision.fileName,
      fileSize: revision.fileSize,
      viewerKind: revision.viewerKind,
      truncated,
      maxPreviewBytes: maxBytes,
      table,
    };
  }

  private async readBoundedRange(
    filePath: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const stream = await this.storageService.readRangeStream(filePath, {
      start: 0,
      end: Math.max(0, maxBytes - 1),
    });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  /**
   * Replace an attachment with a new immutable revision.
   * Never mutates previous object keys on R2/local storage; revokes all active
   * viewer grants bound to the previous revision.
   */
  async replaceAttachment(opts: {
    filePromise: Promise<MultipartFile>;
    attachmentId: string;
    pageId: string;
    user: User;
    workspace: Workspace;
  }): Promise<ViewerMetadataResponse> {
    const { attachment, page, canEdit } =
      await this.loadAuthorisedAttachmentAndPage(
        opts.attachmentId,
        opts.user,
        opts.workspace,
      );

    if (attachment.pageId !== opts.pageId) {
      throw new BadRequestException('Attachment does not belong to this page');
    }
    if (!canEdit) {
      throw new ForbiddenException('You do not have permission to edit this page');
    }

    // Ensure the prior revision is recorded before replacing so history is preserved
    const priorRevision = await this.ensureCurrentRevision(attachment);

    const prepared = await prepareFile(opts.filePromise, { skipBuffer: false });
    if (!prepared.buffer) {
      throw new BadRequestException('Upload interrupted or empty payload');
    }

    const revId = uuid7();
    const immutablePath = `${getAttachmentFolderPath(
      AttachmentType.File,
      opts.workspace.id,
    )}/${attachment.id}/rev-${revId}/${prepared.fileName}`;

    const hash = sha256Hex(prepared.buffer);
    const classification = await classifyAttachmentBytes(
      prepared.fileName,
      prepared.fileExtension,
      prepared.buffer,
    );

    await this.storageService.upload(immutablePath, prepared.buffer);

    try {
      await executeTx(this.db, async (trx) => {
        const latest = await (trx as any)
          .selectFrom('mxdAttachmentRevisions')
          .select(['revisionNumber'])
          .where('attachmentId', '=', attachment.id)
          .orderBy('revisionNumber', 'desc')
          .limit(1)
          .executeTakeFirst();

        const nextNumber = latest
          ? Number(latest.revisionNumber) + 1
          : priorRevision.revisionNumber + 1;

        await (trx as any)
          .insertInto('mxdAttachmentRevisions')
          .values({
            id: revId,
            attachmentId: attachment.id,
            workspaceId: opts.workspace.id,
            revisionNumber: nextNumber,
            filePath: immutablePath,
            fileName: prepared.fileName,
            fileSize: prepared.fileSize,
            fileExt: prepared.fileExtension,
            mimeType: prepared.mimeType || 'application/octet-stream',
            sha256: hash,
            viewerKind: classification.viewerKind,
            manifestJson: classification.manifest
              ? JSON.stringify(classification.manifest)
              : null,
            validationError: classification.validationError,
            creatorId: opts.user.id,
          })
          .execute();

        await trx
          .updateTable('attachments')
          .set({
            filePath: immutablePath,
            fileName: prepared.fileName,
            fileSize: prepared.fileSize,
            fileExt: prepared.fileExtension,
            mimeType: prepared.mimeType,
            updatedAt: new Date(),
          })
          .where('id', '=', attachment.id)
          .execute();

        // Revoke active viewer grants pointing at prior revisions immediately
        await (trx as any)
          .updateTable('mxdViewerGrants')
          .set({ revokedAt: new Date() })
          .where('attachmentId', '=', attachment.id)
          .where('revokedAt', 'is', null)
          .execute();
      });
      // Seed cache for the newly uploaded active revision
      if (!classification.validationError) {
        const cacheKey = MxdViewerByteCache.keyFor(revId, hash);
        if (classification.viewerKind === 'html') {
          this.byteCache.setHtml(cacheKey, prepared.buffer);
        } else if (
          classification.viewerKind === 'web_bundle' &&
          classification.manifest
        ) {
          void extractAllWebBundleFiles(prepared.buffer, classification.manifest)
            .then((files) => this.byteCache.setBundle(cacheKey, files))
            .catch(() => undefined);
        }
      }
    } catch (err) {
      // Clean up unreferenced staged object on DB failure; old revision remains intact
      await this.storageService.delete(immutablePath).catch(() => undefined);
      throw err;
    }

    return this.getMetadata(attachment.id, opts.user, opts.workspace);
  }

  async createLaunchGrant(opts: {
    attachmentId: string;
    mode: ViewerLaunchMode;
    user: User;
    userSessionId: string | null;
    workspace: Workspace;
  }): Promise<LaunchGrantResponse> {
    if (!this.environmentService.isMxdFileViewerEnabled()) {
      throw new ForbiddenException('File viewer is currently disabled');
    }

    const { attachment, page } = await this.loadAuthorisedAttachmentAndPage(
      opts.attachmentId,
      opts.user,
      opts.workspace,
    );

    if (!this.isPilotAllowed(opts.user, page)) {
      throw new ForbiddenException(
        'File viewer is restricted to the enabled pilot scope',
      );
    }

    const revision = await this.ensureCurrentRevision(attachment);
    if (!isActiveKind(revision.viewerKind)) {
      throw new BadRequestException(
        'This file does not use the active HTML viewer',
      );
    }
    if (revision.validationError) {
      throw new BadRequestException(revision.validationError);
    }

    const { slotHost, slotOrigin } = this.deriveSlotHost(
      opts.workspace.id,
      opts.user.id,
      attachment.id,
    );

    const launchTicket = generateOpaqueToken();
    const ticketHash = sha256Hex(launchTicket);
    const now = Date.now();
    const ticketExpiresAt = new Date(
      now + VIEWER_GRANT_TTLS.TICKET_TTL_SECONDS * 1000,
    );
    const sessionExpiresAt = new Date(
      now + VIEWER_GRANT_TTLS.SESSION_TTL_SECONDS * 1000,
    );

    await (this.db as any)
      .insertInto('mxdViewerGrants')
      .values({
        id: uuid7(),
        ticketHash,
        sessionHash: null,
        userId: opts.user.id,
        userSessionId: opts.userSessionId,
        workspaceId: opts.workspace.id,
        pageId: page.id,
        attachmentId: attachment.id,
        revisionId: revision.id,
        slotHost,
        launchMode: opts.mode,
        ticketExpiresAt,
        sessionExpiresAt,
      })
      .execute();

    // Warm immutable revision bytes asynchronously while the browser performs POST /launch -> 303 -> GET /doc/
    this.warmRevisionCache(revision);
    this.maybePruneExpiredGrants();

    return {
      launchUrl: `${slotOrigin}/launch`,
      launchTicket,
      slotOrigin,
      attachmentId: attachment.id,
      revisionId: revision.id,
      revisionNumber: revision.revisionNumber,
      expiresAt: sessionExpiresAt.toISOString(),
      mode: opts.mode,
    };
  }

  async revokeUserGrantsForAttachment(
    attachmentId: string,
    user: User,
    workspace: Workspace,
  ): Promise<void> {
    await (this.db as any)
      .updateTable('mxdViewerGrants')
      .set({ revokedAt: new Date() })
      .where('attachmentId', '=', attachmentId)
      .where('userId', '=', user.id)
      .where('workspaceId', '=', workspace.id)
      .where('revokedAt', 'is', null)
      .execute();
  }

  /**
   * Internal-only: atomically redeem a single-use launch ticket and mint a
   * slot-scoped HttpOnly viewer session token.
   */
  async redeemLaunchTicket(
    ticket: string,
    host: string,
  ): Promise<{
    viewerSessionToken: string;
    entryPath: string;
    launchMode: ViewerLaunchMode;
    expiresInSeconds: number;
    attachmentId: string;
    revisionId: string;
  }> {
    if (!this.environmentService.isMxdFileViewerEnabled()) {
      throw new ForbiddenException('File viewer is currently disabled');
    }

    const ticketHash = sha256Hex(ticket);
    const normalizedHost = normalizeHost(host);
    const now = new Date();
    const viewerSessionToken = generateOpaqueToken();
    const sessionHash = sha256Hex(viewerSessionToken);

    // Atomic single-use claim: clears ticket_hash so a ticket can never be redeemed twice
    const grant = await (this.db as any)
      .updateTable('mxdViewerGrants')
      .set({
        ticketHash: null,
        sessionHash,
        redeemedAt: now,
      })
      .where('ticketHash', '=', ticketHash)
      .where('slotHost', '=', normalizedHost)
      .where('revokedAt', 'is', null)
      .where('ticketExpiresAt', '>', now)
      .where('sessionExpiresAt', '>', now)
      .returningAll()
      .executeTakeFirst();

    if (!grant) {
      throw new UnauthorizedException(
        'Launch ticket is invalid, expired, or already used',
      );
    }

    try {
      const { revision } = await this.verifyGrantLive(grant);
      this.warmRevisionCache(revision);
      const entryPath =
        revision.viewerKind === 'web_bundle' && revision.manifestJson
          ? revision.manifestJson.entry
          : this.safeHtmlEntryFilename(revision.fileName);

      const remainingSeconds = Math.max(
        1,
        Math.floor(
          (new Date(grant.sessionExpiresAt).getTime() - Date.now()) / 1000,
        ),
      );

      return {
        viewerSessionToken,
        entryPath,
        launchMode: grant.launchMode as ViewerLaunchMode,
        expiresInSeconds: remainingSeconds,
        attachmentId: grant.attachmentId,
        revisionId: revision.id,
      };
    } catch (err) {
      // Revoke the just-redeemed grant if live verification failed
      await (this.db as any)
        .updateTable('mxdViewerGrants')
        .set({ revokedAt: new Date() })
        .where('id', '=', grant.id)
        .execute()
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Single-query fast path for live session asset verification.
   * Collapses 7 separate Postgres point lookups (grant, user_session, user,
   * attachment, page, latest revision, uncached space membership) into ONE
   * indexed SQL round-trip while keeping 100% live uncached revocation.
   */
  private async loadAndVerifySessionSingleQuery(
    sessionHash: string,
    normalizedHost: string,
  ): Promise<{
    revision: AttachmentRevisionRecord;
    page: Page;
    user: User;
  } | null> {
    if (typeof (this.db as any)?.executeQuery !== 'function') {
      return null;
    }

    const result = await sql<any>`
      SELECT
        g.id AS "grantId",
        g.user_id AS "grantUserId",
        g.user_session_id AS "grantUserSessionId",
        g.workspace_id AS "grantWorkspaceId",
        g.page_id AS "grantPageId",
        g.attachment_id AS "grantAttachmentId",
        g.revision_id AS "grantRevisionId",
        g.revoked_at AS "grantRevokedAt",
        g.session_expires_at AS "grantSessionExpiresAt",
        (
          g.user_session_id IS NULL OR EXISTS (
            SELECT 1 FROM user_sessions us
            WHERE us.id = g.user_session_id
              AND us.revoked_at IS NULL
              AND us.expires_at > now()
          )
        ) AS "sessionActive",
        u.id AS "uId",
        u.email AS "uEmail",
        u.workspace_id AS "uWorkspaceId",
        u.role AS "uRole",
        u.deactivated_at AS "uDeactivatedAt",
        u.deleted_at AS "uDeletedAt",
        a.id AS "aId",
        a.workspace_id AS "aWorkspaceId",
        a.page_id AS "aPageId",
        a.deleted_at AS "aDeletedAt",
        p.id AS "pId",
        p.workspace_id AS "pWorkspaceId",
        p.space_id AS "pSpaceId",
        p.deleted_at AS "pDeletedAt",
        EXISTS (
          SELECT 1 FROM space_members sm
          WHERE sm.space_id = p.space_id
            AND (
              sm.user_id = u.id OR EXISTS (
                SELECT 1 FROM group_users gu
                WHERE gu.group_id = sm.group_id AND gu.user_id = u.id
              )
            )
        ) AS "hasSpaceAccess",
        r.id AS "rId",
        r.attachment_id AS "rAttachmentId",
        r.workspace_id AS "rWorkspaceId",
        r.revision_number AS "rRevisionNumber",
        r.file_path AS "rFilePath",
        r.file_name AS "rFileName",
        r.file_size AS "rFileSize",
        r.file_ext AS "rFileExt",
        r.mime_type AS "rMimeType",
        r.sha256 AS "rSha256",
        r.viewer_kind AS "rViewerKind",
        r.manifest_json AS "rManifestJson",
        r.validation_error AS "rValidationError",
        r.creator_id AS "rCreatorId",
        r.created_at AS "rCreatedAt"
      FROM mxd_viewer_grants g
      LEFT JOIN users u ON u.id = g.user_id AND u.workspace_id = g.workspace_id
      LEFT JOIN attachments a ON a.id = g.attachment_id
      LEFT JOIN pages p ON p.id = g.page_id
      LEFT JOIN LATERAL (
        SELECT * FROM mxd_attachment_revisions mar
        WHERE mar.attachment_id = g.attachment_id
        ORDER BY mar.revision_number DESC
        LIMIT 1
      ) r ON true
      WHERE g.session_hash = ${sessionHash}
        AND g.slot_host = ${normalizedHost}
      LIMIT 1
    `.execute(this.db as any);

    const row = result.rows?.[0];
    if (!row) {
      throw new UnauthorizedException('Viewer session not found');
    }
    if (row.grantRevokedAt) {
      throw new ForbiddenException('Viewer session has been revoked');
    }
    if (new Date(row.grantSessionExpiresAt) <= new Date()) {
      throw new UnauthorizedException('Viewer session has expired');
    }
    if (!row.sessionActive) {
      throw new UnauthorizedException('Docmost session is no longer active');
    }
    if (!row.uId || row.uDeactivatedAt || row.uDeletedAt) {
      throw new UnauthorizedException('User account is not active');
    }
    if (
      !row.aId ||
      row.aDeletedAt ||
      row.aWorkspaceId !== row.grantWorkspaceId ||
      row.aPageId !== row.grantPageId
    ) {
      throw new NotFoundException('Attachment is no longer available');
    }
    if (
      !row.pId ||
      row.pDeletedAt ||
      row.pWorkspaceId !== row.grantWorkspaceId
    ) {
      throw new NotFoundException('Page is no longer available');
    }

    const user = {
      id: row.uId,
      email: row.uEmail,
      workspaceId: row.uWorkspaceId,
      role: row.uRole,
    } as User;
    const page = {
      id: row.pId,
      workspaceId: row.pWorkspaceId,
      spaceId: row.pSpaceId,
    } as Page;

    if (!this.isPilotAllowed(user, page)) {
      throw new ForbiddenException(
        'File viewer access is outside the current pilot scope',
      );
    }
    if (!row.hasSpaceAccess) {
      throw new ForbiddenException('Space membership has been revoked');
    }

    if (!row.rId || row.rId !== row.grantRevisionId) {
      throw new ConflictException(
        'This file has been replaced with a newer revision — reopen it from Docmost',
      );
    }
    if (row.rValidationError) {
      throw new BadRequestException(row.rValidationError);
    }

    // Verify page-level restrictions (Redis-cached, handles ancestor inheritance)
    await this.pageAccessService.validateCanView(page, user);

    const revision: AttachmentRevisionRecord = {
      id: row.rId,
      attachmentId: row.rAttachmentId,
      workspaceId: row.rWorkspaceId,
      revisionNumber: Number(row.rRevisionNumber),
      filePath: row.rFilePath,
      fileName: row.rFileName,
      fileSize: Number(row.rFileSize),
      fileExt: row.rFileExt,
      mimeType: row.rMimeType,
      sha256: row.rSha256,
      viewerKind: row.rViewerKind,
      manifestJson:
        typeof row.rManifestJson === 'string'
          ? JSON.parse(row.rManifestJson)
          : row.rManifestJson ?? null,
      validationError: row.rValidationError ?? null,
      creatorId: row.rCreatorId ?? null,
      createdAt:
        row.rCreatedAt instanceof Date
          ? row.rCreatedAt
          : new Date(row.rCreatedAt),
    };

    return { revision, page, user };
  }

  /**
   * Internal-only: verify viewer session cookie on EVERY entry load, reload,
   * and sub-asset request, then return the authorised immutable bytes.
   */
  async resolveSessionAsset(
    sessionToken: string,
    host: string,
    requestedPath: string,
    acceptEncoding?: string,
  ): Promise<{
    buffer: Buffer;
    contentType: string;
    contentEncoding: SupportedEncoding | null;
    viewerKind: 'html' | 'web_bundle';
    isEntryDocument: boolean;
  }> {
    if (!this.environmentService.isMxdFileViewerEnabled()) {
      throw new ForbiddenException('File viewer is currently disabled');
    }

    const sessionHash = sha256Hex(sessionToken);
    const normalizedHost = normalizeHost(host);

    let revision: AttachmentRevisionRecord;
    const singleQueryResult = await this.loadAndVerifySessionSingleQuery(
      sessionHash,
      normalizedHost,
    );

    if (singleQueryResult) {
      revision = singleQueryResult.revision;
    } else {
      const now = new Date();
      const grant = await (this.db as any)
        .selectFrom('mxdViewerGrants')
        .selectAll()
        .where('sessionHash', '=', sessionHash)
        .where('slotHost', '=', normalizedHost)
        .executeTakeFirst();

      if (!grant) {
        throw new UnauthorizedException('Viewer session not found');
      }
      if (grant.revokedAt) {
        throw new ForbiddenException('Viewer session has been revoked');
      }
      if (new Date(grant.sessionExpiresAt) <= now) {
        throw new UnauthorizedException('Viewer session has expired');
      }

      const verified = await this.verifyGrantLive(grant);
      revision = verified.revision;
    }

    const effectiveRequestedPath =
      !requestedPath || requestedPath === '/'
        ? revision.viewerKind === 'web_bundle' && revision.manifestJson
          ? revision.manifestJson.entry
          : this.safeHtmlEntryFilename(revision.fileName)
        : requestedPath;

    const normalizedRel = normalizeBundleRelativePath(effectiveRequestedPath);
    if (!normalizedRel) {
      throw new BadRequestException('Invalid asset path');
    }

    if (revision.viewerKind === 'html') {
      const expectedEntry = this.safeHtmlEntryFilename(revision.fileName);
      if (normalizedRel !== expectedEntry && normalizedRel !== 'index.html') {
        throw new NotFoundException('Asset not found');
      }
      const cached = await this.loadRevisionIntoCache(revision);
      if (cached.kind !== 'html') {
        throw new NotFoundException('Asset not found');
      }
      const encoded = this.byteCache.encodePayload(
        cached,
        cached.payload,
        acceptEncoding,
      );
      return {
        buffer: encoded.buffer,
        contentType: 'text/html; charset=utf-8',
        contentEncoding: encoded.contentEncoding,
        viewerKind: 'html',
        isEntryDocument: true,
      };
    }

    if (revision.viewerKind === 'web_bundle' && revision.manifestJson) {
      const cached = await this.loadRevisionIntoCache(revision);
      if (cached.kind !== 'web_bundle') {
        throw new NotFoundException('Bundle asset not found');
      }
      const payload = cached.files.get(normalizedRel);
      if (!payload) {
        throw new NotFoundException('Bundle asset not found');
      }
      const encoded = this.byteCache.encodePayload(
        cached,
        payload,
        acceptEncoding,
      );
      return {
        buffer: encoded.buffer,
        contentType: payload.mimeType,
        contentEncoding: encoded.contentEncoding,
        viewerKind: 'web_bundle',
        isEntryDocument: normalizedRel === revision.manifestJson.entry,
      };
    }

    throw new BadRequestException('Unsupported active viewer kind');
  }

  /**
   * Internal-only: validate Caddy on-demand TLS ask queries so only legitimate
   * issued slot hostnames are ever issued certificates.
   */
  async verifyTlsAskDomain(domain: string): Promise<boolean> {
    const rawOrigin = this.environmentService.getMxdFileViewerOrigin();
    if (!rawOrigin) return false;
    const baseHostname = new URL(rawOrigin).hostname.toLowerCase();
    const candidate = domain.trim().toLowerCase();

    if (candidate === baseHostname) return true;

    const escaped = baseHostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const slotRe = new RegExp(`^s-[0-9a-f]{24}\\.${escaped}$`);
    if (!slotRe.test(candidate)) return false;

    const row = await (this.db as any)
      .selectFrom('mxdViewerGrants')
      .select(['id'])
      .where('slotHost', '=', candidate)
      .limit(1)
      .executeTakeFirst();

    return Boolean(row);
  }

  private safeHtmlEntryFilename(fileName: string): string {
    const base = path.posix.basename(fileName || 'index.html');
    const normalized = normalizeBundleRelativePath(base);
    return normalized || 'index.html';
  }

  /**
   * Uncached direct-DB single-query check for space membership (user or group)
   * so removing a user from a space revokes active viewer reloads immediately
   * without waiting for the Redis permission cache TTL.
   */
  private async hasLiveSpaceAccess(
    userId: string,
    spaceId: string,
  ): Promise<boolean> {
    const row = await (this.db as any)
      .selectFrom('spaceMembers')
      .select(['spaceMembers.id'])
      .where('spaceMembers.spaceId', '=', spaceId)
      .where((eb: any) =>
        eb.or([
          eb('spaceMembers.userId', '=', userId),
          eb.exists(
            eb
              .selectFrom('groupUsers')
              .select(sql`1`.as('one'))
              .whereRef('groupUsers.groupId', '=', 'spaceMembers.groupId')
              .where('groupUsers.userId', '=', userId),
          ),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    return Boolean(row);
  }

  /**
   * Authoritative live access check run on ticket redemption AND on every
   * subsequent document/asset request. Independent DB lookups run in parallel
   * waves to cut per-request DB latency ~4x while keeping instant uncached
   * revocation on logout, deactivation, trash/delete, permission loss or replace.
   */
  private async verifyGrantLive(grant: any): Promise<{
    revision: AttachmentRevisionRecord;
    attachment: Attachment;
    page: Page;
    user: User;
  }> {
    if (!this.environmentService.isMxdFileViewerEnabled()) {
      throw new ForbiddenException('File viewer is currently disabled');
    }

    // Wave 1: run independent point lookups concurrently
    const [activeSession, user, attachment, page, latestRevision] =
      await Promise.all([
        grant.userSessionId
          ? this.userSessionRepo.findActiveById(grant.userSessionId)
          : Promise.resolve(true),
        this.userRepo.findById(grant.userId, grant.workspaceId),
        this.attachmentRepo.findById(grant.attachmentId),
        this.pageRepo.findById(grant.pageId),
        this.getLatestRevision(grant.attachmentId),
      ]);

    // 1. Check user session still active (revokes immediately on logout / password change)
    if (grant.userSessionId && !activeSession) {
      throw new UnauthorizedException('Docmost session is no longer active');
    }

    // 2. Check user exists and is active
    if (!user || user.deactivatedAt || user.deletedAt) {
      throw new UnauthorizedException('User account is not active');
    }

    // 3. Check attachment still exists and belongs to the expected page/workspace
    if (
      !attachment ||
      attachment.deletedAt ||
      attachment.workspaceId !== grant.workspaceId ||
      attachment.pageId !== grant.pageId
    ) {
      throw new NotFoundException('Attachment is no longer available');
    }

    // 4. Check page still exists and is not trashed/deleted
    if (!page || page.deletedAt || page.workspaceId !== grant.workspaceId) {
      throw new NotFoundException('Page is no longer available');
    }

    // 5. Check pilot allowlist live
    if (!this.isPilotAllowed(user, page)) {
      throw new ForbiddenException(
        'File viewer access is outside the current pilot scope',
      );
    }

    // 6. Confirm the grant's revision is still the current active revision
    if (!latestRevision || latestRevision.id !== grant.revisionId) {
      throw new ConflictException(
        'This file has been replaced with a newer revision — reopen it from Docmost',
      );
    }
    if (latestRevision.validationError) {
      throw new BadRequestException(latestRevision.validationError);
    }

    // Wave 2: uncached space membership + page access restrictions concurrently
    const [hasDirectOrGroupSpaceAccess] = await Promise.all([
      this.hasLiveSpaceAccess(user.id, page.spaceId),
      this.pageAccessService.validateCanView(page, user),
    ]);
    if (!hasDirectOrGroupSpaceAccess) {
      throw new ForbiddenException('Space membership has been revoked');
    }

    return { revision: latestRevision, attachment, page, user };
  }
}
