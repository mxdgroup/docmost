import * as JSZip from 'jszip';
import {
  classifyAttachmentBytes,
  extractWebBundleFile,
  normalizeBundleRelativePath,
  parseDelimitedText,
} from './mxd-file-viewer.classifier';
import { WEB_BUNDLE_LIMITS } from './mxd-file-viewer.types';

async function buildZip(
  entries: Record<string, string | Buffer | { content: string | Buffer; unixPermissions?: number }>,
): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, spec] of Object.entries(entries)) {
    if (typeof spec === 'string' || Buffer.isBuffer(spec)) {
      zip.file(name, spec);
    } else {
      zip.file(name, spec.content, { unixPermissions: spec.unixPermissions });
    }
  }
  return zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    platform: 'UNIX',
  });
}

describe('mxd-file-viewer.classifier', () => {
  it('classifies interactive HTML, passive previews, native media and download-only formats', async () => {
    expect(
      (await classifyAttachmentBytes('app.html', '.html', Buffer.from('<h1>Hi</h1>'))).viewerKind,
    ).toBe('html');
    expect(
      (await classifyAttachmentBytes('empty.htm', '.htm', Buffer.alloc(0))).validationError,
    ).toContain('empty');
    expect(
      (await classifyAttachmentBytes('notes.md', '.md', Buffer.from('# Hello'))).viewerKind,
    ).toBe('markdown');
    expect(
      (await classifyAttachmentBytes('readme.txt', '.txt', Buffer.from('plain'))).viewerKind,
    ).toBe('text');
    expect(
      (await classifyAttachmentBytes('data.csv', '.csv', Buffer.from('a,b\n1,2'))).viewerKind,
    ).toBe('csv');
    expect(
      (await classifyAttachmentBytes('data.tsv', '.tsv', Buffer.from('a\tb\n1\t2'))).viewerKind,
    ).toBe('tsv');
    expect(
      (await classifyAttachmentBytes('data.json', '.json', Buffer.from('{}'))).viewerKind,
    ).toBe('json');
    expect(
      (await classifyAttachmentBytes('doc.pdf', '.pdf', Buffer.from('%PDF'))).viewerKind,
    ).toBe('pdf');
    expect(
      (await classifyAttachmentBytes('pic.png', '.png', Buffer.from('png'))).viewerKind,
    ).toBe('image');
    expect(
      (await classifyAttachmentBytes('clip.mp3', '.mp3', Buffer.from('mp3'))).viewerKind,
    ).toBe('audio');
    expect(
      (await classifyAttachmentBytes('movie.mp4', '.mp4', Buffer.from('mp4'))).viewerKind,
    ).toBe('video');

    // Group 5: download-only (including SVG and Office docs)
    for (const [name, ext] of [
      ['report.docx', '.docx'],
      ['sheet.xlsx', '.xlsx'],
      ['deck.pptx', '.pptx'],
      ['vector.svg', '.svg'],
      ['unknown.bin', '.bin'],
    ]) {
      const res = await classifyAttachmentBytes(name, ext, Buffer.from('bytes'));
      expect(res.viewerKind).toBe('download_only');
      expect(res.validationError).toBeNull();
    }
  });

  it('keeps generic ZIP files as download_only even if they contain an index.html', async () => {
    const genericZip = await buildZip({
      'index.html': '<h1>Not declared as a web bundle</h1>',
      'notes.txt': 'hello',
    });
    const res = await classifyAttachmentBytes('archive.zip', '.zip', genericZip);
    expect(res.viewerKind).toBe('download_only');
    expect(res.manifest).toBeNull();
    expect(res.validationError).toBeNull();
  });

  it('validates explicit mxd-bundle.json web-bundle ZIPs and extracts relative assets', async () => {
    const bundleZip = await buildZip({
      'bundle/mxd-bundle.json': JSON.stringify({
        type: 'mxd-web-bundle',
        version: 1,
        entry: 'index.html',
      }),
      'bundle/index.html': '<!doctype html><script src="./assets/app.js"></script>',
      'bundle/assets/app.js': 'console.log("ok");',
      'bundle/assets/data.json': '{"count":42}',
    });

    const res = await classifyAttachmentBytes('widget.zip', '.zip', bundleZip);
    expect(res.viewerKind).toBe('web_bundle');
    expect(res.validationError).toBeNull();
    expect(res.manifest?.entry).toBe('index.html');
    expect(res.manifest?.rootPrefix).toBe('bundle/');
    expect(res.manifest?.fileCount).toBe(4);

    const js = await extractWebBundleFile(bundleZip, res.manifest!, 'assets/app.js');
    expect(js?.mimeType).toBe('text/javascript; charset=utf-8');
    expect(js?.buffer.toString('utf8')).toContain('console.log');

    // Reject path traversal on extraction
    expect(
      await extractWebBundleFile(bundleZip, res.manifest!, '../secret.txt'),
    ).toBeNull();
  });

  it('rejects path traversal, symlinks, disallowed extensions, deep paths and zip bombs in web bundles', async () => {
    const traversalZip = await buildZip({
      'mxd-bundle.json': '{"type":"mxd-web-bundle","version":1,"entry":"index.html"}',
      'index.html': '<h1>ok</h1>',
      '../evil.js': 'alert(1)',
    });
    expect(
      (await classifyAttachmentBytes('bad.zip', '.zip', traversalZip)).validationError,
    ).toContain('unsafe');

    const exeZip = await buildZip({
      'mxd-bundle.json': '{"type":"mxd-web-bundle","version":1,"entry":"index.html"}',
      'index.html': '<h1>ok</h1>',
      'payload.exe': 'MZ',
    });
    expect(
      (await classifyAttachmentBytes('bad.zip', '.zip', exeZip)).validationError,
    ).toContain('disallowed file type');

    const symlinkZip = await buildZip({
      'mxd-bundle.json': '{"type":"mxd-web-bundle","version":1,"entry":"index.html"}',
      'index.html': '<h1>ok</h1>',
      'link.js': { content: '/etc/passwd', unixPermissions: 0o120777 },
    });
    expect(
      (await classifyAttachmentBytes('symlink.zip', '.zip', symlinkZip)).validationError,
    ).toContain('symbolic link');

    const deepPath = Array.from({ length: WEB_BUNDLE_LIMITS.MAX_DEPTH + 2 }, (_, i) => `d${i}`).join('/') + '/a.js';
    const deepZip = await buildZip({
      'mxd-bundle.json': '{"type":"mxd-web-bundle","version":1,"entry":"index.html"}',
      'index.html': '<h1>ok</h1>',
      [deepPath]: '1',
    });
    expect(
      (await classifyAttachmentBytes('deep.zip', '.zip', deepZip)).validationError,
    ).toContain('unsafe or overly deep');

    // Highly compressible zip-bomb payload (>100:1 ratio)
    const bombPayload = Buffer.alloc(1024 * 1024, 'A');
    const bombZip = await buildZip({
      'mxd-bundle.json': '{"type":"mxd-web-bundle","version":1,"entry":"index.html"}',
      'index.html': '<h1>ok</h1>',
      'data.txt': bombPayload,
    });
    expect(
      (await classifyAttachmentBytes('bomb.zip', '.zip', bombZip)).validationError,
    ).toContain('compression ratio');
  });

  it('parses RFC 4180 CSV/TSV with Unicode, multiline quotes, bounds, errors and formulas-as-data', () => {
    const csv = [
      'ID,Title,Formula,Notes',
      '"1","MxD · Playbook","=SUM(A1:A2)","Line 1\nLine ""2"""',
      '"2","Normal","+cmd|\' /C calc\'","Plain"',
    ].join('\r\n');

    const parsed = parseDelimitedText(csv, ',');
    expect(parsed.parseError).toBeNull();
    expect(parsed.headers).toEqual(['ID', 'Title', 'Formula', 'Notes']);
    expect(parsed.totalRows).toBe(2);
    expect(parsed.rows[0][1]).toBe('MxD · Playbook');
    expect(parsed.rows[0][2]).toBe('=SUM(A1:A2)');
    expect(parsed.rows[0][3]).toBe('Line 1\nLine "2"');
    expect(parsed.formulaCellCount).toBe(2);

    const malformed = parseDelimitedText('a,b\n"unclosed,2', ',');
    expect(malformed.parseError).toContain('Unclosed quoted field');

    const bounded = parseDelimitedText('c1,c2,c3\n1,2,3\n4,5,6\n7,8,9', ',', 2, 2);
    expect(bounded.truncatedRows).toBe(true);
    expect(bounded.truncatedColumns).toBe(true);
    expect(bounded.rows).toHaveLength(2);
    expect(bounded.headers).toHaveLength(2);
  });

  it('rejects unsafe bundle relative paths', () => {
    expect(normalizeBundleRelativePath('assets/app.js')).toBe('assets/app.js');
    expect(normalizeBundleRelativePath('./index.html')).toBe('index.html');
    expect(normalizeBundleRelativePath('/etc/passwd')).toBeNull();
    expect(normalizeBundleRelativePath('../a.js')).toBeNull();
    expect(normalizeBundleRelativePath('a\\b.js')).toBeNull();
    expect(normalizeBundleRelativePath('a\0b.js')).toBeNull();
  });
});
