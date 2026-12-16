import { createViewerServer } from './server';

const port = parseInt(process.env.PORT || '3100', 10);
const host = process.env.HOST || '0.0.0.0';
const docmostInternalUrl =
  process.env.DOCMOST_INTERNAL_URL || 'http://docmost:3000';
const docmostAppOrigin = (process.env.DOCMOST_APP_ORIGIN || '').trim();
const internalSecret = (
  process.env.MXD_FILE_VIEWER_INTERNAL_SECRET || ''
).trim();
const cookieSecure =
  (process.env.VIEWER_COOKIE_SECURE || 'true').toLowerCase() !== 'false';

if (!internalSecret || internalSecret.length < 16) {
  console.error(
    'FATAL: MXD_FILE_VIEWER_INTERNAL_SECRET must be set (>= 16 chars)',
  );
  process.exit(1);
}

const server = createViewerServer({
  docmostInternalUrl,
  docmostAppOrigin,
  internalSecret,
  cookieSecure,
});

server.listen(port, host, () => {
  console.log(
    `[docmost-viewer] listening on http://${host}:${port} (docmost=${docmostInternalUrl}, frameAncestors=${docmostAppOrigin || 'none'})`,
  );
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});
