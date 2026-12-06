#!/usr/bin/env node
// One full harness run, with a hard limit on fix attempts; or, with --up, the stack up for a caller.
//   node prove.mjs <harness dir> --run <id> [--env KEY=VALUE]... [--max-attempts N]
//   node prove.mjs <harness dir> --up [--run <id>] [--env KEY=VALUE]...
// Reads <harness dir>/harness.json; every command gets HARNESS_DIR and CODE_DIR in its env. Steps, in order: a slot (slots.mjs
// claim, when harness.json has `slots`), acquire (each command's `export K=V` / `K=V` lines join the env), cwd, env
// checks, proof checks with the stack down, start + ready, proof checks with the stack up, then always stop, release
// and give the slot back. Writes <harness dir>/.local-stack/<id>.json (attempts + report).
// Exit: 0 READY · 1 red, attempts left · 3 attempt limit reached, NOT READY · 4 environment failure ·
// 2 usage or harness.json error. Run 1 is the baseline; runs 2..N+1 are fix attempts 1..N. An environment
// failure counts as no attempt.
// --up runs no proof check and counts no attempt: slot, acquire, cwd, env checks, start + ready, then one JSON line
// {"up":true,"cwd":…,"env":{…}} (env = what the slot and acquire exported), and it holds the stack until a stdin pipe
// closes, SIGTERM or SIGINT; then it stops, releases and exits 0. Not up: {"up":false,"red":[…]}, exit 4 for an environment
// failure, 1 when the stack did not come up. The stack dying while held: exit 1.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, fstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAIL = 4000;
const SLOTS = join(dirname(fileURLToPath(import.meta.url)), 'slots.mjs');

const args = parseArgs(process.argv.slice(2));
const harness = JSON.parse(readFileSync(join(args.dir, 'harness.json'), 'utf8'));
const owner = `prove:${args.run ?? `up-${process.pid}`}`;
// CODE_DIR: the checkout whose code the stack runs. A caller building on a worktree (the factory) passes it with
// --env; by default it is the repo the harness lives in.
const env = { ...process.env, HARNESS_DIR: args.dir, CODE_DIR: repoRoot(), ...args.env };
const exported = {};
const steps = [];
let cwd = args.dir;
let stack = null;
let slot = false;

if (args.up) await holdUp();

const maxAttempts = args.maxAttempts ?? harness.maxAttempts ?? 3;
const stateDir = join(args.dir, '.local-stack');
const statePath = join(stateDir, `${args.run}.json`);
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { runs: [] };

if (state.runs.at(-1)?.verdict === 'READY') finish({ code: 0, message: 'READY already: nothing to run' });
const counted = () => state.runs.filter((r) => r.verdict !== 'ENVIRONMENT').length;
if (counted() > maxAttempts) {
  finish({ code: 3, message: `attempt limit reached (${maxAttempts} fix attempts): NOT READY` });
}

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
    const prepared = prepare();
    if (prepared !== 'OK') return prepared;
    let green = proofs('down');
    if (harness.start) {
      stack = startStack();
      const up = await waitReady();
      green = up && proofs('up') && green;
    }
    return green ? 'READY' : 'RED';
  } finally {
    await tearDown();
  }
}

async function holdUp() {
  let code = 0;
  try {
    if (prepare() !== 'OK') code = 4;
    else if (harness.start) {
      stack = startStack();
      if (!(await waitReady())) code = 1;
    }
    if (code === 0) {
      console.log(JSON.stringify({ up: true, cwd, env: exported }));
      code = await hold();
    } else console.log(JSON.stringify({ up: false, red: redSteps(steps) }));
  } finally {
    await tearDown();
  }
  process.exit(code);
}

// Until stdin closes or a SIGTERM/SIGINT; the slot's lease renewed meanwhile. 1 when the stack exits by itself.
function hold() {
  return new Promise((done) => {
    const every = ((harness.slots?.ttlMin ?? 180) * 60_000) / 3;
    const renew = slot ? setInterval(() => run({ kind: 'renew', cmd: `node ${q(SLOTS)} ${q(args.dir)} renew` }), every) : null;
    let ended = false;
    const end = (code) => {
      if (ended) return;
      ended = true;
      clearInterval(renew);
      done(code);
    };
    // A pipe's close (a FIFO, or the socket Node gives a spawned child) is the caller letting go. Any other stdin (a
    // terminal, /dev/null) holds until a signal.
    const stdin = fstatSync(0);
    if (stdin.isFIFO() || stdin.isSocket()) {
      process.stdin.on('end', () => end(0));
      process.stdin.resume();
    }
    process.on('SIGTERM', () => end(0));
    process.on('SIGINT', () => end(0));
    stack?.child.on('exit', (c) => {
      if (!ended) console.error(`the stack exited (${c}) while held:\n${stack.out.stderr || stack.out.stdout}`);
      end(1);
    });
  });
}

function repoRoot() {
  const r = spawnSync('git', ['-C', args.dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : args.dir;
}

// The slot, acquire, cwd and env checks: everything before the stack starts. Any failure is the environment's.
function prepare() {
  if (harness.slots) {
    const wait = harness.slots.waitMin ?? 30;
    const step = run({ kind: 'slot', cmd: `node ${q(SLOTS)} ${q(args.dir)} claim --owner ${q(owner)} --wait ${wait}`, timeoutS: wait * 60 + 600 });
    if (step.code !== 0) return 'ENVIRONMENT';
    slot = true;
    addExports(step.stdout);
  }
  for (const cmd of list(harness.acquire)) {
    const step = run({ kind: 'acquire', cmd });
    if (step.code !== 0) return 'ENVIRONMENT';
    addExports(step.stdout);
  }
  if (harness.cwd) {
    const step = run({ kind: 'cwd', cmd: harness.cwd });
    const dir = step.stdout.trim();
    if (step.code !== 0 || !dir) return 'ENVIRONMENT';
    cwd = resolve(args.dir, dir);
  }
  for (const cmd of list(harness.env)) if (run({ kind: 'env', cmd }).code !== 0) return 'ENVIRONMENT';
  return 'OK';
}

async function tearDown() {
  await stopStack();
  for (const cmd of list(harness.release)) run({ kind: 'release', cmd });
  if (slot) run({ kind: 'release', cmd: `node ${q(SLOTS)} ${q(args.dir)} release` });
}

function addExports(text) {
  const vars = exportsOf(text);
  Object.assign(env, vars);
  Object.assign(exported, vars);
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

function redSteps(all) {
  return all.filter((s) => s.code !== 0 && s.kind !== 'release' && s.kind !== 'renew' && !(s.kind === 'start' && s.stopped));
}

function q(text) {
  return `'${text.replaceAll("'", "'\\''")}'`;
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
  const red = redSteps(last?.steps ?? []).map(({ kind, cmd, code }) => ({ kind, cmd, code }));
  console.log(JSON.stringify({ verdict: message, report: statePath, red }));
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
    else if (a === '--up') out.up = true;
    else if (!out.dir) out.dir = resolve(a);
    else usage(`unexpected argument ${a}`);
  }
  if (!out.dir || (!out.run && !out.up)) usage('harness dir and --run <id> (or --up) are required');
  if (out.run && !/^[\w.-]+$/.test(out.run)) usage('--run <id>: letters, digits, dot, dash, underscore');
  return out;
}

function usage(message) {
  console.error(`${message}\nusage: node prove.mjs <harness dir> --run <id> [--env KEY=VALUE]... [--max-attempts N] | --up [--run <id>] [--env KEY=VALUE]...`);
  process.exit(2);
}
