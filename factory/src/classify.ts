import { matchesGlob } from "node:path";
import { z } from "zod";
import { runAgent, type Agents, type AgentSpec } from "./agents.ts";

export type Rule = { id: string; why: string; globs: string[] };
export type Flag = { rule: string; file: string; lines: [number, number]; by: string };
export type ReviewMapEntry = { file: string; lines: [number, number]; rules: string[]; why: string };
export type Classification = {
  risk: "HIGH" | "LOW";
  flags: Flag[];
  disagreements: { rule: string; file: string; by: string }[];
  reviewMap: ReviewMapEntry[];
};

// Structural triggers the code checks without a rule file; they cite these ids.
const BUILTIN: Rule[] = [
  { id: "dependencies", why: "dependency or lockfile change", globs: ["**/package.json", "**/*lock*", "**/*.lock", "**/go.sum", "**/Gemfile.lock"] },
  { id: "env-config", why: "environment or deploy config change", globs: ["**/.env*", "**/*.config.*", "**/config/**", "**/Dockerfile", "**/docker-compose*", "**/buildspec.yml", "**/template.yaml", "**/.github/**", "**/capacitor.config.*"] },
  { id: "size", why: "400+ changed lines", globs: [] },
];
const SIZE_LIMIT = 400;

// The diff shape parseDiff reads: every file (deletions too) under a `diff --git a/x b/x` header, paths unquoted.
export const DIFF_ARGS = ["-c", "core.quotePath=false", "diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];

// Code first (globs, deps, config, size), then each classify model independently; union, never downgrade.
export async function classify({ diff, rules, cwd, agents }: { diff: string; rules: Rule[]; cwd: string; agents?: Agents }): Promise<Classification> {
  const files = parseDiff(diff);
  const codeFlags = flagByCode({ files, rules });
  const specs = agents?.classify ?? [{ model: "opus", effort: "medium" }, { model: "codex", effort: "medium" }];
  const known = new Set([...rules, ...BUILTIN].map((r) => r.id));
  const modelFlags = await Promise.all(specs.map((spec) => flagByModel({ spec, diff, rules, cwd })));
  const kept = modelFlags.map((flags) => flags.filter((f) => known.has(f.rule)));
  const flags = dedupe([...codeFlags, ...kept.flat()]);
  return {
    risk: flags.length ? "HIGH" : "LOW",
    flags,
    disagreements: disagreements(kept),
    reviewMap: reviewMap({ flags, rules: [...rules, ...BUILTIN] }),
  };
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
      if (rule.globs.some((glob) => matchesGlob(file.path, glob)))
        flags.push({ rule: rule.id, file: file.path, lines: span(file), by: "code" });
  const total = files.reduce((sum, f) => sum + f.changed, 0);
  if (total >= SIZE_LIMIT) flags.push({ rule: "size", file: "*", lines: [0, 0], by: "code" });
  return flags;
}

function span(file: DiffFile): [number, number] {
  if (!file.hunks.length) return [0, 0];
  return [Math.min(...file.hunks.map((h) => h[0])), Math.max(...file.hunks.map((h) => h[1]))];
}

const modelOutput = z.object({
  flags: z.array(z.object({ rule: z.string(), file: z.string(), from: z.number(), to: z.number(), why: z.string() })),
});

async function flagByModel({ spec, diff, rules, cwd }: { spec: AgentSpec; diff: string; rules: Rule[]; cwd: string }): Promise<Flag[]> {
  const { data } = await runAgent({
    spec,
    label: `classify:${spec.model}`,
    cwd,
    access: "read",
    schema: modelOutput,
    prompt: `Classify the risk of this diff against the review rules. Read surrounding code if you need to.
Flag every place the diff changes what a rule protects, even when the glob does not match (e.g. a tenant filter removed in a file outside src/tenancy).
Calling protected code the diff leaves unchanged is not a flag; changing its inputs, filters, permissions or contract is.
Each flag cites one rule id from the list, the file, and the new-side line range. No rule fits → no flag. Return an empty list when nothing applies.

Rules:
${[...rules, ...BUILTIN.filter((r) => r.id !== "size")].map((r) => `- ${r.id}: ${r.why}`).join("\n")}

<diff>
${clip(diff)}
</diff>`,
  });
  return data.flags.map((f) => ({ rule: f.rule, file: f.file, lines: [f.from, f.to], by: spec.model }));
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
    seen.set(key, prior ? { ...prior, by: `${prior.by}+${flag.by}` } : flag);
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
