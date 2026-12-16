import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { MxdFileViewerService } from './mxd-file-viewer.service';
import { MxdFileViewerInternalGuard } from './mxd-file-viewer.guards';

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
      selectFrom: () => ({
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
      }),
    };

    const userSessionRepoMock = {
      findActiveById: jest.fn().mockResolvedValue(undefined),
    };

    const svc = new MxdFileViewerService(
      dbMock as any,
      {} as any,
      {} as any,
      {} as any,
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
