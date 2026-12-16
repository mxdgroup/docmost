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
  extractWebBundleFile,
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

  /**
   * Ensure an immutable revision record exists for an attachment.
   * Pre-existing or duplicated attachments are lazily recorded as revision 1
   * without touching or rewriting their original bytes.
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

    const buffer = await this.storageService.read(attachment.filePath);
    const hash = sha256Hex(buffer);
    const classification = await classifyAttachmentBytes(
      attachment.fileName,
      attachment.fileExt,
      buffer,
    );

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
          fileSize: buffer.length,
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

      return this.mapRevisionRow(inserted);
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
    const revision = await this.ensureCurrentRevision(attachment);

    const activeAllowed =
      viewerEnabled &&
      pilotAllowed &&
      isActiveKind(revision.viewerKind) &&
      !revision.validationError &&
      Boolean(this.environmentService.getMxdFileViewerOrigin()) &&
      this.environmentService.getMxdFileViewerInternalSecret().length >= 16;

    const passiveAllowed =
      viewerEnabled && pilotAllowed && isPassiveKind(revision.viewerKind);

    const nativeAllowed = isNativeKind(revision.viewerKind);

    return {
      attachmentId: attachment.id,
      pageId: page.id,
      fileName: attachment.fileName,
      fileSize: Number(attachment.fileSize),
      fileExt: attachment.fileExt,
      mimeType: attachment.mimeType || 'application/octet-stream',
      revisionId: revision.id,
      revisionNumber: revision.revisionNumber,
      sha256: revision.sha256,
      viewerKind: revision.viewerKind,
      viewerEnabled,
      pilotAllowed,
      canPreviewPassive: passiveAllowed,
      canOpenActive: activeAllowed,
      canPreviewNative: nativeAllowed,
      canDownload: true,
      canReplace: canEdit,
      validationError: revision.validationError,
      manifestSummary: revision.manifestJson
        ? {
            entry: revision.manifestJson.entry,
            fileCount: revision.manifestJson.fileCount,
            totalUnpackedBytes: revision.manifestJson.totalUnpackedBytes,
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
   * Internal-only: verify viewer session cookie on EVERY entry load, reload,
   * and sub-asset request, then return the authorised immutable bytes.
   */
  async resolveSessionAsset(
    sessionToken: string,
    host: string,
    requestedPath: string,
  ): Promise<{
    buffer: Buffer;
    contentType: string;
    viewerKind: 'html' | 'web_bundle';
    isEntryDocument: boolean;
  }> {
    if (!this.environmentService.isMxdFileViewerEnabled()) {
      throw new ForbiddenException('File viewer is currently disabled');
    }

    const sessionHash = sha256Hex(sessionToken);
    const normalizedHost = normalizeHost(host);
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

    const { revision } = await this.verifyGrantLive(grant);

    const normalizedRel = normalizeBundleRelativePath(requestedPath);
    if (!normalizedRel) {
      throw new BadRequestException('Invalid asset path');
    }

    if (revision.viewerKind === 'html') {
      const expectedEntry = this.safeHtmlEntryFilename(revision.fileName);
      if (normalizedRel !== expectedEntry && normalizedRel !== 'index.html') {
        throw new NotFoundException('Asset not found');
      }
      const buffer = await this.storageService.read(revision.filePath);
      return {
        buffer,
        contentType: 'text/html; charset=utf-8',
        viewerKind: 'html',
        isEntryDocument: true,
      };
    }

    if (revision.viewerKind === 'web_bundle' && revision.manifestJson) {
      const archiveBuffer = await this.storageService.read(revision.filePath);
      const extracted = await extractWebBundleFile(
        archiveBuffer,
        revision.manifestJson as WebBundleManifestSummary,
        normalizedRel,
      );
      if (!extracted) {
        throw new NotFoundException('Bundle asset not found');
      }
      return {
        buffer: extracted.buffer,
        contentType: extracted.mimeType,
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
      .where('slotHost', 'like', `${candidate}%`)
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
   * Uncached direct-DB check for space membership (user or group) so removing
   * a user from a space revokes active viewer reloads immediately without
   * waiting for the Redis permission cache TTL.
   */
  private async hasLiveSpaceAccess(
    userId: string,
    spaceId: string,
  ): Promise<boolean> {
    const direct = await (this.db as any)
      .selectFrom('spaceMembers')
      .select(['id'])
      .where('spaceId', '=', spaceId)
      .where('userId', '=', userId)
      .limit(1)
      .executeTakeFirst();
    if (direct) return true;

    const viaGroup = await (this.db as any)
      .selectFrom('spaceMembers')
      .innerJoin('groupUsers', 'groupUsers.groupId', 'spaceMembers.groupId')
      .select(['spaceMembers.id'])
      .where('spaceMembers.spaceId', '=', spaceId)
      .where('groupUsers.userId', '=', userId)
      .limit(1)
      .executeTakeFirst();
    return Boolean(viaGroup);
  }

  /**
   * Authoritative live access check run on ticket redemption AND on every
   * subsequent document/asset request.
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

    // 1. Check user session still active (revokes immediately on logout / password change)
    if (grant.userSessionId) {
      const activeSession = await this.userSessionRepo.findActiveById(
        grant.userSessionId,
      );
      if (!activeSession) {
        throw new UnauthorizedException('Docmost session is no longer active');
      }
    }

    // 2. Check user exists and is active
    const user = await this.userRepo.findById(grant.userId, grant.workspaceId);
    if (!user || user.deactivatedAt || user.deletedAt) {
      throw new UnauthorizedException('User account is not active');
    }

    // 3. Check attachment still exists and belongs to the expected page/workspace
    const attachment = await this.attachmentRepo.findById(grant.attachmentId);
    if (
      !attachment ||
      attachment.deletedAt ||
      attachment.workspaceId !== grant.workspaceId ||
      attachment.pageId !== grant.pageId
    ) {
      throw new NotFoundException('Attachment is no longer available');
    }

    // 4. Check page still exists and is not trashed/deleted
    const page = await this.pageRepo.findById(grant.pageId);
    if (!page || page.deletedAt || page.workspaceId !== grant.workspaceId) {
      throw new NotFoundException('Page is no longer available');
    }

    // 5. Check pilot allowlist live
    if (!this.isPilotAllowed(user, page)) {
      throw new ForbiddenException(
        'File viewer access is outside the current pilot scope',
      );
    }

    // 6. Re-verify effective page access (uncached live space membership + page restrictions)
    const hasDirectOrGroupSpaceAccess = await this.hasLiveSpaceAccess(
      user.id,
      page.spaceId,
    );
    if (!hasDirectOrGroupSpaceAccess) {
      throw new ForbiddenException('Space membership has been revoked');
    }
    await this.pageAccessService.validateCanView(page, user);

    // 7. Confirm the grant's revision is still the current active revision
    const latestRevision = await this.getLatestRevision(attachment.id);
    if (!latestRevision || latestRevision.id !== grant.revisionId) {
      throw new ConflictException(
        'This file has been replaced with a newer revision — reopen it from Docmost',
      );
    }
    if (latestRevision.validationError) {
      throw new BadRequestException(latestRevision.validationError);
    }

    return { revision: latestRevision, attachment, page, user };
  }
}
