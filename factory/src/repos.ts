import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { runAgent, type Agents } from "./agents.ts";
import { git, sh } from "./shell.ts";

// One repo of a run. name: its path from the catalog entries' common ancestor (websites/server), also its folder in
// the workspace; host: its checkout on the Mac (realpath); base: the branch the run starts from; branch: factory/<slug>.
export type Repo = { name: string; host: string; base: string; branch: string };
// A repo the run may use: an entry of the projects folder.
export type Entry = { name: string; host: string; origin: string };

// The projects folder is the catalog: each entry a clone, or a link to a checkout, of one GitHub repo.
export function projectsDir(): string {
  return process.env.FACTORY_PROJECTS ?? join(homedir(), "factory", "projects");
}

// Every entry of the projects folder, checked: a git repo, a GitHub origin, one entry per origin. Any bad entry
// stops with every problem named, so the folder is fixed once.
export function catalog({ dir = projectsDir() }: { dir?: string } = {}): Entry[] {
  if (!existsSync(dir)) return [];
  const problems: string[] = [];
  const seen = new Map<string, string>();
  const found: { host: string; origin: string }[] = [];
  for (const entry of readdirSync(dir).filter((f) => !f.startsWith(".")).sort()) {
    const path = join(dir, entry);
    const host = existsSync(path) ? realpathSync(path) : path;
    if (!existsSync(host) || sh({ cmd: "git rev-parse --show-toplevel", cwd: host }).out.trim() !== host) {
      problems.push(`${path} is not a git repo`);
      continue;
    }
    const got = sh({ cmd: "git remote get-url origin", cwd: host });
    const url = got.code === 0 ? got.out.trim() : "";
    const origin = githubSlug(url);
    if (!origin) {
      problems.push(`${path} has no GitHub origin (${url || "no origin"})`);
      continue;
    }
    const twin = seen.get(origin);
    if (twin) problems.push(`${path} and ${twin} are both ${origin}: keep one`);
    seen.set(origin, path);
    found.push({ host, origin });
  }
  if (problems.length) throw new Error(`projects folder ${dir}:\n${problems.map((p) => `- ${p}`).join("\n")}`);
  const root = commonAncestor(found.map((f) => f.host));
  return found.map((f) => ({ ...f, name: found.length === 1 ? basename(f.host) : relative(root, f.host) || basename(f.host) }));
}

// owner/repo, lowercase, for any GitHub URL form (SSH, HTTPS, ssh://); null when not GitHub.
export function githubSlug(url: string): string | null {
  return /^(?:[a-z+]+:\/\/(?:[^@/]+@)?|[^@/]+@)github\.com[:/]([^/]+\/[^/]+?)(\.git)?\/?$/i.exec(url.trim())?.[1].toLowerCase() ?? null;
}

function commonAncestor(paths: string[]): string {
  if (!paths.length) return "/";
  const parts = paths.map((p) => dirname(p).split(sep));
  const shared: string[] = [];
  for (let i = 0; parts.every((p) => i < p.length && p[i] === parts[0][i]); i++) shared.push(parts[0][i]);
  return shared.join(sep) || sep;
}

// Each repo's base: `--base name=branch` for it, else a plain `--base x` it has, else the branch the plan's previous
// phase left in it, else main.
export function resolveBases({ repos, base, previous }: { repos: Omit<Entry, "origin">[]; base: string[]; previous: Record<string, string> }): Record<string, string> {
  const named = new Map(base.filter((b) => b.includes("=")).map((b) => [b.slice(0, b.indexOf("=")), b.slice(b.indexOf("=") + 1)]));
  for (const name of named.keys())
    if (!repos.some((r) => r.name === name)) throw new Error(`--base ${name}=…: ${name} is not a repo of this run (${repos.map((r) => r.name).join(", ")})`);
  const plain = base.filter((b) => !b.includes("="));
  return Object.fromEntries(repos.map((r) => [r.name, named.get(r.name) ?? plain.find((b) => hasBranch({ cwd: r.host, branch: b })) ?? previous[r.name] ?? "main"]));
}

