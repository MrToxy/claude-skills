import { matchesGlob } from "node:path";
import { z } from "zod";
import { loadAgents, runAgent, type Agents, type AgentSpec, type Role } from "./agents.ts";
import type { Classification, Rules } from "./artifacts.ts";

export type { Classification };
export type Rule = Rules[number];
type Flag = Classification["flags"][number];
type ReviewMapEntry = Classification["reviewMap"][number];

// Structural triggers the code checks without a rule file; they cite these ids.
const BUILTIN: Rule[] = [
  { id: "dependencies", why: "dependency or lockfile change", globs: ["**/package.json", "**/*lock*", "**/*.lock", "**/go.sum", "**/Gemfile.lock"] },
  { id: "env-config", why: "environment or deploy config change", globs: ["**/.env*", "**/*.config.*", "**/config/**", "**/Dockerfile", "**/docker-compose*", "**/buildspec.yml", "**/template.yaml", "**/.github/**", "**/capacitor.config.*", "**/netlify.toml", "**/vercel.json", "**/env.d.ts"] },
  { id: "size", why: "400+ changed lines", globs: [] },
];
const SIZE_LIMIT = 400;

// Code first (globs, deps, config, size), then each classify model independently; union, never downgrade.
// diff: shell.ts diff, every file (deletions too) under a `diff --git a/<name>/x b/<name>/x` header, paths unquoted.
export async function classify({ diff, rules, cwd, agents }: { diff: string; rules: Rule[]; cwd: string; agents?: Agents }): Promise<Classification> {
  const files = parseDiff(diff);
  const codeFlags = flagByCode({ files, rules });
  const role = (agents ?? loadAgents({ overrides: [] })).classify;
  const known = new Set([...rules, ...BUILTIN].map((r) => r.id));
  const modelFlags = await Promise.all(role.models.map((spec) => flagByModel({ role, spec, diff, rules, cwd })));
  const kept = modelFlags.map((flags) => flags.filter((f) => known.has(f.rule) && inRepo(f)));
  const flags = dedupe([...codeFlags, ...kept.flat()]);
  return {
    risk: flags.length ? "HIGH" : "LOW",
    flags,
    disagreements: disagreements(kept),
    reviewMap: reviewMap({ flags, rules: [...rules, ...BUILTIN] }),
  };
}

// A workspace rule's id is `<name>:<id>`: a flag citing it must be on a file of that repo.
export function inRepo({ rule, file }: Flag): boolean {
  const at = rule.indexOf(":");
  return at < 0 || file.startsWith(`${rule.slice(0, at)}/`);
}

type DiffFile = { path: string; hunks: [number, number][]; changed: number };

function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (header) files.push((current = { path: header[1], hunks: [], changed: 0 }));
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) current.hunks.push([Number(hunk[1]), Number(hunk[1]) + Math.max(Number(hunk[2] ?? 1) - 1, 0)]);
    if (current && /^[+-](?![+-]{2} )/.test(line)) current.changed++;
  }
  return files;
}

function flagByCode({ files, rules }: { files: DiffFile[]; rules: Rule[] }): Flag[] {
  const flags: Flag[] = [];
  for (const file of files)
    for (const rule of [...rules, ...BUILTIN])
      if (covers({ globs: rule.globs, file: file.path }))
        flags.push({ rule: rule.id, file: file.path, lines: span(file), by: "code" });
  const total = files.reduce((sum, f) => sum + f.changed, 0);
  if (total >= SIZE_LIMIT) flags.push({ rule: "size", file: "*", lines: [0, 0], by: "code" });
  return flags;
}

// Every run repo's rules over the workspace: each glob (from its repo's root) prefixed with the repo's name, each id
// too, so two repos' `auth` rules stay apart.
export function workspaceRules({ rules }: { rules: Record<string, Rule[]> }): Rule[] {
  return Object.entries(rules).flatMap(([name, list]) => list.map((r) => ({
    ...r,
    id: `${name}:${r.id}`,
    globs: r.globs.map((g) => (g.startsWith("!") ? `!${name}/${g.slice(1).replace(/^\//, "")}` : `${name}/${g.replace(/^\//, "")}`)),
  })));
}

