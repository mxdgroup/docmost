/**
 * Repeatable synthetic-fixture browser E2E suite for the MxD multi-format file viewer.
 * Runs against built Docmost + built @docmost/viewer behind a local HTTPS TLS proxy
 * (docs.localhost + *.viewer.localhost) across Chromium, Firefox and WebKit.
 *
 * Uses ONLY small synthetic fixtures — never contains private business documents.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');

const playwrightModule = process.env.PLAYWRIGHT_MODULE || 'playwright';
const { chromium, firefox, webkit } = require(playwrightModule);

const DOCMOST_INTERNAL = process.env.DOCMOST_INTERNAL_URL || 'http://127.0.0.1:3000';
const VIEWER_INTERNAL = process.env.VIEWER_INTERNAL_URL || 'http://127.0.0.1:3100';
const PROXY_PORT = Number(process.env.E2E_HTTPS_PORT || 8443);
const BASE_URL = `https://docs.localhost:${PROXY_PORT}`;
const ENGINES = (process.env.E2E_BROWSERS || 'chromium,firefox,webkit')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`ASSERTION FAILED: ${msg}`);
  }
  console.log(`  PASS  ${msg}`);
}

function startTlsProxy() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mxd-viewer-e2e-tls-'));
  const keyPath = path.join(tmpDir, 'key.pem');
  const certPath = path.join(tmpDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '2',
    '-subj', '/CN=docs.localhost',
    '-addext', 'subjectAltName=DNS:docs.localhost,DNS:viewer.localhost,DNS:*.viewer.localhost,DNS:localhost,IP:127.0.0.1',
  ], { stdio: 'ignore' });

  const server = https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (req, res) => {
      const rawHost = String(req.headers.host || '').toLowerCase();
      const hostname = rawHost.replace(/:\d+$/, '');
      const isViewer = hostname === 'viewer.localhost' || hostname.endsWith('.viewer.localhost');

      if (!isViewer && (req.url || '').startsWith('/api/internal/')) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      if (isViewer && (req.url || '').startsWith('/internal/')) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }

      const target = new URL(isViewer ? VIEWER_INTERNAL : DOCMOST_INTERNAL);
      const upstream = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            'x-forwarded-proto': 'https',
            'x-forwarded-host': rawHost,
          },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on('error', () => {
        res.writeHead(502);
        res.end('Bad Gateway');
      });
      req.pipe(upstream);
    },
  );

  // Forward WebSocket upgrades (/collab, /socket.io) to Docmost
  server.on('upgrade', (req, socket, head) => {
    const target = new URL(DOCMOST_INTERNAL);
    const up = http.request({
      hostname: target.hostname,
      port: target.port,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, 'x-forwarded-proto': 'https' },
    });
    up.on('upgrade', (upRes, upSock, upHead) => {
      const headers = Object.entries(upRes.headers)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        .join('\r\n');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers}\r\n\r\n`);
      if (upHead.length) socket.write(upHead);
      if (head.length) upSock.write(head);
      upSock.pipe(socket);
      socket.pipe(upSock);
    });
    up.on('error', () => socket.destroy());
    up.end();
  });

  return new Promise((resolve) => {
    server.listen(PROXY_PORT, '127.0.0.1', () => {
      console.log(`TLS proxy listening on ${BASE_URL}`);
      resolve({ server, tmpDir });
    });
  });
}

async function apiClient(cookie = '') {
  return {
    cookie,
    async post(route, body = {}) {
      const r = await fetch(`${BASE_URL}${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
        body: JSON.stringify(body),
      });
      const setCookies = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
      const txt = await r.text();
      let json = null;
      try { json = JSON.parse(txt); } catch { json = { raw: txt }; }
      return { status: r.status, ok: r.ok, json, setCookies };
    },
    async upload(name, buf, pageId) {
      const fd = new FormData();
      fd.append('pageId', pageId);
      fd.append('file', new Blob([buf]), name);
      const r = await fetch(`${BASE_URL}/api/files/upload`, {
        method: 'POST',
        headers: { Cookie: cookie },
        body: fd,
      });
      return { status: r.status, ok: r.ok, json: await r.json() };
    },
  };
}

async function buildFixtures() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mxd-viewer-e2e-fixtures-'));
  const interactiveHtml = `<!DOCTYPE html>
<html lang="en-GB"><head><meta charset="utf-8"><title>Synthetic Interactive Fixture</title></head>
<body>
  <h1 id="title">Synthetic Interactive App</h1>
  <span id="count">0</span>
  <button id="inc" type="button">Increment</button>
  <button id="dl" type="button">Download</button>
  <button id="probe" type="button">Probe</button>
  <pre id="out"></pre>
  <script>
    let n = Number(localStorage.getItem('syn_n') || '0');
    const c = document.getElementById('count');
    c.textContent = String(n);
    document.getElementById('inc').addEventListener('click', () => {
      n += 1; localStorage.setItem('syn_n', String(n)); c.textContent = String(n);
    });
    document.getElementById('dl').addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([JSON.stringify({ n })], { type: 'application/json' }));
      a.download = 'state.json'; a.click();
    });
    document.getElementById('probe').addEventListener('click', async () => {
      const res = { cookie: document.cookie, parentBlocked: false, outboundBlocked: false };
      try { void window.parent.document.title; } catch { res.parentBlocked = true; }
      try { await fetch('https://example.com/'); } catch { res.outboundBlocked = true; }
      document.getElementById('out').textContent = JSON.stringify(res);
    });
  </script>
</body></html>`;

  const zip = new JSZip();
  zip.file('mxd-bundle.json', JSON.stringify({ type: 'mxd-web-bundle', version: 1, entry: 'index.html' }));
  zip.file('index.html', '<!doctype html><html><head><link rel="stylesheet" href="./s.css"></head><body><div id="val">wait</div><script src="./a.js"></script></body></html>');
  zip.file('s.css', 'body { background: rgb(245, 250, 255); }');
  zip.file('a.js', 'fetch("./d.json").then(r=>r.json()).then(d=>{document.getElementById("val").textContent=d.ok;});');
  zip.file('d.json', JSON.stringify({ ok: 'bundle-verified' }));

  const files = {
    html: path.join(dir, 'interactive.html'),
    bundle: path.join(dir, 'demo.webbundle.zip'),
    md: path.join(dir, 'notes.md'),
    csv: path.join(dir, 'table.csv'),
    badJson: path.join(dir, 'broken.json'),
  };
  fs.writeFileSync(files.html, interactiveHtml);
  fs.writeFileSync(files.bundle, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  fs.writeFileSync(files.md, '# Safe MD\n<script>window.__xss=1</script>');
  fs.writeFileSync(files.csv, 'Col,Formula\nA,"=SUM(1,2)"\n');
  fs.writeFileSync(files.badJson, '{"bad": ');
  return { dir, files };
}

async function runForEngine(engineName, launcher, pageUrl, password) {
  console.log(`\n=== Browser E2E: ${engineName} ===`);
  const browser = await launcher.launch({ headless: true });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true });
  const page = await ctx.newPage();

  await page.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
  await page.locator('input[type="email"]').fill('ci-admin@mxd.test');
  await page.locator('input[type="password"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });

  await page.goto(pageUrl, { waitUntil: 'networkidle' });
  await page.locator('[data-testid="attachment-card"]').first().waitFor({ state: 'visible', timeout: 20000 });

  // 1. Standalone isolated tab (works consistently across Chromium, Firefox, AND WebKit ITP)
  const htmlCard = page.locator('[data-testid="attachment-card"]', { hasText: 'interactive.html' }).first();
  const [tab] = await Promise.all([
    ctx.waitForEvent('page', { timeout: 15000 }),
    htmlCard.locator('[data-testid="attachment-open-btn"]').click(),
  ]);
  await tab.waitForURL((u) => u.href.includes('.viewer.localhost:') && u.pathname.includes('/doc/'), { timeout: 15000 });
  assert(!tab.url().includes('ticket='), `${engineName}: standalone URL has no launch ticket`);
  await tab.locator('#inc').click();
  await tab.locator('#inc').click();
  await tab.reload({ waitUntil: 'networkidle' });
  const persisted = await tab.locator('#count').textContent();
  assert(persisted === '2', `${engineName}: standalone isolated localStorage persisted (count=${persisted})`);

  await tab.locator('#probe').click();
  await tab.waitForTimeout(300);
  const probe = JSON.parse((await tab.locator('#out').textContent()) || '{}');
  assert(probe.cookie === '' && probe.outboundBlocked, `${engineName}: isolation probe blocked cookie & outbound fetch`);

  const [dl] = await Promise.all([
    tab.waitForEvent('download', { timeout: 15000 }),
    tab.locator('#dl').click(),
  ]);
  const dlJson = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
  assert(dlJson.n === 2, `${engineName}: user-initiated Blob download delivered exact JSON state`);
  await tab.close();

  // 2. Multi-file web bundle in standalone isolated tab
  const bundleCard = page.locator('[data-testid="attachment-card"]', { hasText: 'demo.webbundle.zip' }).first();
  const [bTab] = await Promise.all([
    ctx.waitForEvent('page', { timeout: 15000 }),
    bundleCard.locator('[data-testid="attachment-open-btn"]').click(),
  ]);
  await bTab.waitForURL((u) => u.href.includes('/doc/index.html'), { timeout: 15000 });
  await bTab.waitForFunction(() => document.getElementById('val')?.textContent === 'bundle-verified', { timeout: 10000 });
  const bg = await bTab.evaluate(() => getComputedStyle(document.body).backgroundColor);
  assert(bg.includes('245, 250, 255'), `${engineName}: multi-file web bundle resolved relative CSS, JS & JSON`);
  await bTab.close();

  // 3. Passive CSV (formulas as literal data) + Markdown (XSS sanitised) + malformed JSON
  const csvCard = page.locator('[data-testid="attachment-card"]', { hasText: 'table.csv' }).first();
  await csvCard.locator('[data-testid="attachment-preview-btn"]').click();
  await csvCard.locator('[data-testid="delimited-preview-table"]').waitFor({ state: 'visible', timeout: 10000 });
  assert(((await csvCard.textContent()) || '').includes('=SUM(1,2)'), `${engineName}: CSV displays formula literally`);

  const mdCard = page.locator('[data-testid="attachment-card"]', { hasText: 'notes.md' }).first();
  await mdCard.locator('[data-testid="attachment-preview-btn"]').click();
  await mdCard.locator('[data-testid="markdown-preview-content"]').waitFor({ state: 'visible', timeout: 10000 });
  const xss = await page.evaluate(() => window.__xss || null);
  assert(xss === null, `${engineName}: Markdown sanitised script tag`);

  const badCard = page.locator('[data-testid="attachment-card"]', { hasText: 'broken.json' }).first();
  await badCard.locator('[data-testid="attachment-preview-btn"]').click();
  await badCard.locator('[data-testid="json-parse-error"]').waitFor({ state: 'visible', timeout: 10000 });
  assert(true, `${engineName}: malformed JSON displays validation error`);

  await ctx.close();
  await browser.close();
}

async function main() {
  const { server, tmpDir } = await startTlsProxy();
  const { dir: fixDir, files } = await buildFixtures();
  const password = 'CiTestPassword!2026';

  try {
    // Verify proxy blocks internal endpoints
    const blockedDocs = await fetch(`${BASE_URL}/api/internal/file-viewer/redeem`);
    assert(blockedDocs.status === 403, 'proxy blocks /api/internal/* on docs origin (403)');
    const blockedViewer = await fetch(`https://viewer.localhost:${PROXY_PORT}/internal/tls-ask`);
    assert(blockedViewer.status === 403, 'proxy blocks /internal/* on viewer origin (403)');

    // Bootstrap workspace + create page + attach synthetic fixtures via ProseMirror node or visible chooser
    const anon = await apiClient();
    const setup = await anon.post('/api/auth/setup', {
      workspaceName: 'CI Viewer Test',
      name: 'CI Admin',
      email: 'ci-admin@mxd.test',
      password,
    });
    assert(setup.ok, 'bootstrapped CI workspace');
    const admin = await apiClient(setup.setCookies);
    const spaces = await admin.post('/api/spaces', {});
    const general = (spaces.json.data?.items || spaces.json.data)[0];
    const created = await admin.post('/api/pages/create', { spaceId: general.id, title: 'CI Viewer Page' });
    const pageObj = created.json.data;
    const pageUrl = `${BASE_URL}/s/${general.slug}/p/page-${pageObj.slugId}`;

    // Upload fixtures through visible file chooser once in Chromium so attachment nodes persist in Yjs/Postgres
    const setupBrowser = await chromium.launch({ headless: true });
    const setupCtx = await setupBrowser.newContext({ ignoreHTTPSErrors: true });
    const sp = await setupCtx.newPage();
    await sp.goto(`${BASE_URL}/login`, { waitUntil: 'networkidle' });
    await sp.locator('input[type="email"]').fill('ci-admin@mxd.test');
    await sp.locator('input[type="password"]').fill(password);
    await sp.locator('button[type="submit"]').click();
    await sp.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 });
    await sp.goto(pageUrl, { waitUntil: 'networkidle' });
    await sp.locator('.ProseMirror[contenteditable="true"]').nth(1).waitFor({ state: 'visible', timeout: 20000 });
    await sp.waitForTimeout(800);

    for (const filePath of Object.values(files)) {
      await sp.locator('.ProseMirror[contenteditable="true"]').nth(1).click();
      await sp.keyboard.press('End');
      await sp.keyboard.press('Enter');
      await sp.keyboard.type('/file', { delay: 20 });
      await sp.getByText('File attachment', { exact: false }).first().waitFor({ state: 'visible', timeout: 10000 });
      const [chooser] = await Promise.all([
        sp.waitForEvent('filechooser', { timeout: 10000 }),
        sp.keyboard.press('Enter'),
      ]);
      await chooser.setFiles(filePath);
      await sp.getByText(path.basename(filePath), { exact: false }).first().waitFor({ state: 'visible', timeout: 20000 });
      await sp.waitForTimeout(400);
    }
    await sp.waitForTimeout(2500);
    await setupCtx.close();
    await setupBrowser.close();

    const map = { chromium, firefox, webkit };
    for (const name of ENGINES) {
      if (!map[name]) throw new Error(`Unknown browser engine: ${name}`);
      await runForEngine(name, map[name], pageUrl, password);
    }

    console.log('\nALL CI MULTI-FORMAT FILE VIEWER BROWSER E2E CHECKS PASSED');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(fixDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
