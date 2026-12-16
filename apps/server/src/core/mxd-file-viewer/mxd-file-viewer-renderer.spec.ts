import * as http from 'node:http';
import { createViewerServer } from '../../../../../apps/viewer/src/server';

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : 0);
    });
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('apps/viewer HTTP renderer server', () => {
  const SECRET = 'renderer-unit-test-secret-0123456789abcdef';
  let mockDocmost: http.Server;
  let viewerServer: http.Server;
  let viewerPort: number;
  let assetStatus = 200;

  beforeAll(async () => {
    mockDocmost = http.createServer((req, res) => {
      if (req.headers['x-mxd-viewer-secret'] !== SECRET) {
        res.writeHead(403);
        res.end();
        return;
      }

      if (req.method === 'POST' && req.url === '/api/internal/file-viewer/redeem') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              viewerSessionToken: 'sess-token-xyz',
              entryPath: 'playbook.html',
              launchMode: 'embedded',
              expiresInSeconds: 600,
              attachmentId: 'att-1',
              revisionId: 'rev-1',
            },
          }),
        );
        return;
      }

      if (req.method === 'GET' && req.url?.startsWith('/api/internal/file-viewer/asset')) {
        if (assetStatus !== 200) {
          res.writeHead(assetStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'denied' }));
          return;
        }
        if (req.headers['x-mxd-viewer-session'] !== 'sess-token-xyz') {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Mxd-Viewer-Kind': 'html',
          'X-Mxd-Viewer-Entry': '1',
        });
        res.end('<!DOCTYPE html><html><body><h1>Isolated OK</h1></body></html>');
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const mockPort = await listen(mockDocmost);
    viewerServer = createViewerServer({
      docmostInternalUrl: `http://127.0.0.1:${mockPort}`,
      docmostAppOrigin: 'https://docs.mxd.digital',
      internalSecret: SECRET,
      cookieSecure: true,
    });
    viewerPort = await listen(viewerServer);
  });

  afterAll(async () => {
    await close(viewerServer);
    await close(mockDocmost);
  });

  beforeEach(() => {
    assetStatus = 200;
  });

  it('serves /health and rejects disallowed methods and unknown routes', async () => {
    const health = await fetch(`http://127.0.0.1:${viewerPort}/health`);
    expect(health.status).toBe(200);
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');

    const badMethod = await fetch(`http://127.0.0.1:${viewerPort}/launch`, {
      method: 'GET',
    });
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get('cache-control')).toContain('no-store');

    const unknown = await fetch(`http://127.0.0.1:${viewerPort}/secret`);
    expect(unknown.status).toBe(404);
  });

  it('redeems POST /launch ticket into HttpOnly Partitioned cookie and serves /doc/* with hardened CSP', async () => {
    const launchRes = await fetch(`http://127.0.0.1:${viewerPort}/launch`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Forwarded-Host': 's-0123456789abcdef01234567.viewer.mxd.group',
      },
      body: 'ticket=one-time-ticket',
    });

    expect(launchRes.status).toBe(303);
    expect(launchRes.headers.get('location')).toBe('/doc/playbook.html');
    const setCookie = launchRes.headers.get('set-cookie') || '';
    expect(setCookie).toContain('mxd_vs=sess-token-xyz');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=None');
    expect(setCookie).toContain('Partitioned');

    // Direct navigation without cookie must be denied with 401 and no-store
    const unauth = await fetch(`http://127.0.0.1:${viewerPort}/doc/playbook.html`, {
      headers: {
        'X-Forwarded-Host': 's-0123456789abcdef01234567.viewer.mxd.group',
      },
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get('cache-control')).toContain('no-store');

    // Authenticated cookie request serves original HTML verbatim with strict CSP
    const docRes = await fetch(`http://127.0.0.1:${viewerPort}/doc/playbook.html`, {
      headers: {
        Cookie: 'mxd_vs=sess-token-xyz',
        'X-Forwarded-Host': 's-0123456789abcdef01234567.viewer.mxd.group',
      },
    });
    expect(docRes.status).toBe(200);
    expect(docRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(docRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(docRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(docRes.headers.get('cache-control')).toContain('no-store');
    const csp = docRes.headers.get('content-security-policy') || '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self' blob: data:");
    expect(csp).toContain('frame-ancestors \'self\' https://docs.mxd.digital');
    expect(await docRes.text()).toContain('Isolated OK');

    // Revocation / replacement (409) propagates cleanly without serving bytes
    assetStatus = 409;
    const replacedRes = await fetch(`http://127.0.0.1:${viewerPort}/doc/playbook.html`, {
      headers: {
        Cookie: 'mxd_vs=sess-token-xyz',
        'X-Forwarded-Host': 's-0123456789abcdef01234567.viewer.mxd.group',
      },
    });
    expect(replacedRes.status).toBe(409);
    expect(await replacedRes.text()).toContain('newer revision');
  });
});
