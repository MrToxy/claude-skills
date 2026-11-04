import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { basename, join } from "node:path";

export type Run = { code: number; out: string; timedOut?: boolean };

// A shell command whose exit code is the verdict (gates, setup, demo checks).
export function sh({ cmd, cwd, timeoutMs }: { cmd: string; cwd: string; timeoutMs?: number }): Run {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, timeout: timeoutMs });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, timedOut: r.status === null && r.signal !== null };
}

// A program that must succeed; returns trimmed stdout, throws with stderr otherwise.
export function exec({ file, args, cwd, input }: { file: string; args: string[]; cwd: string; input?: string }): string {
  const r = spawnSync(file, args, { cwd, input, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${file} ${args.join(" ")} → exit ${r.status}\n${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

export function git({ args, cwd }: { args: string[]; cwd: string }): string {
  return exec({ file: "git", args, cwd });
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
