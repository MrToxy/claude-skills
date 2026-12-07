import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The VM's only way to GitHub. Its `gh` (vm/gh) writes each call to <outbox>/bastion/<repo>/<id>.req; this runs it with my
// own `gh` login if the allowlist below lets it, and answers in <id>.res. Everything in the outbox is written by the
// VM, so nothing there is trusted: the run's branch is re-read from the outbox repo on every call, its PR from
// GitHub, and the only push is that branch, fast-forward only. Never a merge, close, or any ref but factory/<slug>.
// The .req/.res files stay as the run's GitHub log.

export type Pr = { number: number; url: string };
// What a call may touch: the run's branch, its PR once open, and the repo as owner/name.
export type Ctx = { branch: string; pr: Pr | null; repo: string };
// Allowed: the args the host runs (its own -R, the PR spelled out), plus what must be checked on GitHub first.
export type Verdict =
  | { ok: true; args: string[]; check?: { run: string } | { comment: string } }
  | { ok: false; why: string };

type Target = "pr" | "run" | "none";
type Spec = { target: Target; flags: Record<string, "bool" | "value" | "file">; needsPr?: boolean };

const ALIASES: Record<string, string> = {
  "-q": "--jq", "-t": "--title", "-b": "--body", "-F": "--body-file", "-d": "--draft", "-B": "--base", "-H": "--head",
  "-c": "--comments", "-L": "--limit", "-X": "--method", "-f": "--raw-field",
};
const OUT = { "--json": "value", "--jq": "value" } as const;
const COMMANDS: Record<string, Spec> = {
  "pr view": { target: "pr", flags: { ...OUT, "--comments": "bool" } },
  "pr diff": { target: "pr", flags: { "--name-only": "bool", "--patch": "bool" }, needsPr: true },
  "pr checks": { target: "pr", flags: { ...OUT, "--required": "bool" }, needsPr: true },
  "pr create": { target: "none", flags: { "--title": "value", "--body": "value", "--body-file": "file", "--draft": "bool", "--base": "value", "--head": "value" } },
  "pr edit": { target: "pr", flags: { "--title": "value", "--body": "value", "--body-file": "file" }, needsPr: true },
  "pr comment": { target: "pr", flags: { "--body": "value", "--body-file": "file" }, needsPr: true },
  "pr ready": { target: "pr", flags: {}, needsPr: true },
  "run list": { target: "none", flags: { ...OUT, "--branch": "value", "--limit": "value" } },
  "run view": { target: "run", flags: { ...OUT, "--log": "bool", "--log-failed": "bool" } },
  "run rerun": { target: "run", flags: { "--failed": "bool" } },
};

// Pure: whether argv may run against ctx, and as what. Deny by default: an unknown command, flag or target is refused.
export function allow({ argv, ctx }: { argv: string[]; ctx: Ctx }): Verdict {
  if (argv[0] === "api") return allowApi({ argv: argv.slice(1), ctx });
  const name = argv.slice(0, 2).join(" ");
  const spec = COMMANDS[name];
  if (!spec) return deny(`gh ${name} is not allowed`);
  const parsed = parse({ argv: argv.slice(2), spec });
  if ("why" in parsed) return deny(parsed.why);
  const { positionals, flags } = parsed;
  if (positionals.length > 1) return deny("one target at most");
  if (spec.needsPr && !ctx.pr) return deny("the run has no open PR");

  let target: string[] = [];
  if (spec.target === "pr") {
    const p = positionals[0];
    if (p !== undefined && !isRunPr({ ref: p, ctx })) return deny(`${p} is not this run's PR`);
    target = [ctx.pr ? String(ctx.pr.number) : ctx.branch];
  } else if (spec.target === "run") {
    if (!/^\d+$/.test(positionals[0] ?? "")) return deny("a workflow run id is required");
    target = [positionals[0]];
  } else if (positionals.length) return deny(`gh ${name} takes no target`);

  if (name === "pr create") {
    if (ctx.pr) return deny(`the run already has PR #${ctx.pr.number}`);
    if (flags.has("--head") && flags.get("--head") !== ctx.branch) return deny(`--head must be ${ctx.branch}`);
    if (!flags.has("--base")) return deny("--base is required");
    flags.set("--head", ctx.branch);
  }
  if (name === "run list") {
    if (flags.has("--branch") && flags.get("--branch") !== ctx.branch) return deny(`--branch must be ${ctx.branch}`);
    flags.set("--branch", ctx.branch);
  }
  if (name === "run rerun" && !flags.has("--failed")) return deny("only gh run rerun <id> --failed");

  const args = [...argv.slice(0, 2), ...target, ...[...flags].flatMap(([k, v]) => (v === true ? [k] : [k, v])), "-R", ctx.repo];
  return { ok: true, args, ...(spec.target === "run" ? { check: { run: target[0] } } : {}) };
}