function hasBranch({ cwd, branch }: { cwd: string; branch: string }): boolean {
  return [branch, `origin/${branch}`].some((ref) => sh({ cmd: `git rev-parse -q --verify ${JSON.stringify(`${ref}^{commit}`)}`, cwd }).code === 0);
}

const picked = z.object({ repos: z.array(z.object({ repo: z.string(), why: z.string() })) });
export type Pick = { repo: string; why: string };

// The repos a phase needs: the repos agent proposes from the plan and the catalog (text only, no tools), and every
// pick must be a catalog entry.
export async function pick({ input, phase, catalog, agents }: { input: string; phase: string; catalog: Entry[]; agents: Agents }): Promise<Pick[]> {
  const { data } = await runAgent({
    role: agents.repos,
    label: "repos",
    cwd: projectsDir(),
    schema: picked,
    vars: { plan: existsSync(input) ? readFileSync(input, "utf8") : input, phase: phase || "the whole input", catalog: catalogText({ catalog }) },
  });
  checkPicks({ picks: data.repos.map((p) => p.repo), catalog });
  return data.repos;
}

// Names outside the catalog stop the run; nothing is dropped silently.
export function checkPicks({ picks, catalog }: { picks: string[]; catalog: Entry[] }): void {
  const unknown = picks.filter((p) => !catalog.some((e) => e.name === p));
  if (unknown.length) throw new Error(`${unknown.join(", ")}: not in the projects folder ${projectsDir()} (${catalog.map((e) => e.name).join(", ") || "empty"}). Add with \`just project add <url|path>\`.`);
  if (!picks.length) throw new Error("no repos picked");
}

// Name, origin and the first lines of its README or CLAUDE.md: all the pick agent sees of each entry.
function catalogText({ catalog }: { catalog: Entry[] }): string {
  return catalog.map((e) => {
    const about = ["CLAUDE.md", "README.md"].map((f) => join(e.host, f)).find(existsSync);
    const lines = about ? readFileSync(about, "utf8").split("\n").slice(0, 15).join("\n") : "";
    return `## ${e.name} (github.com/${e.origin})\n${lines}`;
  }).join("\n\n");
}