// A file a rule's globs cover: a glob matches it and no `!glob` takes it back out.
export function covers({ globs, file }: { globs: string[]; file: string }): boolean {
  const excluded = globs.filter((g) => g.startsWith("!")).map((g) => g.slice(1));
  return globs.some((g) => !g.startsWith("!") && matchesGlob(file, g)) && !excluded.some((g) => matchesGlob(file, g));
}

function span(file: DiffFile): [number, number] {
  if (!file.hunks.length) return [0, 0];
  return [Math.min(...file.hunks.map((h) => h[0])), Math.max(...file.hunks.map((h) => h[1]))];
}

const modelOutput = z.object({
  flags: z.array(z.object({ rule: z.string(), file: z.string(), from: z.number(), to: z.number(), why: z.string() })),
});

async function flagByModel({ role, spec, diff, rules, cwd }: { role: Role; spec: AgentSpec; diff: string; rules: Rule[]; cwd: string }): Promise<Flag[]> {
  const { data } = await runAgent({
    role,
    spec,
    label: `classify:${spec.model}`,
    cwd,
    schema: modelOutput,
    vars: {
      rules: [...rules, ...BUILTIN.filter((r) => r.id !== "size")].map((r) => `- ${r.id}${r.id.includes(":") ? ` (only files under ${r.id.slice(0, r.id.indexOf(":"))}/)` : ""}: ${r.why}`).join("\n"),
      diff: clip(diff),
    },
  });
  return data.flags.map((f) => ({ rule: f.rule, file: f.file, lines: [f.from, f.to], by: spec.model, why: f.why }));
}

function clip(diff: string): string {
  const limit = 400_000;
  return diff.length > limit ? `${diff.slice(0, limit)}\n… (diff truncated at ${limit} chars; read the rest from the repo)` : diff;
}

function dedupe(flags: Flag[]): Flag[] {
  const seen = new Map<string, Flag>();
  for (const flag of flags) {
    const key = `${flag.rule}|${flag.file}|${flag.lines.join("-")}`;
    const prior = seen.get(key);
    seen.set(key, prior ? { ...prior, by: `${prior.by}+${flag.by}`, why: [prior.why, flag.why].filter(Boolean).join(" / ") || undefined } : flag);
  }
  return [...seen.values()];
}

// A rule+file one model flagged and another did not. Logged, never used to drop a flag.
function disagreements(perModel: Flag[][]): Classification["disagreements"] {
  if (perModel.length < 2) return [];
  const keys = perModel.map((flags) => new Set(flags.map((f) => `${f.rule}|${f.file}`)));
  return perModel.flatMap((flags, i) =>
    flags.filter((f) => keys.some((k, j) => j !== i && !k.has(`${f.rule}|${f.file}`))).map((f) => ({ rule: f.rule, file: f.file, by: f.by })),
  );
}

// One entry per flagged file: the line span to read and why.
function reviewMap({ flags, rules }: { flags: Flag[]; rules: Rule[] }): ReviewMapEntry[] {
  const byFile = new Map<string, Flag[]>();
  for (const flag of flags) byFile.set(flag.file, [...(byFile.get(flag.file) ?? []), flag]);
  return [...byFile.entries()].map(([file, fileFlags]) => {
    const ids = [...new Set(fileFlags.map((f) => f.rule))];
    return {
      file,
      lines: [Math.min(...fileFlags.map((f) => f.lines[0])), Math.max(...fileFlags.map((f) => f.lines[1]))],
      rules: ids,
      why: ids.map((id) => rules.find((r) => r.id === id)?.why ?? id).join("; "),
    };
  });
}
