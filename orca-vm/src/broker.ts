import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream";
import { createGunzip } from "node:zlib";
import { planAws } from "./aws.ts";
import { mirrorDir, readConfig, readOwned, readVm } from "./config.ts";
import { planGh, type Need } from "./gh.ts";
import { pushUpdates, refreshMirror, sendPack, type Update } from "./github.ts";
import { claimVersion, settleUpload } from "./publish.ts";
import { run } from "./run.ts";

export type Answer = { code: number; stdout: string; stderr: string; file?: string };
type GhCall = { argv: string[]; repo: string | null; branch: string | null; cwd: string; files: Record<string, string> };
type AwsCall = { argv: string[]; body?: string };
type Tokens = Record<string, string>;

const FRESH_MS = 3000;
const GIT_FETCH = /^\/git\/([a-z0-9._-]+\/[a-z0-9._-]+)\.git\/(info\/refs\?service=git-upload-pack|git-upload-pack)$/;
const JSON_LIMIT = 200 * 1024 * 1024;
const say = (stderr: string): Answer => ({ code: 1, stdout: "", stderr: `orca-vm: ${stderr}\n` });

export const startBroker = ({ name, tokens }: { name: string; tokens: Tokens }) => {
  const { token, brokerPort, repos } = readVm(name);
  const allowed = repos.map(({ slug }) => slug);
  const expected = Buffer.from(`Bearer ${token}`);
  const fetchedAt: Record<string, number> = {};
  const queues: Record<string, Promise<unknown>> = {};

  const inOrder = <T>({ repo, work }: { repo: string; work: () => Promise<T> }) => {
    const next = (queues[repo] ?? Promise.resolve()).then(work, work);
    queues[repo] = next.catch(() => {});
    return next;
  };

  const answer = async (request: IncomingMessage): Promise<Answer> => {
    const route = request.url ?? "";
    if (route === "/gh") return answerGh({ name, call: await readBody<GhCall>(request), allowed, tokens });
    if (route === "/aws") return answerAws({ name, call: await readBody<AwsCall>(request) });
    const repo = String(request.headers["x-repo"] ?? "").toLowerCase();
    if (!allowed.includes(repo)) return say(`${repo} is not a repo of this VM`);
    if (route === "/push") {
      const updates = JSON.parse(Buffer.from(String(request.headers["x-updates"]), "base64").toString()) as Update[];
      const { protectedBranches } = readConfig();
      await inOrder({ repo, work: () => pushUpdates({ vm: name, slug: repo, token: tokens[repo], updates, pack: request, protectedBranches }) });
      return { code: 0, stdout: "", stderr: "" };
    }
    return say(`no such call: ${route}`);
  };

  const answerFetch = async ({ request, response, repo, service }: { request: IncomingMessage; response: ServerResponse; repo: string; service: string }) => {
    if (!allowed.includes(repo)) throw new Error(`${repo} is not a repo of this VM`);
    const isListing = service.startsWith("info/refs");
    if (isListing) {
      await inOrder({ repo, work: async () => Date.now() - (fetchedAt[repo] ?? 0) < FRESH_MS || (await refreshMirror({ slug: repo, token: tokens[repo] }), (fetchedAt[repo] = Date.now())) });
    }
    response.writeHead(200, { "content-type": `application/x-git-upload-pack-${isListing ? "advertisement" : "result"}`, "cache-control": "no-cache" });
    const input = isListing ? undefined : request.headers["content-encoding"] === "gzip" ? pipeline(request, createGunzip(), () => {}) : request;
    await sendPack({ slug: repo, isListing, protocol: String(request.headers["git-protocol"] ?? ""), input, output: response });
  };

  const server = createServer(async (request, response) => {
    const given = Buffer.from(request.headers.authorization ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      response.writeHead(401).end();
      return;
    }
    const [, repo, service] = GIT_FETCH.exec(request.url ?? "") ?? [];
    if (repo != null) {
      const error = await answerFetch({ request, response, repo, service }).catch((reason: Error) => reason);
      if (error != null || service.startsWith("info/refs")) console.log(`${new Date().toISOString()} ${error == null ? "ok     " : "refused"} fetch ${repo}${error == null ? "" : ` | ${error.message.slice(0, 300)}`}`);
      if (error == null) return;
      if (response.headersSent) response.destroy();
      else response.writeHead(403, { "content-type": "text/plain" }).end(`orca-vm: ${error.message}\n`);
      return;
    }
    const result = await answer(request).catch((error: Error) => say(error.message));
    const what = request.headers["x-what"] == null ? "" : ` ${Buffer.from(String(request.headers["x-what"]), "base64").toString().replace(/\s+/g, " ").slice(0, 200)}`;
    console.log(`${new Date().toISOString()} ${result.code === 0 ? "ok     " : "refused"} ${request.url}${what}${result.code === 0 ? "" : ` | ${result.stderr.trim().slice(0, 300)}`}`);
    request.resume();
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
  });
  server.requestTimeout = 0;
  return new Promise<typeof server>((done, fail) => server.once("error", fail).listen(brokerPort, "127.0.0.1", () => done(server)));
};

