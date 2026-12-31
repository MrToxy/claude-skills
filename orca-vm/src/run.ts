import { spawn } from "node:child_process";
import { pipeline, type Readable } from "node:stream";

export type Result = { code: number; stdout: string; stderr: string };
type Command = { file: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv; input?: Readable | string; stdoutTo?: NodeJS.WritableStream };

export const must = async (command: Command) => {
  const result = await run(command);
  if (result.code !== 0) throw new Error(`${command.file} ${command.args.slice(0, 3).join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim()}`);
  return result.stdout.trim();
};

export const run = ({ file, args, cwd, env, input, stdoutTo }: Command) =>
  new Promise<Result>((resolve) => {
    const child = spawn(file, args, { cwd, env: env ?? process.env, stdio: [input == null ? "ignore" : "pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    if (stdoutTo == null) child.stdout!.on("data", (part: Buffer) => out.push(part));
    else pipeline(child.stdout!, stdoutTo, () => {});
    child.stderr!.on("data", (part: Buffer) => err.push(part));
    child.on("error", (error) => resolve({ code: 127, stdout: "", stderr: error.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }));
    child.stdin?.on("error", () => {});
    if (typeof input === "string") child.stdin!.end(input);
    else if (input != null) pipeline(input, child.stdin!, () => {});
  });

const startedAt = Date.now();
export const log = (text: string) => console.error(`${((Date.now() - startedAt) / 1000).toFixed(1)}s ${text}`);
