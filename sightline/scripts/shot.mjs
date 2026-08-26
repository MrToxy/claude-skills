#!/usr/bin/env node
// sightline shot — render a page to PNG so the agent can look at what it built.
//
//   node scripts/shot.mjs .sight/<effort>/probes/07/schema.html [out.png]
//   node scripts/shot.mjs http://localhost:3778
//
// A file written is not a page that renders. A layout that collapsed, a wire
// drawn through a box, a control that never painted — all invisible in the
// source and obvious in the picture. Nothing is offered to the user until this
// has been read.
//
// Serves the file's own directory so relative assets resolve, stubs the
// `sight.state` shim so a page written for `page-serve` renders standalone,
// and captures the full scroll height rather than one viewport. Nothing is
// installed: Chrome is already on the machine, or set CHROME=<path>. No deps.

import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { die } from './lib.mjs';

const TARGET = process.argv[2] ?? die('usage: shot.mjs <file.html|url> [out.png]');
const isUrl = /^https?:\/\//.test(TARGET);
const OUT = process.argv[3] ?? (isUrl
  ? 'shot.png'
  : join(dirname(TARGET), `${basename(TARGET, extname(TARGET))}.png`));
const WIDTH = Number(process.env.SHOT_WIDTH ?? 1400);
const MAXH = Number(process.env.SHOT_HEIGHT ?? 4000);

const CHROMES = [
  process.env.CHROME,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].filter(Boolean);

// A page written against `page-serve` calls sight.state on load. Standalone it
// must still render, so the shim is stubbed rather than absent.
const STUB = `<script>window.sight={state:()=>{},last:()=>Promise.resolve(null)};</script>`;
const TYPES = {
  '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};

let server, url = TARGET;
if (!isUrl) {
  const root = dirname(resolve(TARGET));
  await readFile(resolve(TARGET), 'utf8').catch(() => die(`no page at ${TARGET}`));
  server = createServer(async (req, res) => {
    const rel = req.url.split('?')[0];
    const path = rel === '/' ? resolve(TARGET) : join(root, rel.slice(1));
    const buf = await readFile(path).catch(() => null);
    if (!buf) return res.writeHead(404).end();
    if (extname(path) === '.html') {
      const html = buf.toString();
      return res.writeHead(200, { 'content-type': 'text/html' })
        .end(html.includes('</head>') ? html.replace('</head>', `${STUB}</head>`) : STUB + html);
    }
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' }).end(buf);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/`;
}

const profile = await mkdtemp(join(tmpdir(), 'sight-shot-'));
let chrome, ws;
const cleanup = async () => {
  try { ws?.close(); } catch {}
  try { chrome?.kill('SIGKILL'); } catch {}
  server?.close();
  await rm(profile, { recursive: true, force: true });
};

chrome = spawn(CHROMES[0] && CHROMES.find(Boolean), [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

// Chrome prints the port it actually took on stderr; asking for 0 and reading it
// back is what lets two renders run at once without fighting over one port.
const devtools = await new Promise((ok, no) => {
  let buf = '';
  const t = setTimeout(() => no(new Error('chrome did not start')), 20000);
  chrome.stderr.on('data', (c) => {
    buf += c;
    const m = buf.match(/ws:\/\/[^\s]+/);
    if (m) { clearTimeout(t); ok(m[0]); }
  });
  chrome.on('error', () => { clearTimeout(t); no(new Error(`no chrome found — set CHROME=<path>`)); });
  chrome.on('exit', () => { clearTimeout(t); no(new Error('chrome exited')); });
}).catch(async (e) => { await cleanup(); die(e.message); });

ws = new WebSocket(devtools);
let seq = 0;
const waiting = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
};
await new Promise((r) => { ws.onopen = r; });

const call = (method, params = {}, sessionId) => new Promise((ok, no) => {
  const id = ++seq;
  waiting.set(id, (m) => (m.error ? no(new Error(m.error.message)) : ok(m.result)));
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
});

try {
  const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
  const metrics = (h) => call('Emulation.setDeviceMetricsOverride',
    { width: WIDTH, height: h, deviceScaleFactor: 2, mobile: false }, sessionId);
  await metrics(900);
  await call('Page.enable', {}, sessionId);
  await call('Page.navigate', { url }, sessionId);

  // Twice, deliberately: the first pass waits for the fonts the document starts
  // with, and a webfont requested during render only enters the queue after it.
  await call('Runtime.evaluate', {
    expression: `(async () => {
      const settle = () => document.fonts.ready.then(() => new Promise((r) => setTimeout(r, 300)));
      await settle(); await settle();
      return document.documentElement.scrollHeight;
    })()`,
    awaitPromise: true,
  }, sessionId);

  const { result } = await call('Runtime.evaluate',
    { expression: 'document.documentElement.scrollHeight' }, sessionId);
  await metrics(Math.min(MAXH, Math.max(400, result.value ?? 900)));
  await new Promise((r) => setTimeout(r, 250));

  const { data } = await call('Page.captureScreenshot', { format: 'png' }, sessionId);
  await writeFile(OUT, Buffer.from(data, 'base64'));
  console.log(`rendered ${OUT}`);
} catch (e) {
  await cleanup();
  die(`render failed: ${e.message}`);
}
await cleanup();
process.exit(0);
