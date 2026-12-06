import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { busy } from "./ledger.ts";

export type Run = { code: number; out: string; timedOut?: boolean };

// A shell command whose exit code is the verdict (gates, setup, demo checks).
// `shell`: true is /bin/sh (dash on Debian); "bash" for commands an agent wrote, which use bash's syntax.
export function sh({ cmd, cwd, timeoutMs, env, shell = true }: { cmd: string; cwd: string; timeoutMs?: number; env?: Record<string, string>; shell?: true | "bash" }): Run {
  const r = spawnSync(cmd, { cwd, shell, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, timeout: timeoutMs, env: env && { ...process.env, ...env } });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, timedOut: r.status === null && r.signal !== null };
}

// Async so the ledger's spinner keeps ticking through a long command; every chunk of output is a sign of life.
// Done when the process exits: a server it left in the background may hold its output open forever, so that gets
// DRAIN_MS to flush, then is let go.
const DRAIN_MS = 2000;
export function live({ file, args, cwd, detail }: { file: string; args: string[]; cwd: string; detail: string }): Promise<Run> {
  busy({ detail });
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    const take = (chunk: Buffer) => {
      out += chunk.toString();
      busy({ detail });
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", reject);
    const done = (status: number | null) => {
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: status ?? 1, out });
    };
    child.on("close", done);
    child.on("exit", (status) => setTimeout(() => done(status), DRAIN_MS).unref());
  });
}

// A program that must succeed; returns trimmed stdout, throws with stderr otherwise.
export function exec({ file, args, cwd, input, env }: { file: string; args: string[]; cwd: string; input?: string; env?: NodeJS.ProcessEnv }): string {
  const r = spawnSync(file, args, { cwd, input, env, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${file} ${args.join(" ")} → exit ${r.status}\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

export function git({ args, cwd }: { args: string[]; cwd: string }): string {
  return exec({ file: "git", args, cwd });
}

// A repo setup file (review rules, conventions, verify) at `path` from the repo root: base's copy once it is
// committed there, else the main checkout's untracked one, else null. Never the run's branch: a change can't
// rewrite the checks it is held to.
export function setupFile({ repo, base, path }: { repo: string; base: string; path: string }): string | null {
  if (sh({ cmd: `git cat-file -e ${JSON.stringify(`${base}:${path}`)}`, cwd: repo }).code === 0) return git({ args: ["show", `${base}:${path}`], cwd: repo });
  return existsSync(join(repo, path)) ? readFileSync(join(repo, path), "utf8") : null;
}

export function head({ cwd }: { cwd: string }): string {
  return git({ args: ["rev-parse", "HEAD"], cwd });
}

export function gh({ args, cwd }: { args: string[]; cwd: string }): string {
  return exec({ file: "gh", args, cwd });
}

// Commits everything the last agent changed. Returns false when there was nothing to commit.
export function commitAll({ cwd, message }: { cwd: string; message: string }): boolean {
  git({ args: ["add", "-A"], cwd });
  if (!git({ args: ["status", "--porcelain"], cwd })) return false;
  git({ args: ["commit", "--no-verify", "-m", message], cwd });
  return true;
}

export function tail({ text, lines }: { text: string; lines: number }): string {
  return text.split("\n").slice(-lines).join("\n");
}

// A test prove wrote for a review finding: the finding's spec, which no later agent may change.
export function isProof(path: string): boolean {
  return isTest(path) && /(^|[._-])prove([._-]|$)/.test(basename(path));
}

export function isTest(path: string): boolean {
  return /(^|\/)(tests?|__tests__|spec)\/|[._-](test|spec)\.[a-z]+$|_test\.go$/.test(path);
}

// Files no commit has and .gitignore doesn't hide: what an agent just created.
export function untracked({ cwd }: { cwd: string }): string[] {
  return git({ args: ["ls-files", "--others", "--exclude-standard"], cwd }).split("\n").filter(Boolean);
}

// Untracked scaffolding a run cut short left behind (prove or pin tests): deleted before the stage starts again,
// or a resumed stage would keep it as if a person wrote it and commit it.
export function clearScaffolding({ cwd, is }: { cwd: string; is: (path: string) => boolean }): void {
  for (const f of untracked({ cwd }).filter(is)) rmSync(join(cwd, f), { force: true });
}
