import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import * as JSZip from 'jszip';
import { MxdFileViewerService } from './mxd-file-viewer.service';
import { MxdFileViewerInternalGuard } from './mxd-file-viewer.guards';
import { MxdViewerByteCache } from './mxd-viewer-byte-cache';
import { AttachmentType } from '../attachment/attachment.constants';

function createEnvMock(overrides: Record<string, any> = {}) {
  return {
    isMxdFileViewerEnabled: () => overrides.enabled ?? true,
    getMxdFileViewerOrigin: () => overrides.origin ?? 'https://viewer.mxd.group',
    isMxdFileViewerSubdomainIsolationEnabled: () => overrides.subdomain ?? true,
    getMxdFileViewerInternalSecret: () =>
      overrides.secret ?? 'test-viewer-internal-secret-0123456789abcdef',
    getMxdFileViewerPilotSpaceIds: () => overrides.pilotSpaces ?? [],
    getMxdFileViewerPilotUserEmails: () => overrides.pilotEmails ?? [],
  } as any;
}

describe('MxdFileViewerService & Guard', () => {
  it('derives deterministic per-(workspace, user, attachment) isolated slot hosts', () => {
    const svc = new MxdFileViewerService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      createEnvMock(),
      {} as any,
    );

    const a1 = svc.deriveSlotHost('ws-1', 'user-a', 'att-1');
    const a1Again = svc.deriveSlotHost('ws-1', 'user-a', 'att-1');
    const a2 = svc.deriveSlotHost('ws-1', 'user-a', 'att-2');
    const b1 = svc.deriveSlotHost('ws-1', 'user-b', 'att-1');
    const ws2 = svc.deriveSlotHost('ws-2', 'user-a', 'att-1');

    expect(a1.slotHost).toBe(a1Again.slotHost);
    expect(a1.slotHost).toMatch(/^s-[0-9a-f]{24}\.viewer\.mxd\.group$/);
    expect(a1.slotOrigin).toBe(`https://${a1.slotHost}`);
    // Different attachment, user, or workspace MUST yield distinct origins
    expect(a2.slotHost).not.toBe(a1.slotHost);
    expect(b1.slotHost).not.toBe(a1.slotHost);
    expect(ws2.slotHost).not.toBe(a1.slotHost);
  });

  it('enforces pilot allowlist by spaceId or email', () => {
    const svc = new MxdFileViewerService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      createEnvMock({
        pilotSpaces: ['space-pilot'],
        pilotEmails: ['alice@mxd.digital'],
      }),
      {} as any,
    );

    expect(
      svc.isPilotAllowed({ email: 'ALICE@mxd.digital' } as any, { spaceId: 'other' } as any),
    ).toBe(true);
    expect(
      svc.isPilotAllowed({ email: 'bob@mxd.digital' } as any, { spaceId: 'space-pilot' } as any),
    ).toBe(true);
    expect(
      svc.isPilotAllowed({ email: 'bob@mxd.digital' } as any, { spaceId: 'other' } as any),
    ).toBe(false);
  });

  it('blocks launch and preview when kill switch MXD_FILE_VIEWER_ENABLED=false', async () => {
    const svc = new MxdFileViewerService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      createEnvMock({ enabled: false }),
      {} as any,
    );

    await expect(
      svc.createLaunchGrant({
        attachmentId: 'att-1',
        mode: 'embedded',
        user: { id: 'u1', email: 'a@b.c' } as any,
        userSessionId: 'sess-1',
        workspace: { id: 'ws-1' } as any,
      }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      svc.redeemLaunchTicket('ticket', 's-123.viewer.mxd.group'),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      svc.resolveSessionAsset('sess', 's-123.viewer.mxd.group', 'index.html'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('rejects logout/revoked user sessions immediately during asset resolution', async () => {
    const dbMock = {
      selectFrom: (table: string) => {
        if (table === 'mxdViewerGrants') {
          return {
            selectAll: () => ({
              where: () => ({
                where: () => ({
                  executeTakeFirst: async () => ({
                    id: 'g1',
                    userId: 'u1',
                    userSessionId: 'revoked-session-id',
                    workspaceId: 'ws-1',
                    pageId: 'p1',
                    attachmentId: 'att-1',
                    revisionId: 'rev-1',
                    slotHost: 's-123.viewer.mxd.group',
                    revokedAt: null,
                    sessionExpiresAt: new Date(Date.now() + 60_000),
                  }),
                }),
              }),
            }),
          };
        }
        return {
          selectAll: () => ({
            where: () => ({
              orderBy: () => ({
                limit: () => ({
                  executeTakeFirst: async () => undefined,
                }),
              }),
            }),
          }),
        };
      },
    };

    const userSessionRepoMock = {
      findActiveById: jest.fn().mockResolvedValue(undefined),
    };
    const userRepoMock = {
      findById: jest.fn().mockResolvedValue({ id: 'u1', email: 'a@b.c' }),
    };
    const attachmentRepoMock = {
      findById: jest.fn().mockResolvedValue({ id: 'att-1', workspaceId: 'ws-1', pageId: 'p1' }),
    };
    const pageRepoMock = {
      findById: jest.fn().mockResolvedValue({ id: 'p1', workspaceId: 'ws-1', spaceId: 'sp-1' }),
    };

    const svc = new MxdFileViewerService(
      dbMock as any,
      attachmentRepoMock as any,
      pageRepoMock as any,
      userRepoMock as any,
      userSessionRepoMock as any,
      {} as any,
      createEnvMock(),
      {} as any,
    );

    await expect(
      svc.resolveSessionAsset('tok', 's-123.viewer.mxd.group', 'index.html'),
    ).rejects.toThrow(UnauthorizedException);
    expect(userSessionRepoMock.findActiveById).toHaveBeenCalledWith(
      'revoked-session-id',
    );
  });

  it('classifies non-ZIP metadata without downloading bytes from storage', async () => {
    const dbMock = {
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({
                executeTakeFirst: async () => undefined,
              }),
            }),
          }),
        }),
      }),
    };
    const storageMock = {
      read: jest.fn(),
      readStream: jest.fn(),
    };
    const svc = new MxdFileViewerService(
      dbMock as any,
      {
        findById: jest.fn().mockResolvedValue({
          id: 'att-pdf',
          pageId: 'p1',
          workspaceId: 'ws-1',
          type: AttachmentType.File,
          filePath: 'files/ws-1/huge.pdf',
          fileName: 'huge report.pdf',
          fileSize: 80 * 1024 * 1024,
          fileExt: '.pdf',
          mimeType: 'application/pdf',
          deletedAt: null,
        }),
      } as any,
      {
        findById: jest.fn().mockResolvedValue({
          id: 'p1',
          workspaceId: 'ws-1',
          spaceId: 'sp-1',
          deletedAt: null,
        }),
      } as any,
      {} as any,
      {} as any,
      storageMock as any,
      createEnvMock(),
      {
        validateCanViewWithPermissions: jest
          .fn()
          .mockResolvedValue({ canEdit: true }),
      } as any,
    );

    const meta = await svc.getMetadata(
      'att-pdf',
      { id: 'u1', email: 'a@b.c' } as any,
      { id: 'ws-1' } as any,
    );

    expect(meta.viewerKind).toBe('pdf');
    expect(meta.canPreviewNative).toBe(true);
    expect(meta.downloadUrl).toBe('/api/files/att-pdf/huge%20report.pdf');
    expect(storageMock.read).not.toHaveBeenCalled();
    expect(storageMock.readStream).not.toHaveBeenCalled();
  });

  it('caches unpacked web-bundle assets in memory across requests while still enforcing live auth', async () => {
    const zip = new JSZip();
    zip.file('index.html', '<html><body>hi</body></html>');
    zip.file('app.js', 'console.log("ok");');
    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' });

    const manifest = {
      entry: 'index.html',
      rootPrefix: '',
      fileCount: 2,
      totalUnpackedBytes: 46,
      explicitSource: 'filename' as const,
      files: [
        {
          path: 'index.html',
          zipEntryName: 'index.html',
          size: 28,
          compressedSize: 28,
          mimeType: 'text/html; charset=utf-8',
        },
        {
          path: 'app.js',
          zipEntryName: 'app.js',
          size: 18,
          compressedSize: 18,
          mimeType: 'text/javascript; charset=utf-8',
        },
      ],
    };

    const storageMock = {
      read: jest.fn().mockResolvedValue(zipBuffer),
    };
    let spaceMemberActive = true;

    const dbMock = {
      selectFrom: (table: string) => {
        if (table === 'mxdViewerGrants') {
          return {
            selectAll: () => ({
              where: () => ({
                where: () => ({
                  executeTakeFirst: async () => ({
                    id: 'g1',
                    userId: 'u1',
                    userSessionId: 'sess-1',
                    workspaceId: 'ws-1',
                    pageId: 'p1',
                    attachmentId: 'att-zip',
                    revisionId: 'rev-1',
                    slotHost: 's-123.viewer.mxd.group',
                    revokedAt: null,
                    sessionExpiresAt: new Date(Date.now() + 60_000),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'mxdAttachmentRevisions') {
          return {
            selectAll: () => ({
              where: () => ({
                orderBy: () => ({
                  limit: () => ({
                    executeTakeFirst: async () => ({
                      id: 'rev-1',
                      attachmentId: 'att-zip',
                      workspaceId: 'ws-1',
                      revisionNumber: 1,
                      filePath: 'files/ws-1/demo.webbundle.zip',
                      fileName: 'demo.webbundle.zip',
                      fileSize: zipBuffer.length,
                      fileExt: '.zip',
                      mimeType: 'application/zip',
                      sha256: 'a'.repeat(64),
                      viewerKind: 'web_bundle',
                      manifestJson: manifest,
                      validationError: null,
                      creatorId: 'u1',
                      createdAt: new Date(),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        // spaceMembers live check
        return {
          select: () => ({
            where: () => ({
              where: () => ({
                limit: () => ({
                  executeTakeFirst: async () =>
                    spaceMemberActive ? { id: 'sm-1' } : undefined,
                }),
              }),
            }),
          }),
        };
      },
    };

    const svc = new MxdFileViewerService(
      dbMock as any,
      {
        findById: jest.fn().mockResolvedValue({
          id: 'att-zip',
          workspaceId: 'ws-1',
          pageId: 'p1',
          deletedAt: null,
        }),
      } as any,
      {
        findById: jest.fn().mockResolvedValue({
          id: 'p1',
          workspaceId: 'ws-1',
          spaceId: 'sp-1',
          deletedAt: null,
        }),
      } as any,
      {
        findById: jest.fn().mockResolvedValue({
          id: 'u1',
          email: 'a@b.c',
          deactivatedAt: null,
          deletedAt: null,
        }),
      } as any,
      { findActiveById: jest.fn().mockResolvedValue({ id: 'sess-1' }) } as any,
      storageMock as any,
      createEnvMock(),
      { validateCanView: jest.fn().mockResolvedValue(undefined) } as any,
    );

    // Fetch entry and sub-asset concurrently -> only ONE storage read!
    const [entryRes, jsRes, entryAgain] = await Promise.all([
      svc.resolveSessionAsset('tok', 's-123.viewer.mxd.group', 'index.html'),
      svc.resolveSessionAsset('tok', 's-123.viewer.mxd.group', 'app.js'),
      svc.resolveSessionAsset('tok', 's-123.viewer.mxd.group', ''),
    ]);

    expect(entryRes.buffer.toString('utf8')).toContain('hi');
    expect(jsRes.buffer.toString('utf8')).toContain('console.log');
    expect(entryAgain.isEntryDocument).toBe(true);
    expect(storageMock.read).toHaveBeenCalledTimes(1);

    // Revoking space membership immediately blocks cached reads!
    spaceMemberActive = false;
    await expect(
      svc.resolveSessionAsset('tok', 's-123.viewer.mxd.group', 'app.js'),
    ).rejects.toThrow(ForbiddenException);
  });

  it('enforces LRU size cap, single-flight deduplication and pre-compression in MxdViewerByteCache', async () => {
    const cache = new MxdViewerByteCache({ maxTotalBytes: 100, ttlMs: 60_000 });
    cache.setHtml('k1', Buffer.alloc(60, 1));
    cache.setHtml('k2', Buffer.alloc(60, 2));

    expect(cache.get('k1')).toBeUndefined(); // evicted LRU
    expect(cache.get('k2')?.bytes).toBe(60);
    expect(cache.totalBytes).toBe(60);

    let loads = 0;
    const loader = async () => {
      loads++;
      await new Promise((r) => setTimeout(r, 10));
      return {
        kind: 'html' as const,
        payload: {
          raw: Buffer.alloc(30, 3),
          mimeType: 'text/html; charset=utf-8',
        },
        bytes: 30,
        expiresAt: Date.now() + 60_000,
      };
    };
    const [r1, r2, r3] = await Promise.all([
      cache.getOrLoad('k3', loader),
      cache.getOrLoad('k3', loader),
      cache.getOrLoad('k3', loader),
    ]);
    expect(loads).toBe(1);
    expect(r1.bytes).toBe(30);
    expect(r2.bytes).toBe(30);
    expect(r3.bytes).toBe(30);

    // Pre-compression test on compressible HTML > 1 KB
    const bigCache = new MxdViewerByteCache();
    const htmlBuf = Buffer.from('<html><body>' + 'hello world '.repeat(500) + '</body></html>');
    const entry = bigCache.setHtml('big', htmlBuf);
    const br = bigCache.encodePayload(entry, entry.payload, 'gzip, deflate, br');
    expect(br.contentEncoding).toBe('br');
    expect(br.buffer.length).toBeLessThan(htmlBuf.length / 5);
    // Second call returns the exact cached Buffer reference (0 CPU)
    const br2 = bigCache.encodePayload(entry, entry.payload, 'br');
    expect(br2.buffer).toBe(br.buffer);
  });

  it('enforces constant-time internal secret in MxdFileViewerInternalGuard', () => {
    const guard = new MxdFileViewerInternalGuard(createEnvMock());
    const makeCtx = (header?: string) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({
            headers: header ? { 'x-mxd-viewer-secret': header } : {},
          }),
        }),
      }) as any;

    expect(
      guard.canActivate(makeCtx('test-viewer-internal-secret-0123456789abcdef')),
    ).toBe(true);
    expect(() => guard.canActivate(makeCtx('wrong-secret'))).toThrow(
      ForbiddenException,
    );
    expect(() => guard.canActivate(makeCtx(undefined))).toThrow(
      ForbiddenException,
    );
  });
});
