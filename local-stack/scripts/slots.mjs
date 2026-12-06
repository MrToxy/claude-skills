#!/usr/bin/env node
// Dynamic slots: each lease is one agent's private copy of the running stack, created on claim and destroyed on
// release, up to a max. What a slot is (its database from the template, its prefixes, its checkout) is the harness's:
// harness.json `slots.create` / `slots.destroy`. This script owns the rest: the lock, the count, the expiry, the free
// memory and disk check, the slot number and its port offset.
//   node slots.mjs <harness dir> claim --owner <who> [--note <why>] [--wait <minutes>] [--ttl <minutes>]
//   node slots.mjs <harness dir> renew | release          (SLOT + SLOT_LEASE from the env, as claim exported them)
//   node slots.mjs <harness dir> release --slot N --force (someone else's lease, after checking status)
//   node slots.mjs <harness dir> status
// claim prints `export SLOT=N SLOT_LEASE=<id> SLOT_PORT_OFFSET=<n>` plus the export lines `create` printed.
// Exit: 0 done · 1 refused (every slot leased after --wait, not enough memory or disk, create failed, not your
// lease) · 2 usage or harness.json error.
// Leases live in the harness's git common dir (shared by every worktree of the repo), else in <harness>/.local-stack/.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { freemem, platform } from 'node:os';
import { join, resolve } from 'node:path';

const LOCK_STALE_MS = 120_000;
const WAIT_STEP_MS = 5_000;

// Thrown, not exited, so the lock's finally still runs.
class Refused extends Error {}

const args = parseArgs(process.argv.slice(2));
const harness = readHarness(args.dir);
const slots = { max: 2, portStep: 100, ttlMin: 180, ...harness.slots };
const stateDir = stateDirOf(args.dir);
const leasesPath = join(stateDir, 'leases.json');

try {
  if (args.command === 'claim') await claim();
  else if (args.command === 'renew') locked(() => renew());
  else if (args.command === 'release') locked(() => release());
  else status();
} catch (error) {
  if (!(error instanceof Refused)) throw error;
  console.error(error.message);
  process.exit(1);
}

// Takes the lowest free slot number, creating that slot; waits up to --wait minutes while every slot is leased.
async function claim() {
  const deadline = Date.now() + (args.wait ?? 0) * 60_000;
  for (;;) {
    const result = locked(() => tryClaim());
    if (result !== 'busy') return result;
    if (Date.now() >= deadline) fail(`every slot is leased (max ${slots.max}): ${describe(readLeases())}`);
    await sleep(WAIT_STEP_MS);
  }
}

function tryClaim() {
  const leases = dropExpired(readLeases());
  const taken = new Set(leases.map((l) => l.slot));
  const slot = [...Array(slots.max).keys()].find((n) => !taken.has(n));
  if (slot === undefined) {
    writeLeases(leases);
    return 'busy';
  }
  checkResources();
  const env = slotEnv({ slot });
  const created = slots.create ? sh({ cmd: slots.create, env }) : { code: 0, stdout: '' };
  if (created.code !== 0) {
    if (slots.destroy) sh({ cmd: slots.destroy, env });
    writeLeases(leases);
    fail(`create failed for slot ${slot} (exit ${created.code}):\n${created.stdout}${created.stderr}`);
  }
  const lease = { slot, lease: randomUUID().slice(0, 8), owner: args.owner, note: args.note ?? '', at: now(), expires: expiry() };
  writeLeases([...leases, lease]);
  console.log(`export SLOT=${slot} SLOT_LEASE=${lease.lease} SLOT_PORT_OFFSET=${env.SLOT_PORT_OFFSET}`);
  for (const line of created.stdout.split('\n')) if (/^\s*(export\s+)?[A-Z_][A-Z0-9_]*=/.test(line)) console.log(line.trim());
  return lease;
}

// An expired lease's slot is destroyed and freed: its owner stopped renewing it.
function dropExpired(leases) {
  return leases.filter((l) => {
    if (Date.parse(l.expires) > Date.now()) return true;
    if (slots.destroy) sh({ cmd: slots.destroy, env: slotEnv({ slot: l.slot }) });
    return false;
  });
}

// Refuses a new slot the machine can't hold: slots.needs { memoryGB, diskGB } free, measured where the harness lives.
function checkResources() {
  const { memoryGB = 0, diskGB = 0 } = slots.needs ?? {};
  const mem = availableMemoryGB();
  const disk = availableDiskGB();
  if (mem < memoryGB) fail(`not enough memory for a slot: ${mem.toFixed(1)} GB available, ${memoryGB} GB needed`);
  if (disk < diskGB) fail(`not enough disk for a slot: ${disk.toFixed(1)} GB free, ${diskGB} GB needed`);
}

