import { findGraphqlProblem } from "./graphql.ts";

export type Need = { kind: "pr" | "run" | "branch" | "comment"; ref: string };
export type GhPlan = { ok: false; why: string } | { ok: true; repo: string; command: string; args: string[]; targets: string[]; needs: Need[]; files: string[] };
type Kind = "flag" | "value" | "file" | "attach";
type Command = { target?: "pr" | "prs" | "issue" | "run" | "repo"; isTargetNeeded?: boolean; needs?: "pr" | "run" | "branch"; flags: Record<string, Kind>; short?: Record<string, string> };

const LIST = { json: "value", template: "value", limit: "value", state: "value", author: "value", assignee: "value", label: "value", search: "value" } as const;
const LIST_SHORT = { L: "limit", s: "state", A: "author", a: "assignee", l: "label", S: "search", t: "template" };

const COMMANDS: Record<string, Command> = {
  "pr view": { target: "pr", flags: { json: "value", template: "value", comments: "flag" }, short: { c: "comments", t: "template" } },
  "pr list": { flags: { ...LIST, head: "value", base: "value", draft: "flag" }, short: { ...LIST_SHORT, H: "head", B: "base", d: "draft" } },
  "pr diff": { target: "pr", flags: { "name-only": "flag", patch: "flag", color: "value" } },
  "pr checks": { target: "pr", flags: { json: "value", template: "value", required: "flag", watch: "flag", "fail-fast": "flag", interval: "value" }, short: { i: "interval", t: "template" } },
  "issue view": { target: "issue", isTargetNeeded: true, flags: { json: "value", template: "value", comments: "flag" }, short: { c: "comments", t: "template" } },
  "issue list": { flags: { ...LIST, milestone: "value" }, short: { ...LIST_SHORT, m: "milestone" } },
  "run list": {
    flags: { json: "value", template: "value", limit: "value", branch: "value", workflow: "value", status: "value", commit: "value", event: "value", user: "value" },
    short: { L: "limit", b: "branch", w: "workflow", s: "status", c: "commit", e: "event", u: "user", t: "template" },
  },
  "run view": {
    target: "run",
    isTargetNeeded: true,
    flags: { json: "value", template: "value", log: "flag", "log-failed": "flag", verbose: "flag", "exit-status": "flag", job: "value", attempt: "value" },
    short: { j: "job", a: "attempt", v: "verbose", t: "template" },
  },
  "run watch": { target: "run", isTargetNeeded: true, flags: { "exit-status": "flag", compact: "flag", interval: "value" }, short: { i: "interval" } },
  "repo view": { target: "repo", flags: { json: "value", template: "value" }, short: { t: "template" } },
  "pr-artifact list": { target: "pr", isTargetNeeded: true, flags: { json: "value" } },
  "pr create": {
    needs: "branch",
    flags: { title: "value", body: "value", "body-file": "file", base: "value", head: "value", draft: "flag", label: "value", assignee: "value" },
    short: { t: "title", b: "body", F: "body-file", B: "base", H: "head", d: "draft", l: "label", a: "assignee" },
  },
  "pr edit": {
    target: "pr",
    needs: "pr",
    flags: { title: "value", body: "value", "body-file": "file", base: "value", "add-label": "value", "remove-label": "value" },
    short: { t: "title", b: "body", F: "body-file", B: "base" },
  },
  "pr comment": { target: "pr", needs: "pr", flags: { body: "value", "body-file": "file" }, short: { b: "body", F: "body-file" } },
  "pr ready": { target: "pr", needs: "pr", flags: { undo: "flag" } },
  "run rerun": { target: "run", isTargetNeeded: true, needs: "run", flags: { failed: "flag", job: "value" }, short: { j: "job" } },
  "stack link": { target: "prs", isTargetNeeded: true, needs: "pr", flags: { base: "value", open: "flag" } },
  "pr-artifact publish": {
    target: "pr",
    isTargetNeeded: true,
    needs: "pr",
    flags: { name: "value", body: "value", "body-file": "file", commit: "value", type: "value", attach: "attach" },
    short: { b: "body", F: "body-file" },
  },
};
const API_FLAGS: Command = {
  flags: { method: "value", field: "value", "raw-field": "value", header: "value", paginate: "flag", slurp: "flag", include: "flag", cache: "value", hostname: "value" },
  short: { X: "method", F: "field", f: "raw-field", H: "header", i: "include" },
};

const BRANCH = /^[\w][\w./@+-]*$/;
const refuse = (why: string): GhPlan => ({ ok: false, why });