// The picks with their bases, for my yes; anything but y is the list I want instead, checked like a pick.
export async function confirmPicks({ picks, bases, catalog }: { picks: Pick[]; bases: Record<string, string>; catalog: Entry[] }): Promise<string[]> {
  console.log(`\n── Repos for this phase ──\n${picks.map((p) => `${p.repo} ← ${bases[p.repo]}: ${p.why}`).join("\n")}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const reply = (await rl.question("Apply? [y/N] or the repo names to use instead: ")).trim();
  rl.close();
  if (/^y(es)?$/i.test(reply)) return picks.map((p) => p.repo);
  const names = reply.split(/[\s,]+/).filter(Boolean);
  if (!names.length) throw new Error("repos not approved");
  checkPicks({ picks: names, catalog });
  return names;
}

// The message that stops a phase naming a repo the run does not have, or null. A name matches a run repo by its
// full name or its last segment (server for websites/server).
export function outsideRepos({ phase, repos }: { phase: { repos?: string[] }; repos: string[] }): string | null {
  const known = (name: string) => repos.some((r) => [r, basename(r)].some((n) => n.toLowerCase() === name.toLowerCase()));
  const outside = (phase.repos ?? []).filter((name) => !known(name));
  if (!outside.length) return null;
  return `The phase changes ${outside.join(", ")}, not in this run (${repos.join(", ")}). Start it again with ${outside.map((n) => `--repo ${n}`).join(" ")} added.`;
}

// Run repos that depend on an SDK the diff changes (bisondesk/packages/<x>-sdk/): their PRs need it published and
// re-pinned before they can merge. A consumer lists the SDK's package name in a package.json of its own.
export function sdkConsumers({ workspace, repos, diff }: { workspace: string; repos: string[]; diff: string }): string[] {
  const producer = repos.find((r) => basename(r) === "bisondesk");
  if (!producer) return [];
  const sdks = [...new Set([...diff.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].flatMap((m) => {
    const sdk = new RegExp(`^${producer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/packages/([^/]+-sdk)/`).exec(m[1]);
    return sdk ? [sdk[1]] : [];
  }))].flatMap((sdk) => {
    const manifest = join(workspace, producer, "packages", sdk, "package.json");
    return existsSync(manifest) ? [(JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name ?? ""] : [];
  }).filter(Boolean);
  if (!sdks.length) return [];
  return repos.filter((r) => r !== producer && manifests({ cwd: join(workspace, r) }).some((file) => {
    const pkg = JSON.parse(readFileSync(join(workspace, r, file), "utf8")) as Record<string, Record<string, string> | undefined>;
    return sdks.some((sdk) => ["dependencies", "devDependencies", "peerDependencies"].some((k) => pkg[k]?.[sdk] != null));
  }));
}

function manifests({ cwd }: { cwd: string }): string[] {
  return git({ args: ["ls-files", "--cached", "--others", "--exclude-standard", "--", "package.json", "**/package.json"], cwd })
    .split("\n").filter((f) => f && !/(^|\/)node_modules\//.test(f) && existsSync(join(cwd, f)));
}

// <root>/<slug>/: no git repo itself, one worktree per repo at <name>, each on factory/<slug> from its base.
export function createWorkspace({ root, slug, repos }: { root: string; slug: string; repos: Omit<Repo, "branch">[] }): { workspace: string; repos: Repo[] } {
  const workspace = join(root, slug);
  const branch = `factory/${slug}`;
  mkdirSync(workspace, { recursive: true });
  for (const r of repos) {
    mkdirSync(dirname(join(workspace, r.name)), { recursive: true });
    git({ args: ["worktree", "add", "-q", "-b", branch, join(workspace, r.name), r.base], cwd: r.host });
  }
  return { workspace, repos: repos.map((r) => ({ ...r, branch })) };
}

// Claude finds skills under its cwd's .claude/skills, and the shared stages run in the workspace: link each repo's
// skills there. Two repos with a skill of the same name stop the run.
export function linkSkills({ workspace, repos }: { workspace: string; repos: string[] }): void {
  const target = join(workspace, ".claude", "skills");
  const owner = new Map<string, string>();
  for (const name of repos) {
    const dir = join(workspace, name, ".claude", "skills");
    if (!existsSync(dir)) continue;
    for (const skill of readdirSync(dir)) {
      const first = owner.get(skill);
      if (first) throw new Error(`Skill ${skill} is in both ${first} and ${name}. Rename one, or leave one of the repos out of the run.`);
      owner.set(skill, name);
      mkdirSync(target, { recursive: true });
      symlinkSync(join(dir, skill), join(target, skill));
    }
  }
}

// `just project add <url|path>`: clone a GitHub URL into the projects folder, or link a checkout that exists.
// An entry the catalog would reject is removed again. `just project ls`: the catalog.
function main(): void {
  const [command, target] = process.argv.slice(2);
  const dir = projectsDir();
  if (command === "ls") {
    for (const e of catalog({ dir })) console.log(`${e.name}\t${e.origin}\t${e.host}`);
    return;
  }
  if (command !== "add" || !target) throw new Error("usage: project add <github url | path> | project ls");
  mkdirSync(dir, { recursive: true });
  const local = existsSync(target);
  const entry = join(dir, basename(local ? realpathSync(target) : target).replace(/\.git$/, ""));
  if (existsSync(entry)) throw new Error(`${entry} exists already`);
  if (local) symlinkSync(realpathSync(resolve(target)), entry);
  else git({ args: ["clone", "-q", target, entry], cwd: dir });
  try {
    catalog({ dir });
  } catch (error) {
    rmSync(entry, { recursive: !local, force: true });
    throw error;
  }
  console.log(`added ${entry}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
