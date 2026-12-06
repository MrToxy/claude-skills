// node --test local-stack/scripts/  — slots.mjs and prove.mjs on throwaway harnesses (outside git, so leases sit in
// <harness>/.local-stack/).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url));

function harnessWith(config) {
  const dir = mkdtempSync(join(tmpdir(), 'local-stack-test-'));
  writeFileSync(join(dir, 'harness.json'), JSON.stringify(config));
  return dir;
}

function slots({ dir, args, env = {} }) {
  const r = spawnSync('node', [join(HERE, 'slots.mjs'), dir, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr, vars: exportsOf(r.stdout) };
}

function prove({ dir, args }) {
  const r = spawnSync('node', [join(HERE, 'prove.mjs'), dir, ...args], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function exportsOf(text) {
  return Object.fromEntries([...text.matchAll(/([A-Z_]+)=(\S+)/g)].map((m) => [m[1], m[2]]));
}

function leases(dir) {
  const file = join(dir, '.local-stack', 'leases.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
}

const SLOTTED = {
  slots: { max: 2, create: 'echo "$SLOT" >> created; echo "export DB=app_slot$SLOT"', destroy: 'echo "$SLOT" >> destroyed' },
};

test('claim creates slots up to the max, then refuses', () => {
  const dir = harnessWith(SLOTTED);
  const first = slots({ dir, args: ['claim', '--owner', 'a'] });
  const second = slots({ dir, args: ['claim', '--owner', 'b'] });
  const third = slots({ dir, args: ['claim', '--owner', 'c'] });

  assert.equal(first.vars.SLOT, '0');
  assert.equal(first.vars.DB, 'app_slot0');
  assert.equal(second.vars.SLOT, '1');
  assert.equal(second.vars.SLOT_PORT_OFFSET, '100');
  assert.equal(third.code, 1);
  assert.match(third.err, /every slot is leased/);
  assert.equal(readFileSync(join(dir, 'created'), 'utf8'), '0\n1\n');
});

test('release destroys the slot and frees its number', () => {
  const dir = harnessWith(SLOTTED);
  const first = slots({ dir, args: ['claim', '--owner', 'a'] });

  const released = slots({ dir, args: ['release'], env: first.vars });
  const again = slots({ dir, args: ['claim', '--owner', 'b'] });

  assert.equal(released.code, 0);
  assert.equal(readFileSync(join(dir, 'destroyed'), 'utf8'), '0\n');
  assert.equal(again.vars.SLOT, '0');
});

test('release refuses a lease that is not yours', () => {
  const dir = harnessWith(SLOTTED);
  const first = slots({ dir, args: ['claim', '--owner', 'a'] });

  const released = slots({ dir, args: ['release'], env: { ...first.vars, SLOT_LEASE: 'someone' } });

  assert.equal(released.code, 1);
  assert.equal(leases(dir).length, 1);
});

test('an expired lease is destroyed and its slot taken over', () => {
  const dir = harnessWith({ slots: { ...SLOTTED.slots, max: 1 } });
  slots({ dir, args: ['claim', '--owner', 'gone', '--ttl', '0'] });

  const taken = slots({ dir, args: ['claim', '--owner', 'next'] });

  assert.equal(taken.code, 0);
  assert.equal(taken.vars.SLOT, '0');
  assert.equal(readFileSync(join(dir, 'destroyed'), 'utf8'), '0\n');
  assert.deepEqual(leases(dir).map((l) => l.owner), ['next']);
});

test('claim refuses a slot the machine has no memory or disk for', () => {
  const dir = harnessWith({ slots: { ...SLOTTED.slots, needs: { memoryGB: 1e6 } } });

  const claimed = slots({ dir, args: ['claim', '--owner', 'a'] });

  assert.equal(claimed.code, 1);
  assert.match(claimed.err, /not enough memory/);
  assert.equal(existsSync(join(dir, 'created')), false);
  assert.deepEqual(leases(dir), []);
});

test('a failed create leaves no lease and is cleaned up', () => {
  const dir = harnessWith({ slots: { create: 'echo half-made; exit 3', destroy: 'echo "$SLOT" >> destroyed' } });

  const claimed = slots({ dir, args: ['claim', '--owner', 'a'] });

  assert.equal(claimed.code, 1);
  assert.match(claimed.err, /create failed for slot 0 \(exit 3\)/);
  assert.equal(readFileSync(join(dir, 'destroyed'), 'utf8'), '0\n');
  assert.deepEqual(leases(dir), []);
});

test('prove runs on a claimed slot and gives it back', () => {
  const dir = harnessWith({ ...SLOTTED, proof: ['test "$DB" = "app_slot$SLOT"'] });

  const proved = prove({ dir, args: ['--run', 'p'] });

  assert.equal(proved.code, 0, proved.out);
  assert.match(proved.out, /READY \(baseline run\)/);
  assert.deepEqual(leases(dir), []);
});

test('prove with every slot leased is an environment failure', () => {
  const dir = harnessWith({ slots: { ...SLOTTED.slots, max: 1, waitMin: 0 }, proof: ['true'] });
  slots({ dir, args: ['claim', '--owner', 'someone'] });

  const proved = prove({ dir, args: ['--run', 'p'] });

  assert.equal(proved.code, 4);
  assert.match(proved.out, /"kind":"slot"/);
});

test('commands see CODE_DIR: the repo the harness lives in, or the checkout the caller names', () => {
  const repo = mkdtempSync(join(tmpdir(), 'local-stack-repo-'));
  spawnSync('git', ['init', '-q', repo]);
  const dir = join(repo, '.claude', 'skills', 'verify');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'harness.json'), JSON.stringify({ proof: ['test -f "$CODE_DIR/feature.ts"'] }));
  const worktree = mkdtempSync(join(tmpdir(), 'local-stack-wt-'));
  writeFileSync(join(worktree, 'feature.ts'), '');

  const onRepo = prove({ dir, args: ['--run', 'repo'] });
  const onWorktree = prove({ dir, args: ['--run', 'wt', '--env', `CODE_DIR=${worktree}`] });

  assert.equal(onRepo.code, 1);
  assert.equal(onWorktree.code, 0, onWorktree.out);
});

function up({ dir, stdin = 'pipe' }) {
  const child = spawn('node', [join(HERE, 'prove.mjs'), dir, '--up'], { stdio: [stdin, 'pipe', 'pipe'] });
  const out = { text: '' };
  child.stdout.on('data', (d) => (out.text += d));
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  const firstLine = new Promise((r) => {
    const check = () => (out.text.includes('\n') ? r(JSON.parse(out.text.split('\n')[0])) : setTimeout(check, 50));
    check();
  });
  return { child, exited, firstLine };
}

const STACK = { ...SLOTTED, start: { cmd: 'echo $$ > stack.pid; exec sleep 600', ready: 'test -s stack.pid', timeoutS: 10 }, proof: ['false'] };

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('--up holds the stack until stdin closes, then stops it and releases the slot', async () => {
  const dir = harnessWith(STACK);
  const { child, exited, firstLine } = up({ dir });

  const line = await firstLine;
  const pid = Number(readFileSync(join(dir, 'stack.pid'), 'utf8'));
  const heldLeases = leases(dir).length;
  const runningWhileHeld = alive(pid);
  child.stdin.end();
  const code = await exited;

  assert.deepEqual(line, { up: true, cwd: dir, env: { SLOT: '0', SLOT_LEASE: line.env.SLOT_LEASE, SLOT_PORT_OFFSET: '0', DB: 'app_slot0' } });
  assert.equal(heldLeases, 1);
  assert.equal(runningWhileHeld, true);
  assert.equal(code, 0);
  assert.equal(alive(pid), false);
  assert.deepEqual(leases(dir), []);
});

test('--up with no stdin pipe holds the stack until a signal', async () => {
  const dir = harnessWith(STACK);
  const { child, exited, firstLine } = up({ dir, stdin: openSync('/dev/null', 'r') });

  await firstLine;
  await new Promise((r) => setTimeout(r, 500));
  const pid = Number(readFileSync(join(dir, 'stack.pid'), 'utf8'));
  const runningAfterEof = alive(pid);
  child.kill('SIGTERM');
  const code = await exited;

  assert.equal(runningAfterEof, true);
  assert.equal(code, 0);
  assert.equal(alive(pid), false);
  assert.deepEqual(leases(dir), []);
});

test('--up reports an environment failure and releases the slot', async () => {
  const dir = harnessWith({ ...STACK, env: ['echo docker down >&2; exit 1'] });
  const { exited, firstLine } = up({ dir });

  const line = await firstLine;
  const code = await exited;

  assert.equal(line.up, false);
  assert.equal(line.red[0].kind, 'env');
  assert.match(line.red[0].stderr, /docker down/);
  assert.equal(code, 4);
  assert.deepEqual(leases(dir), []);
});

test('--up exits 1 when the stack dies while held', async () => {
  const dir = harnessWith({ ...STACK, start: { cmd: 'echo $$ > stack.pid; sleep 1; exit 7', ready: 'test -s stack.pid', timeoutS: 10 } });
  const { exited, firstLine } = up({ dir });

  await firstLine;
  const code = await exited;

  assert.equal(code, 1);
  assert.deepEqual(leases(dir), []);
});