export const planGh = ({ argv, repo, branch, allowed }: { argv: string[]; repo: string | null; branch: string | null; allowed: string[] }): GhPlan => {
  const isApi = argv[0] === "api";
  const command = isApi ? "api" : argv.slice(0, 2).join(" ");
  const spec = isApi ? API_FLAGS : COMMANDS[command];
  if (spec == null) return refuse(`gh ${command} is not allowed`);
  const parsed = parseArgs({ argv: argv.slice(isApi ? 1 : 2), spec });
  if ("why" in parsed) return refuse(parsed.why);
  const { words, options } = parsed;
  const named = [...options.filter(({ name }) => name === "repo").map(({ value }) => value), ...words.flatMap((word) => readUrl(word)?.repo ?? [])].map(toSlug);
  if (command === "repo view" && words[0] != null) named.push(toSlug(words[0]));
  if (isApi && words[0] === "graphql") return planGraphql({ options, allowed });
  const chosen = named[0] ?? (isApi ? /^\/?repos\/([^/]+\/[^/?]+)/.exec(words[0] ?? "")?.[1]?.toLowerCase() : undefined);
  const slug = chosen == null || chosen === "{owner}/{repo}" || chosen === ":owner/:repo" ? repo : chosen;
  if (slug == null) return refuse("run it inside a repo, or give --repo");
  if (!allowed.includes(slug) || named.some((name) => name !== slug)) return refuse(`${named.find((name) => name !== slug) ?? slug} is not a repo of this VM`);
  if (options.some(({ name, value }) => name === "hostname" && value !== "github.com")) return refuse("only github.com is allowed");
  const flags = options.filter(({ name }) => name !== "repo" && name !== "hostname");
  return isApi ? planApi({ words, flags, slug }) : planCommand({ command, spec, words, flags, slug, branch });
};

type Option = { name: string; value: string; kind: Kind };

const planCommand = ({ command, spec, words, flags, slug, branch }: { command: string; spec: Command; words: string[]; flags: Option[]; slug: string; branch: string | null }): GhPlan => {
  if (flags.some(({ name, value }) => name === "search" && /\b(repo|org|user|owner):|\bOR\b|[()]/i.test(value))) {
    return refuse("--search may not name a repo, organisation or user, nor use OR or brackets");
  }
  if (spec.target !== "prs" && words.length > (spec.target == null ? 0 : 1)) return refuse(`too many arguments for gh ${command}`);
  const given = words.map((word) => readUrl(word)?.ref ?? word);
  const targets = spec.target === "repo" || spec.target == null ? [] : given.length > 0 || spec.isTargetNeeded ? given : branch == null ? [] : [branch];
  if (spec.target != null && spec.target !== "repo" && targets.length === 0) return refuse(`gh ${command} needs a target`);
  const pattern = spec.target === "pr" || spec.target === "prs" ? BRANCH : /^\d+$/;
  const wrong = targets.find((target) => !pattern.test(target));
  if (wrong != null) return refuse(`${wrong} is not a target for gh ${command}`);
  const args = flags.map(({ name, value, kind }) => (kind === "flag" ? `--${name}` : `--${name}=${value}`));
  const needs: Need[] = spec.needs === "pr" || spec.needs === "run" ? targets.map((ref) => ({ kind: spec.needs!, ref })) : [];
  if (spec.needs === "branch") {
    const head = flags.find(({ name }) => name === "head")?.value ?? branch;
    if (head == null || !BRANCH.test(head)) return refuse("give --head <branch>");
    if (!flags.some(({ name }) => name === "title") || !flags.some(({ name }) => name === "body" || name === "body-file")) return refuse("give --title and --body or --body-file");
    needs.push({ kind: "branch", ref: head });
    if (!flags.some(({ name }) => name === "head")) args.push(`--head=${head}`);
  }
  const files = flags.filter(({ kind }) => kind === "file" || kind === "attach").map(({ value, kind }) => (kind === "attach" ? value.split("#")[0] : value));
  return { ok: true, repo: slug, command, args, targets, needs, files };
};