// Reads of the run's PR comments, reviews and files, and replies to its review comments. Nothing else, no GraphQL.
function allowApi({ argv, ctx }: { argv: string[]; ctx: Ctx }): Verdict {
  const parsed = parse({ argv, spec: { target: "none", flags: { "--method": "value", "--jq": "value", "--paginate": "bool", "--raw-field": "value" } } });
  if ("why" in parsed) return deny(parsed.why);
  const { positionals, flags, fields } = parsed;
  if (positionals.length !== 1) return deny("gh api takes one path");
  if (!ctx.pr) return deny("the run has no open PR");
  const method = String(flags.get("--method") ?? (fields.length ? "POST" : "GET")).toUpperCase();
  const path = positionals[0].replace(/^\//, "").replace("{owner}/{repo}", ctx.repo);
  const [route, query = ""] = path.split("?");
  if (!/^[a-z_]+=[\w-]+(&[a-z_]+=[\w-]+)*$|^$/.test(query)) return deny("query string not allowed");
  const base = `repos/${ctx.repo}`;
  const n = ctx.pr.number;
  const out = [...flags].filter(([k]) => k !== "--method" && k !== "--raw-field").flatMap(([k, v]) => (v === true ? [k] : [k, v]));
  if (method === "GET" && !fields.length) {
    if (![`${base}/pulls/${n}/comments`, `${base}/pulls/${n}/reviews`, `${base}/pulls/${n}/files`, `${base}/issues/${n}/comments`].includes(route))
      return deny(`GET ${route} is not allowed`);
    return { ok: true, args: ["api", path, ...out] };
  }
  const reply = new RegExp(`^${escape(base)}/pulls/${n}/comments/(\\d+)/replies$`).exec(route);
  if (method !== "POST" || !reply) return deny(`${method} ${route} is not allowed`);
  if (fields.length !== 1 || !fields[0].startsWith("body=")) return deny("a reply takes only -f body=…");
  return { ok: true, args: ["api", "-X", "POST", route, "-f", fields[0], ...out], check: { comment: reply[1] } };
}

function parse({ argv, spec }: { argv: string[]; spec: Spec }):
  | { positionals: string[]; flags: Map<string, string | true>; fields: string[] }
  | { why: string } {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const fields: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("-") || a === "-") {
      positionals.push(a);
      continue;
    }
    const [raw, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const flag = ALIASES[raw] ?? raw;
    const kind = spec.flags[flag];
    if (!kind) return { why: `${raw} is not allowed` };
    if (kind === "bool") {
      if (inline !== undefined) return { why: `${raw} takes no value` };
      flags.set(flag, true);
      continue;
    }
    const value = inline ?? argv[++i];
    if (value === undefined) return { why: `${raw} needs a value` };
    if (flag === "--raw-field") fields.push(value);
    else flags.set(flag, value);
  }
  return { positionals, flags, fields };
}

function isRunPr({ ref, ctx }: { ref: string; ctx: Ctx }): boolean {
  if (ref === ctx.branch) return true;
  if (!ctx.pr) return false;
  return ref === String(ctx.pr.number) || ref === `#${ctx.pr.number}` || ref.replace(/\/$/, "") === ctx.pr.url;
}