const answerGh = async ({ name, call, allowed, tokens }: { name: string; call: GhCall; allowed: string[]; tokens: Tokens }): Promise<Answer> => {
  const plan = planGh({ argv: call.argv, repo: call.repo?.toLowerCase() ?? null, branch: call.branch, allowed });
  if (!plan.ok) return say(plan.why);
  const { repo, command, needs } = plan;
  const env = buildGhEnv(tokens[repo]);
  const numbers: string[] = [];
  for (const need of needs) {
    const { why, number } = await checkOwn({ name, repo, need, env });
    if (why != null) return say(why);
    if (number != null) numbers.push(number);
  }
  const targets = needs.length > 0 && numbers.length === plan.targets.length ? numbers : plan.targets;
  const folder = mkdtempSync(join(tmpdir(), "orca-vm-gh-"));
  try {
    const place = (path: string) => join(folder, resolve("/", call.cwd, path));
    for (const path of plan.files) {
      const content = call.files[path];
      if (content == null) return say(`${path} was not sent`);
      mkdirSync(dirname(place(path)), { recursive: true });
      writeFileSync(place(path), Buffer.from(content, "base64"));
    }
    const args = plan.args.map((arg) => {
      const [, flag, path, alt = ""] = /^(--body-file|--attach)=([^#]*)(#.*)?$/s.exec(arg) ?? [];
      return flag == null ? arg : `${flag}=${place(path)}${alt}`;
    });
    const isWithoutRepo = command === "api" || command === "stack link";
    const words = command.split(" ");
    return await run({
      file: "gh",
      args: command === "repo view" ? [...words, repo, ...args] : [...words, ...targets, ...args, ...(isWithoutRepo ? [] : ["-R", repo])],
      cwd: command === "stack link" ? mirrorDir(repo) : folder,
      env,
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

const checkOwn = async ({ name, repo, need, env }: { name: string; repo: string; need: Need; env: NodeJS.ProcessEnv }): Promise<{ why?: string; number?: string }> => {
  const own = Object.keys(readOwned(name)[repo] ?? {});
  const read = async (args: string[]) => {
    const { code, stdout } = await run({ file: "gh", args, env });
    return code === 0 ? (JSON.parse(stdout) as Record<string, unknown>) : null;
  };
  if (need.kind === "branch") return own.includes(need.ref) ? {} : { why: `push ${need.ref} from this VM first` };
  if (need.kind === "run") {
    const found = await read(["run", "view", need.ref, "-R", repo, "--json", "headBranch"]);
    return own.includes(String(found?.headBranch)) ? { number: need.ref } : { why: `run ${need.ref} is not on a branch of this VM` };
  }
  if (need.kind === "comment") {
    const [id, pull] = need.ref.split("@");
    const found = await read(["api", `repos/${repo}/pulls/comments/${id}`]);
    return String(found?.pull_request_url).endsWith(`/pulls/${pull}`) ? {} : { why: `comment ${id} is not on #${pull}` };
  }
  const found = await read(["pr", "view", need.ref, "-R", repo, "--json", "number,headRefName,isCrossRepository"]);
  if (found == null) return { why: `no pull request found for ${need.ref}` };
  return found.isCrossRepository === false && own.includes(String(found.headRefName)) ? { number: String(found.number) } : { why: `#${found.number} is not a pull request of this VM` };
};

const answerAws = async ({ name, call }: { name: string; call: AwsCall }): Promise<Answer> => {
  const plan = planAws({ argv: call.argv, aws: readConfig().aws });
  if (!plan.ok) return say(plan.why);
  if (plan.download == null && plan.upload == null) return run({ file: "aws", args: plan.args });
  const folder = mkdtempSync(join(tmpdir(), "orca-vm-aws-"));
  try {
    const file = join(folder, "package");
    if (plan.upload != null) return await upload({ name, file, args: plan.args, body: call.body, ...plan.upload });
    const result = await run({ file: "aws", args: plan.args.toSpliced(4, 0, file) });
    return result.code === 0 ? { ...result, file: readFileSync(file).toString("base64") } : result;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

const upload = async ({ name, file, args, body, target, version }: { name: string; file: string; args: string[]; body?: string; target: string; version: string }) => {
  if (body == null) return say("the package was not sent");
  const why = claimVersion({ name, version });
  if (why != null) return say(why);
  const content = Buffer.from(body, "base64");
  writeFileSync(file, content);
  const result = await run({ file: "aws", args: [...args, "--body", file] });
  settleUpload({ name, isUploaded: result.code === 0 });
  if (result.code === 0) console.log(`${new Date().toISOString()} published ${target} sha256:${createHash("sha256").update(content).digest("hex")}`);
  return result;
};

const buildGhEnv = (token: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  GH_TOKEN: token,
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_PAGER: "cat",
  NO_COLOR: "1",
});

const readBody = async <T>(request: IncomingMessage) => {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > JSON_LIMIT) throw new Error("the call is too large");
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString()) as T;
};
