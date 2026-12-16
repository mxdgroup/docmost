import * as http from 'node:http';
import * as querystring from 'node:querystring';

export interface ViewerServerConfig {
  docmostInternalUrl: string;
  docmostAppOrigin: string;
  internalSecret: string;
  cookieSecure: boolean;
}

const SESSION_COOKIE_NAME = 'mxd_vs';
const MAX_LAUNCH_BODY_BYTES = 8 * 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) {
      try {
        out[name] = decodeURIComponent(val);
      } catch {
        out[name] = val;
      }
    }
  }
  return out;
}

function readLimitedBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function resolveRequestHost(req: http.IncomingMessage): string {
  const forwardedHost = req.headers['x-forwarded-host'];
  const raw = Array.isArray(forwardedHost)
    ? forwardedHost[0]
    : forwardedHost || req.headers.host || '';
  return raw.split(',')[0].trim().toLowerCase();
}

function baseSecurityHeaders(
  frameAncestors: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    'Cache-Control': 'private, no-store, no-cache, must-revalidate',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors ${frameAncestors}; base-uri 'none'; form-action 'none'; object-src 'none';`,
    ...extra,
  };
}

function renderStatusHtml(title: string, message: string): string {
  return `<!DOCTYPE html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f6f7f9; color: #1d2330; display: grid; place-items: center; min-height: 100vh; padding: 24px; box-sizing: border-box; }
  .card { max-width: 480px; background: #fff; border: 1px solid #e1e5ec; border-radius: 10px; padding: 24px; box-shadow: 0 2px 10px rgba(0,0,0,.04); }
  h1 { margin: 0 0 8px; font-size: 18px; }
  p { margin: 0; font-size: 14px; line-height: 1.5; color: #4b5563; }
</style>
</head>
<body>
  <div class="card" role="alert">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </div>
</body>
</html>`;
}

function buildRenderedDocumentCsp(frameAncestors: string): string {
  return [
    "default-src 'none'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self' blob: data:",
    "worker-src 'self' blob:",
    `frame-ancestors ${frameAncestors}`,
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ');
}

function buildCookieHeader(opts: {
  token: string;
  maxAge: number;
  mode: 'embedded' | 'standalone';
  secure: boolean;
}): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(opts.token)}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${Math.max(1, Math.floor(opts.maxAge))}`,
  ];
  if (opts.mode === 'embedded') {
    if (opts.secure) {
      parts.push('Secure', 'SameSite=None', 'Partitioned');
    } else {
      parts.push('SameSite=Lax');
    }
  } else {
    parts.push('SameSite=Lax');
    if (opts.secure) {
      parts.push('Secure');
    }
  }
  return parts.join('; ');
}

export function createViewerServer(config: ViewerServerConfig): http.Server {
  const internalBase = config.docmostInternalUrl.replace(/\/+$/, '');
  const frameAncestors = config.docmostAppOrigin
    ? `'self' ${config.docmostAppOrigin}`
    : "'none'";

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const rawUrl = req.url || '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, 'http://viewer.internal');
    } catch {
      res.writeHead(400, baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('Bad Request');
      return;
    }

    const pathname = parsedUrl.pathname;

    // 1. Health endpoint
    if (pathname === '/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, baseSecurityHeaders("'none'", { Allow: 'GET, HEAD' }));
        res.end();
        return;
      }
      res.writeHead(200, baseSecurityHeaders("'none'", { 'Content-Type': 'application/json; charset=utf-8' }));
      res.end(method === 'HEAD' ? undefined : JSON.stringify({ status: 'ok' }));
      return;
    }

    // 2. Internal Caddy On-Demand TLS ask endpoint (never expose publicly through Caddy)
    if (pathname === '/internal/tls-ask') {
      if (method !== 'GET') {
        res.writeHead(405, baseSecurityHeaders("'none'", { Allow: 'GET' }));
        res.end();
        return;
      }
      const domain = parsedUrl.searchParams.get('domain') || '';
      if (!domain) {
        res.writeHead(400, baseSecurityHeaders("'none'"));
        res.end();
        return;
      }
      try {
        const upstream = await fetch(
          `${internalBase}/api/internal/file-viewer/tls-ask?domain=${encodeURIComponent(domain)}`,
          {
            method: 'GET',
            headers: { 'x-mxd-viewer-secret': config.internalSecret },
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          },
        );
        res.writeHead(upstream.ok ? 200 : 403, baseSecurityHeaders("'none'"));
        res.end();
      } catch {
        res.writeHead(502, baseSecurityHeaders("'none'"));
        res.end();
      }
      return;
    }

    // 3. One-time POST ticket redemption -> sets HttpOnly slot cookie and 303 redirects to clean /doc/<entry>
    if (pathname === '/launch') {
      if (method !== 'POST') {
        res.writeHead(
          405,
          baseSecurityHeaders(frameAncestors, {
            Allow: 'POST',
            'Content-Type': 'text/html; charset=utf-8',
          }),
        );
        res.end(
          renderStatusHtml(
            'Method not allowed',
            'Open this document from Docmost to start a viewer session.',
          ),
        );
        return;
      }

      const host = resolveRequestHost(req);
      let rawBody: string;
      try {
        rawBody = await readLimitedBody(req, MAX_LAUNCH_BODY_BYTES);
      } catch {
        res.writeHead(
          413,
          baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/html; charset=utf-8' }),
        );
        res.end(renderStatusHtml('Request too large', 'Launch payload exceeded maximum size.'));
        return;
      }

      const contentType = (req.headers['content-type'] || '').toLowerCase();
      let ticket = '';
      if (contentType.includes('application/json')) {
        try {
          const parsed = JSON.parse(rawBody);
          ticket = typeof parsed?.ticket === 'string' ? parsed.ticket : '';
        } catch {
          ticket = '';
        }
      } else {
        const form = querystring.parse(rawBody);
        const t = form.ticket;
        ticket = typeof t === 'string' ? t : Array.isArray(t) ? t[0] || '' : '';
      }

      if (!ticket || !host) {
        res.writeHead(
          400,
          baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/html; charset=utf-8' }),
        );
        res.end(
          renderStatusHtml(
            'Invalid launch request',
            'Open this file from Docmost to start an authorised viewer session.',
          ),
        );
        return;
      }

      try {
        const upstream = await fetch(`${internalBase}/api/internal/file-viewer/redeem`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-mxd-viewer-secret': config.internalSecret,
          },
          body: JSON.stringify({ ticket, host }),
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });

        if (!upstream.ok) {
          const status = upstream.status === 401 || upstream.status === 403 || upstream.status === 409 ? upstream.status : 403;
          res.writeHead(
            status,
            baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/html; charset=utf-8' }),
          );
          res.end(
            renderStatusHtml(
              'Access denied or expired',
              'This viewer launch grant is invalid, expired, or you no longer have access to this file. Reopen it from Docmost.',
            ),
          );
          return;
        }

        const payload: any = await upstream.json();
        const data = payload?.data ?? payload;
        const sessionToken: string = data?.viewerSessionToken;
        const entryPath: string = data?.entryPath || 'index.html';
        const launchMode: 'embedded' | 'standalone' =
          data?.launchMode === 'standalone' ? 'standalone' : 'embedded';
        const expiresInSeconds: number = Number(data?.expiresInSeconds) || 600;

        if (!sessionToken) {
          res.writeHead(
            502,
            baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/html; charset=utf-8' }),
          );
          res.end(renderStatusHtml('Viewer error', 'Could not establish a viewer session.'));
          return;
        }

        const cookie = buildCookieHeader({
          token: sessionToken,
          maxAge: expiresInSeconds,
          mode: launchMode,
          secure: config.cookieSecure,
        });

        const safeLocation = '/doc/' + entryPath.split('/').map(encodeURIComponent).join('/');
        res.writeHead(303, {
          ...baseSecurityHeaders(frameAncestors),
          'Set-Cookie': cookie,
          Location: safeLocation,
        });
        res.end();
        return;
      } catch {
        res.writeHead(
          502,
          baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/html; charset=utf-8' }),
        );
        res.end(renderStatusHtml('Viewer unavailable', 'Unable to verify authorisation with Docmost.'));
        return;
      }
    }

    // 4. Authorised document and package-local asset delivery
    if (pathname === '/doc' || pathname.startsWith('/doc/')) {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, baseSecurityHeaders(frameAncestors, { Allow: 'GET, HEAD' }));
        res.end();
        return;
      }

      const host = resolveRequestHost(req);
      const cookies = parseCookies(req.headers.cookie);
      const sessionToken = cookies[SESSION_COOKIE_NAME];

      if (!sessionToken || !host) {
        res.writeHead(
          401,
          baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/html; charset=utf-8' }),
        );
        res.end(
          method === 'HEAD'
            ? undefined
            : renderStatusHtml(
                'Viewer session required',
                'No active viewer session was presented. Open this file from Docmost, or click "Open in isolated tab" if your browser blocks embedded third-party cookies.',
              ),
        );
        return;
      }

      const rawRelPath =
        pathname.length > '/doc/'.length ? pathname.slice('/doc/'.length) : '';
      let decodedRelPath: string;
      try {
        decodedRelPath = rawRelPath
          ? rawRelPath
              .split('/')
              .map((seg) => decodeURIComponent(seg))
              .join('/')
          : '';
      } catch {
        res.writeHead(400, baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/plain; charset=utf-8' }));
        res.end('Bad Path');
        return;
      }

      const rawAcceptEnc = req.headers['accept-encoding'];
      const clientAcceptEncoding = Array.isArray(rawAcceptEnc)
        ? rawAcceptEnc.join(', ')
        : rawAcceptEnc || '';

      try {
        const upstream = await fetch(
          `${internalBase}/api/internal/file-viewer/asset?path=${encodeURIComponent(decodedRelPath)}`,
          {
            method: 'GET',
            headers: {
              'x-mxd-viewer-secret': config.internalSecret,
              'x-mxd-viewer-session': sessionToken,
              'x-mxd-viewer-host': host,
              ...(clientAcceptEncoding
                ? { 'x-mxd-accept-encoding': clientAcceptEncoding }
                : {}),
            },
            signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
          },
        );

        if (!upstream.ok) {
          const status = upstream.status;
          let title = 'Access denied';
          let message = 'You no longer have access to this file, or your viewer session has expired. Reopen it from Docmost.';
          if (status === 409) {
            title = 'File updated';
            message = 'This file has been replaced with a newer revision. Close this view and reopen it from Docmost to view the latest revision.';
          } else if (status === 404) {
            title = 'File not found';
            message = 'The requested file or asset is no longer available.';
          } else if (status === 401) {
            title = 'Session expired';
            message = 'Your Docmost or viewer session has expired or been logged out. Sign in and reopen this file from Docmost.';
          }
          res.writeHead(
            status,
            baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/html; charset=utf-8' }),
          );
          res.end(method === 'HEAD' ? undefined : renderStatusHtml(title, message));
          return;
        }

        const contentType =
          upstream.headers.get('content-type') || 'application/octet-stream';
        const precompressedEncoding = upstream.headers.get(
          'x-mxd-content-encoding',
        );
        const isEntry = upstream.headers.get('x-mxd-viewer-entry') === '1';
        const isHtml = contentType.toLowerCase().startsWith('text/html');
        const isSvg = contentType.toLowerCase().startsWith('image/svg+xml');
        const body = Buffer.from(await upstream.arrayBuffer());

        const headers: Record<string, string> = {
          'Content-Type': contentType,
          'Content-Length': String(body.length),
          'Cache-Control': 'private, no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'X-Robots-Tag': 'noindex, nofollow',
          'Cross-Origin-Resource-Policy': 'same-origin',
        };
        if (
          precompressedEncoding === 'br' ||
          precompressedEncoding === 'gzip'
        ) {
          headers['Content-Encoding'] = precompressedEncoding;
          headers['Vary'] = 'Accept-Encoding';
        }

        if (isHtml || isEntry) {
          headers['Content-Security-Policy'] =
            buildRenderedDocumentCsp(frameAncestors);
        } else if (isSvg) {
          headers['Content-Security-Policy'] =
            "default-src 'none'; style-src 'unsafe-inline'; sandbox";
        } else {
          headers['Content-Security-Policy'] = `default-src 'none'; frame-ancestors ${frameAncestors};`;
        }

        res.writeHead(200, headers);
        res.end(method === 'HEAD' ? undefined : body);
        return;
      } catch {
        res.writeHead(
          502,
          baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/html; charset=utf-8' }),
        );
        res.end(
          method === 'HEAD'
            ? undefined
            : renderStatusHtml('Viewer unavailable', 'Unable to retrieve authorised content from Docmost.'),
        );
        return;
      }
    }

    // Everything else is blocked
    res.writeHead(
      404,
      baseSecurityHeaders(frameAncestors, { 'Content-Type': 'text/plain; charset=utf-8' }),
    );
    res.end('Not Found');
  });

  // Match/exceed reverse-proxy idle keep-alive timeouts to avoid spurious 502s
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return server;
}