// macOS's freemem leaves out memory it would give back at once (inactive, purgeable); vm_stat counts it.
function availableMemoryGB() {
  if (platform() !== 'darwin') return freemem() / 2 ** 30;
  const out = spawnSync('vm_stat', { encoding: 'utf8' }).stdout ?? '';
  const page = Number(out.match(/page size of (\d+)/)?.[1] ?? 16384);
  const pages = ['free', 'inactive', 'speculative', 'purgeable'].reduce(
    (sum, k) => sum + Number(out.match(new RegExp(`Pages ${k}:\\s+(\\d+)`))?.[1] ?? 0),
    0,
  );
  return (pages * page) / 2 ** 30;
}

function availableDiskGB() {
  const s = statfsSync(args.dir);
  return (s.bavail * s.bsize) / 2 ** 30;
}

function renew() {
  const leases = readLeases();
  const mine = ownLease(leases);
  mine.expires = expiry();
  writeLeases(leases);
}

function release() {
  const leases = readLeases();
  const target = args.force ? leases.find((l) => l.slot === args.slot) : ownLease(leases);
  if (!target) return;
  if (slots.destroy) {
    const destroyed = sh({ cmd: slots.destroy, env: slotEnv({ slot: target.slot }) });
    if (destroyed.code !== 0) console.error(`destroy of slot ${target.slot} exited ${destroyed.code}:\n${destroyed.stdout}${destroyed.stderr}`);
  }
  writeLeases(leases.filter((l) => l !== target));
}

function ownLease(leases) {
  const slot = Number(process.env.SLOT);
  const mine = leases.find((l) => l.slot === slot && l.lease === process.env.SLOT_LEASE);
  if (!mine) fail(`no lease ${process.env.SLOT_LEASE} on slot ${process.env.SLOT}: claim one first (status: ${describe(leases)})`);
  return mine;
}

function status() {
  const leases = readLeases();
  console.log(`max ${slots.max}; ${leases.length} leased${leases.length ? `: ${describe(leases)}` : ''}`);
}

function describe(leases) {
  return leases.map((l) => `slot ${l.slot} ${l.owner}${l.note ? ` (${l.note})` : ''} until ${l.expires}`).join('; ') || 'none';
}

function slotEnv({ slot }) {
  return { ...process.env, HARNESS_DIR: args.dir, SLOT: String(slot), SLOT_PORT_OFFSET: String(slot * slots.portStep) };
}

function sh({ cmd, env }) {
  const r = spawnSync('bash', ['-c', cmd], { cwd: args.dir, env, encoding: 'utf8', timeout: 600_000 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: (r.stderr ?? '') + (r.error ? `\n${r.error.message}` : '') };
}

// The leases file is read and written only under the lock: a directory, made atomically.
function locked(fn) {
  mkdirSync(stateDir, { recursive: true });
  const lock = join(stateDir, 'lock');
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
      else if (Date.now() > deadline) fail(`lock ${lock} held for over a minute`);
      else spawnSync('sleep', ['0.2']);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function readLeases() {
  return existsSync(leasesPath) ? JSON.parse(readFileSync(leasesPath, 'utf8')) : [];
}

function writeLeases(leases) {
  writeFileSync(leasesPath, `${JSON.stringify(leases, null, 2)}\n`);
}

function stateDirOf(dir) {
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  return r.status === 0 ? join(r.stdout.trim(), 'local-stack') : join(dir, '.local-stack');
}

function readHarness(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'harness.json'), 'utf8'));
  } catch (error) {
    usage(`${join(dir, 'harness.json')}: ${error.message}`);
  }
}

function expiry() {
  return new Date(Date.now() + (args.ttl ?? slots.ttlMin) * 60_000).toISOString();
}

function now() {
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function fail(message) {
  throw new Refused(message);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--owner') out.owner = argv[++i];
    else if (a === '--note') out.note = argv[++i];
    else if (a === '--wait') out.wait = Number(argv[++i]);
    else if (a === '--ttl') out.ttl = Number(argv[++i]);
    else if (a === '--slot') out.slot = Number(argv[++i]);
    else if (a === '--force') out.force = true;
    else if (!out.dir) out.dir = resolve(a);
    else if (!out.command) out.command = a;
    else usage(`unexpected argument ${a}`);
  }
  if (!out.dir || !['claim', 'renew', 'release', 'status'].includes(out.command)) usage('harness dir and a command are required');
  if (out.command === 'claim' && !out.owner) usage('claim needs --owner <who>');
  if (out.force && !Number.isInteger(out.slot)) usage('--force needs --slot N');
  return out;
}

function usage(message) {
  console.error(`${message}\nusage: node slots.mjs <harness dir> claim --owner <who> [--note <why>] [--wait <min>] [--ttl <min>] | renew | release [--slot N --force] | status`);
  process.exit(2);
}