function deny(why: string): Verdict {
  return { ok: false, why };
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type Req = { argv: string[]; files?: Record<string, string> };
type Res = { code: number; stdout: string; stderr: string };

// Answers the VM's gh calls until the returned stop() is called. One call at a time, polled: the outbox is a mount
// the VM writes, file events across it are not to be trusted. One per run repo: `bare`, the outbox git the VM pushes
// that repo's branch to; `dir`, where its gh calls land.
export function startBastion({ repo, bare, dir }: { repo: string; bare: string; dir: string }): () => void {
  mkdirSync(dir, { recursive: true });
  const origin = run({ file: "git", args: ["remote", "get-url", "origin"], cwd: repo }).stdout.trim();
  const slug = /github\.com[:/](.+?\/.+?)(\.git)?$/.exec(origin)?.[1] ?? null;
  const state = { pushed: "", pr: null as Pr | null, busy: false };
  const timer = setInterval(() => {
    if (state.busy) return;
    state.busy = true;
    try {
      for (const f of readdirSync(dir).filter((x) => x.endsWith(".req")).sort()) {
        const id = f.slice(0, -4);
        if (existsSync(join(dir, `${id}.res`))) continue;
        const res = answer({ req: JSON.parse(readFileSync(join(dir, f), "utf8")) as Req, repo, bare, origin, slug, state });
        if (res.code !== 0 && res.stderr.startsWith("bastion:")) console.error(res.stderr.trim());
        writeFileSync(join(dir, `${id}.res.tmp`), JSON.stringify(res));
        renameSync(join(dir, `${id}.res.tmp`), join(dir, `${id}.res`));
      }
    } finally {
      state.busy = false;
    }
  }, 300);
  return () => clearInterval(timer);
}

function answer({ req, repo, bare, origin, slug, state }: {
  req: Req; repo: string; bare: string; origin: string; slug: string | null; state: { pushed: string; pr: Pr | null };
}): Res {
  const no = (why: string): Res => ({ code: 1, stdout: "", stderr: `bastion: ${why}\n` });
  if (!slug) return no(`origin ${origin || "(none)"} is not a GitHub repo`);
  // The run's branch: the one factory/* ref in the outbox repo. None yet or several → nothing runs.
  const refs = run({ file: "git", args: ["--git-dir", bare, "for-each-ref", "--format=%(refname:strip=2) %(objectname)", "refs/heads/factory/"], cwd: repo })
    .stdout.split("\n").filter(Boolean).map((l) => l.split(" "));
  if (refs.length !== 1) return no(refs.length ? `the outbox has ${refs.length} factory branches, expected 1` : "push the run's branch first");
  const [branch, sha] = refs[0];

  state.pr ??= openPr({ repo, slug, branch });
  const verdict = allow({ argv: req.argv, ctx: { branch, pr: state.pr, repo: slug } });
  if (!verdict.ok) return no(verdict.why);

  if (sha !== state.pushed) {
    // Never forced: a rewritten branch fails here instead of overwriting GitHub.
    const push = run({ file: "git", args: ["--git-dir", bare, "push", "-q", origin, `refs/heads/${branch}:refs/heads/${branch}`], cwd: repo });
    if (push.code !== 0) return no(`push of ${branch} failed:\n${push.stderr}`);
    state.pushed = sha;
  }
  if (verdict.check && !belongs({ check: verdict.check, repo, slug, branch, pr: state.pr })) return no("that run or comment is not this PR's");

  // A body file is the content the shim read in the VM, written here: no VM path reaches my gh.
  const missing = verdict.args.find((a, i) => verdict.args[i - 1] === "--body-file" && req.files?.[a] === undefined);
  if (missing !== undefined) return no(`${missing} was not sent`);
  const tmp = mkdtempSync(join(tmpdir(), "bastion-"));
  try {
    const args = verdict.args.map((a, i) => {
      if (verdict.args[i - 1] !== "--body-file") return a;
      const file = join(tmp, `body-${i}.md`);
      writeFileSync(file, req.files?.[a] ?? "");
      return file;
    });
    const res = run({ file: "gh", args, cwd: repo, timeoutMs: 120_000 });
    if (args[1] === "create" && res.code === 0) state.pr = openPr({ repo, slug, branch });
    return res;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function openPr({ repo, slug, branch }: { repo: string; slug: string; branch: string }): Pr | null {
  const r = run({ file: "gh", args: ["pr", "list", "-R", slug, "--head", branch, "--state", "open", "--json", "number,url", "-q", ".[0]"], cwd: repo });
  return r.code === 0 && r.stdout.trim() ? (JSON.parse(r.stdout) as Pr) : null;
}

// A workflow run must be on the run's branch; a review comment must be on its PR.
function belongs({ check, repo, slug, branch, pr }: {
  check: { run: string } | { comment: string }; repo: string; slug: string; branch: string; pr: Pr | null;
}): boolean {
  if ("run" in check) return run({ file: "gh", args: ["run", "view", check.run, "-R", slug, "--json", "headBranch", "-q", ".headBranch"], cwd: repo }).stdout.trim() === branch;
  const url = run({ file: "gh", args: ["api", `repos/${slug}/pulls/comments/${check.comment}`, "-q", ".pull_request_url"], cwd: repo }).stdout.trim();
  return pr !== null && url.endsWith(`/pulls/${pr.number}`);
}

function run({ file, args, cwd, timeoutMs }: { file: string; args: string[]; cwd: string; timeoutMs?: number }): Res {
  const r = spawnSync(file, args, { cwd, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error) : "") };
}
