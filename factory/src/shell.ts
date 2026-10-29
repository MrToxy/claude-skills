import { spawnSync } from "node:child_process";

export type Run = { code: number; out: string };

// A shell command whose exit code is the verdict (gates, setup, demo checks).
export function sh({ cmd, cwd }: { cmd: string; cwd: string }): Run {
  const r = spawnSync(cmd, { cwd, shell: true, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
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
