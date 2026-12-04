#!/usr/bin/env node
// One full harness run, with a hard limit on fix attempts.
//   node prove.mjs <harness dir> --run <id> [--env KEY=VALUE]... [--max-attempts N]
// Reads <harness dir>/harness.json; every command gets HARNESS_DIR in its env. Steps, in order: acquire (each command's `export K=V` / `K=V` lines
// join the env), cwd, env checks, proof checks with the stack down, start + ready, proof checks with the
// stack up, then always stop and release. Writes <harness dir>/.local-stack/<id>.json (attempts + report).
// Exit: 0 READY · 1 red, attempts left · 3 attempt limit reached, NOT READY · 4 environment failure ·
// 2 usage or harness.json error. Run 1 is the baseline; runs 2..N+1 are fix attempts 1..N. An environment
// failure counts as no attempt.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const TAIL = 4000;

const args = parseArgs(process.argv.slice(2));
const harness = JSON.parse(readFileSync(join(args.dir, 'harness.json'), 'utf8'));
const maxAttempts = args.maxAttempts ?? harness.maxAttempts ?? 3;
const stateDir = join(args.dir, '.local-stack');
const statePath = join(stateDir, `${args.run}.json`);
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { runs: [] };

if (state.runs.at(-1)?.verdict === 'READY') finish({ code: 0, message: 'READY already: nothing to run' });
const counted = () => state.runs.filter((r) => r.verdict !== 'ENVIRONMENT').length;
if (counted() > maxAttempts) {
  finish({ code: 3, message: `attempt limit reached (${maxAttempts} fix attempts): NOT READY` });
}

const env = { ...process.env, HARNESS_DIR: args.dir, ...args.env };
const steps = [];
let cwd = args.dir;
let stack = null;
const verdict = await fullRun();
state.runs.push({ at: new Date().toISOString(), verdict, steps });
save();
const fixAttempt = Math.max(counted() - 1, 0);
const label = fixAttempt === 0 ? 'baseline run' : `fix attempt ${fixAttempt} of ${maxAttempts}`;
if (verdict === 'READY') finish({ code: 0, message: `READY (${label})` });
if (verdict === 'ENVIRONMENT') finish({ code: 4, message: `environment failure (${label}): NOT READY` });
if (fixAttempt >= maxAttempts) finish({ code: 3, message: `red after ${label}: attempt limit reached, NOT READY` });
finish({ code: 1, message: `red (${label}); ${maxAttempts - fixAttempt} fix attempt(s) left` });

async function fullRun() {
  try {
    for (const cmd of list(harness.acquire)) {
      const step = run({ kind: 'acquire', cmd });
      if (step.code !== 0) return 'ENVIRONMENT';
      Object.assign(env, exportsOf(step.stdout));
    }
    if (harness.cwd) {
      const step = run({ kind: 'cwd', cmd: harness.cwd });
      const dir = step.stdout.trim();
      if (step.code !== 0 || !dir) return 'ENVIRONMENT';
      cwd = resolve(args.dir, dir);
    }
    for (const cmd of list(harness.env)) if (run({ kind: 'env', cmd }).code !== 0) return 'ENVIRONMENT';
    let green = proofs('down');
    if (harness.start) {
      stack = startStack();
      const up = await waitReady();
      green = up && proofs('up') && green;
    }
    return green ? 'READY' : 'RED';
  } finally {
    await stopStack();
    for (const cmd of list(harness.release)) run({ kind: 'release', cmd });
  }
}

// Every proof check runs even after a red one, so one run reports them all.
function proofs(phase) {
  let green = true;
  for (const check of list(harness.proof)) {
    const { cmd, stack: needs = 'down', timeoutS = 300 } = typeof check === 'string' ? { cmd: check } : check;
    if (needs !== phase) continue;
    if (run({ kind: `proof:${phase}`, cmd, timeoutS }).code !== 0) green = false;
  }
  return green;
}

function startStack() {
  const child = spawn('bash', ['-c', harness.start.cmd], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => (out.stdout = (out.stdout + d).slice(-TAIL)));
  child.stderr.on('data', (d) => (out.stderr = (out.stderr + d).slice(-TAIL)));
  const step = { kind: 'start', cmd: harness.start.cmd, code: null, ...out };
  child.on('exit', (code, signal) => Object.assign(step, { code: code ?? signal, ...out }));
  steps.push(step);
  return { child, step, out };
}

async function waitReady() {
  const { ready, timeoutS = 300 } = harness.start;
  const deadline = Date.now() + timeoutS * 1000;
  while (Date.now() < deadline) {
    if (stack.step.code !== null) {
      steps.push({ kind: 'ready', cmd: ready, code: 1, stderr: 'the stack exited before it was ready' });
      return false;
    }
    if (spawnSync('bash', ['-c', ready], { cwd, env, timeout: 10_000 }).status === 0) {
      steps.push({ kind: 'ready', cmd: ready, code: 0 });
      return true;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  steps.push({ kind: 'ready', cmd: ready, code: 1, stderr: `not ready after ${timeoutS}s` });
  return false;
}

async function stopStack() {
  if (!stack || stack.step.code !== null) return;
  stack.step.stopped = true;
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try {
      process.kill(-stack.child.pid, signal);
    } catch {}
    const waitUntil = Date.now() + (signal === 'SIGTERM' ? 30_000 : 5_000);
    while (stack.step.code === null && Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 200));
    if (stack.step.code !== null) break;
  }
  Object.assign(stack.step, stack.out);
}

function run({ kind, cmd, timeoutS = 300 }) {
  const r = spawnSync('bash', ['-c', cmd], { cwd, env, encoding: 'utf8', timeout: timeoutS * 1000, maxBuffer: 64 * 1024 * 1024 });
  const step = {
    kind,
    cmd,
    code: r.error?.code === 'ETIMEDOUT' ? 124 : (r.status ?? 1),
    stdout: (r.stdout ?? '').slice(-TAIL),
    stderr: ((r.stderr ?? '') + (r.error?.code === 'ETIMEDOUT' ? `\ntimed out after ${timeoutS}s` : '')).slice(-TAIL),
  };
  steps.push(step);
  return step;
}

function exportsOf(text) {
  const vars = {};
  for (const m of text.matchAll(/(?:^|\s)([A-Z_][A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g)) {
    vars[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return vars;
}

function list(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function save() {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

function finish({ code, message }) {
  const last = state.runs.at(-1);
  const red = (last?.steps ?? []).filter((s) => s.code !== 0 && s.kind !== 'release' && !(s.kind === 'start' && s.stopped));
  console.log(JSON.stringify({ verdict: message, report: statePath, red: red.map(({ kind, cmd, code }) => ({ kind, cmd, code })) }));
  process.exit(code);
}

function parseArgs(argv) {
  const out = { env: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--run') out.run = argv[++i];
    else if (a === '--env') {
      const [k, ...v] = argv[++i].split('=');
      out.env[k] = v.join('=');
    } else if (a === '--max-attempts') out.maxAttempts = Number(argv[++i]);
    else if (!out.dir) out.dir = resolve(a);
    else usage(`unexpected argument ${a}`);
  }
  if (!out.dir || !out.run) usage('harness dir and --run <id> are required');
  if (!/^[\w.-]+$/.test(out.run)) usage('--run <id>: letters, digits, dot, dash, underscore');
  return out;
}

function usage(message) {
  console.error(`${message}\nusage: node prove.mjs <harness dir> --run <id> [--env KEY=VALUE]... [--max-attempts N]`);
  process.exit(2);
}