const planApi = ({ words, flags, slug }: { words: string[]; flags: Option[]; slug: string }): GhPlan => {
  if (words.length !== 1) return refuse("gh api takes one path");
  const path = words[0].replace(/^\//, "").replace(/^repos\/(\{owner\}\/\{repo\}|:owner\/:repo|[^/]+\/[^/?]+)/i, `repos/${slug}`);
  const [route, query = ""] = path.split("?");
  const fields = flags.filter(({ name }) => name === "field" || name === "raw-field");
  if (flags.some(({ name, value }) => name === "header" && !/^accept:/i.test(value))) return refuse("only an Accept header is allowed");
  if (fields.some(({ name, value }) => name === "field" && /=\s*@/.test(value))) return refuse("fields may not read a file");
  if (/(^|\/)\.{1,2}(\/|$)|%|\/\/|[\s\\#]/.test(route) || /[\s#]/.test(query)) return refuse(`${path} is not a plain path`);
  const method = (flags.find(({ name }) => name === "method")?.value ?? (fields.length > 0 ? "POST" : "GET")).toUpperCase();
  const args = flags.filter(({ name }) => name !== "method").map(({ name, value, kind }) => (kind === "flag" ? `--${name}` : `--${name}=${value}`));
  const plan = (needs: Need[]): GhPlan => ({ ok: true, repo: slug, command: "api", args: [path, `--method=${method}`, ...args], targets: [], needs, files: [] });
  if (method === "GET") return route === "user" || route === `repos/${slug}` || route.startsWith(`repos/${slug}/`) ? plan([]) : refuse(`${route} is outside this VM's repos`);
  const own = route.slice(`repos/${slug}/`.length);
  const reply = /^pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(own);
  if (method === "POST" && reply != null) return plan([{ kind: "pr", ref: reply[1] }, { kind: "comment", ref: `${reply[2]}@${reply[1]}` }]);
  const comment = /^(?:issues|pulls)\/(\d+)\/comments$/.exec(own);
  if (method === "POST" && comment != null) return plan([{ kind: "pr", ref: comment[1] }]);
  return refuse(`${method} ${route} is not allowed`);
};

const planGraphql = ({ options, allowed }: { options: Option[]; allowed: string[] }): GhPlan => {
  const values: Record<string, string[]> = {};
  for (const { name, value } of options) {
    if (name === "include" || (name === "hostname" && value === "github.com") || (name === "header" && /^accept:/i.test(value))) continue;
    const [, key, text] = /^(\w+)=(.*)$/s.exec(value) ?? [];
    if ((name !== "field" && name !== "raw-field") || key == null || (name === "field" && text.trim().startsWith("@"))) return refuse(`--${name} is not allowed with graphql`);
    values[key] = [...(values[key] ?? []), text];
  }
  const slug = `${values.owner?.[0]}/${(values.repo ?? values.name)?.[0]}`.toLowerCase();
  const problem = !allowed.includes(slug) ? `${slug} is not a repo of this VM` : values.query?.length !== 1 ? "give one query" : findGraphqlProblem({ query: values.query[0], values, slug });
  if (problem != null) return refuse(`graphql: ${problem}`);
  const args = options.filter(({ name }) => name !== "hostname").map(({ name, value, kind }) => (kind === "flag" ? `--${name}` : `--${name}=${value}`));
  return { ok: true, repo: slug, command: "api", args: ["graphql", ...args], targets: [], needs: [], files: [] };
};

const parseArgs = ({ argv, spec }: { argv: string[]; spec: Command }): { words: string[]; options: Option[] } | { why: string } => {
  const words: string[] = [];
  const options: Option[] = [];
  const kinds: Record<string, Kind> = { ...spec.flags, repo: "value" };
  const short: Record<string, string> = { ...spec.short, R: "repo" };
  for (let i = 0; i < argv.length; i++) {
    const [, dashes, key, inline] = /^(--?)([\w-]+)(?:=(.*))?$/s.exec(argv[i]) ?? [];
    if (dashes == null) {
      if (argv[i].startsWith("-")) return { why: `${argv[i]} is not allowed` };
      words.push(argv[i]);
      continue;
    }
    const name = dashes === "--" ? key : short[key[0]];
    const kind = name == null || !Object.hasOwn(kinds, name) ? null : kinds[name];
    const glued = dashes === "-" && key.length > 1 ? argv[i].slice(2) : undefined;
    if (kind == null || (kind === "flag" && (glued ?? inline) != null)) return { why: `${argv[i]} is not allowed` };
    if (kind === "flag") options.push({ name, value: "", kind });
    else {
      const value = glued ?? inline ?? argv[++i];
      if (value == null) return { why: `${argv[i - 1]} needs a value` };
      options.push({ name, value, kind });
    }
  }
  return { words, options };
};

const readUrl = (word: string) => {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues|actions\/runs)\/(\d+)(?:[/?#].*)?$/.exec(word);
  return match == null ? null : { repo: match[1], ref: match[2] };
};

const toSlug = (name: string) => name.replace(/^(https:\/\/)?github\.com\//, "").replace(/\.git$/, "").toLowerCase();
