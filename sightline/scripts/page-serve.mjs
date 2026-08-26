#!/usr/bin/env node
// sightline page — serve one HTML file and hear what the user did to it.
//
//   node scripts/page-serve.mjs .sight/<effort>/probes/07/schema.html
//
// One micro-world, served, two-way. The page calls `sight.state(obj)` whenever
// the user changes something, the value is written beside the file, and three
// seconds after they stop one block arrives on stdout naming what moved. Run it
// under Monitor (persistent) — stdout is the change feed, not a log.
//
//   you   write the html  ──→ they open it
//   they  change something ──→ sight.state({...}) ──→ 3s quiet ──→ "page: 2 changes"
//
// `sight.state` is injected; the page does not import anything. Last state is
// served back at /state so a reload does not lose their work. No deps.

import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { die } from './lib.mjs';

const FILE = process.argv[2] ?? die('usage: page-serve.mjs <file.html>');
const PORT = Number(process.env.PORT ?? 3778);
const SETTLE = Number(process.env.SETTLE ?? 3000);
const STATE = join(dirname(FILE), `${basename(FILE, extname(FILE))}.state.json`);

const SHIM = `<script>
window.sight = {
  state: (o) => fetch('/state', { method: 'PUT', headers: { 'content-type': 'application/json' },
                                  body: JSON.stringify(o) }),
  last: () => fetch('/state').then((r) => r.json()).catch(() => null),
};
</script>`;

let last = await readFile(STATE, 'utf8').then(JSON.parse).catch(() => null);
let base = last;                       // what the last change block was measured against
let seeded = last !== null;            // the page's opening push is not a change
let timer;

// ── diff ────────────────────────────────────────────────────────────────────
// Flattened to paths so a change reads as one line each, whatever the shape of
// the state the page chose to report.
const flat = (v, path = '', out = {}) => {
  if (v === null || typeof v !== 'object') { out[path || '.'] = v; return out; }
  if (Array.isArray(v)) v.forEach((x, i) => flat(x, `${path}[${i}]`, out));
  else for (const [k, x] of Object.entries(v)) flat(x, path ? `${path}.${k}` : k, out);
  return out;
};

const show = (v) => (typeof v === 'string' ? `"${v}"` : JSON.stringify(v));

function report(next) {
  // The first state a fresh page reports is what the agent already wrote into it.
  // Diffing that against nothing turns "they added one column" into thirty lines.
  if (!seeded) { seeded = true; base = next; return; }
  const [a, b] = [flat(base ?? {}), flat(next ?? {})];
  const lines = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!(k in a)) lines.push(`  + ${k} = ${show(b[k])}`);
    else if (!(k in b)) lines.push(`  - ${k}`);
    else if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) lines.push(`  ~ ${k}  ${show(a[k])} → ${show(b[k])}`);
  }
  if (!lines.length) return;
  console.log(`page: ${lines.length} change${lines.length > 1 ? 's' : ''} — ${FILE}`);
  console.log(lines.slice(0, 40).join('\n'));
  if (lines.length > 40) console.log(`  … and ${lines.length - 40} more`);
  base = next;
}

// ── serve ───────────────────────────────────────────────────────────────────
const body = (req) => new Promise((r) => { let s = ''; req.on('data', (c) => (s += c)).on('end', () => r(s)); });

createServer(async (req, res) => {
  const url = req.url.split('?')[0];

  if (url === '/state' && req.method === 'PUT') {
    let next;
    try { next = JSON.parse(await body(req)); }
    catch { return res.writeHead(400).end('state is not JSON'); }
    last = next;
    await writeFile(STATE, JSON.stringify(next, null, 2));
    console.error(`saved ${STATE}`);          // stderr: a save is not an event
    clearTimeout(timer);
    timer = setTimeout(() => report(last), SETTLE);
    return res.writeHead(204).end();
  }
  if (url === '/state') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(last));

  // Any other path is served relative to the html, so a page may split itself
  // into a few files without a build step.
  const rel = url === '/' ? basename(FILE) : url.slice(1);
  const path = url === '/' ? resolve(FILE) : join(dirname(resolve(FILE)), rel);
  const text = await readFile(path, 'utf8').catch(() => null);
  if (text === null) return res.writeHead(404).end();
  if (extname(path) !== '.html') {
    const types = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
    return res.writeHead(200, { 'content-type': types[extname(path)] ?? 'text/plain' }).end(text);
  }
  // injected last so the page's own scripts can call it on load
  res.writeHead(200, { 'content-type': 'text/html' }).end(text.replace('</head>', `${SHIM}</head>`));
}).listen(PORT, async () => {
  console.error(`page  http://localhost:${PORT}   ${FILE}`);
  console.error(`state ${STATE}`);
  // Rendered once at boot, on stdout, because a page is not offered to the user
  // until the agent has seen it — and a rule that says "look" is a rule that
  // does not fire six rows into an effort.
  try {
    const { execFile } = await import('node:child_process');
    execFile(process.execPath, [join(import.meta.dirname, 'shot.mjs'), FILE], (err, out) => {
      console.log(err ? `(no render: ${String(err.message).split('\n')[0]})` : out.trim());
    });
  } catch {}
});
