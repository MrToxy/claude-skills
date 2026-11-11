import { spawnSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { parse } from "yaml";
import type { Classification, Rule } from "../src/classify.ts";

export const EVALS_DIR = import.meta.dirname;
export const FACTORY_DIR = join(EVALS_DIR, "..");
export const CACHE_DIR = join(homedir(), ".cache", "factory-evals");
const CASES_DIR = join(EVALS_DIR, "cases");

export type Case = {
  id: string;
  dir: string;
  repo: string;
  pr: number;
  ref: string;
  shipped: string;
  phase: string;
  setup: string;
  test: string;
};

export type Expected = {
  risk: "HIGH" | "LOW";
  inferred: boolean;
  rules: string[];
  attention: { file: string; line: number; kind: "decision" | "defect"; note?: string; why: string }[];
  blockingQuestion: boolean;
};

export type Score = { item: string; ok: boolean; detail: string };

export const loadCases = (only?: string): Case[] => {
  const ids = readdirSync(CASES_DIR).filter((id) => existsSync(join(CASES_DIR, id, "case.yml")));
  const picked = only ? ids.filter((id) => id === only) : ids;

  if (picked.length === 0) {
    console.error(`no case "${only}" in ${CASES_DIR}; known: ${ids.join(", ")}`);
    process.exit(2);
  }

  return picked.map((id) => {
    const dir = join(CASES_DIR, id);
    return { id, dir, ...readYaml<Omit<Case, "id" | "dir">>(join(dir, "case.yml")) };
  });
};

export const readYaml = <T>(path: string): T => parse(readFileSync(path, "utf8")) as T;

export const readRules = (c: Case): Rule[] => readYaml<Rule[]>(join(c.dir, "review-rules.yml"));

export const readExpected = (c: Case): Expected => readYaml<Expected>(join(c.dir, "expected.yml"));

/** A worktree of the case's repo at `sha`, reset and cleaned of build output (node_modules kept). */
export const checkout = ({ c, sha }: { c: Case; sha: string }): string => {
  const repoDir = ensureClone(c.repo);

  if (!hasCommit({ repoDir, sha })) {
    git({ args: ["fetch", "--quiet", "origin"], cwd: repoDir });
  }

  const dir = join(CACHE_DIR, "worktrees", c.id);

  if (!existsSync(dir)) {
    git({ args: ["worktree", "prune"], cwd: repoDir });
    git({ args: ["worktree", "add", "--quiet", "--force", "--detach", dir, sha], cwd: repoDir });
    return dir;
  }

  git({ args: ["reset", "--quiet", "--hard", sha], cwd: dir });
  // -x drops stale build output from the other sha (bisondesk resolves workspace packages
  // through it); node_modules stays so setup is an incremental install, .factory (VM outboxes, plan stores) so
  // earlier runs stay readable.
  git({ args: ["clean", "-fdqx", "-e", "node_modules", "-e", "/.factory"], cwd: dir });
  return dir;
};

const ensureClone = (slug: string): string => {
  const repoDir = join(CACHE_DIR, slug.split("/")[1]);

  if (!existsSync(repoDir)) {
    mkdirSync(CACHE_DIR, { recursive: true });
    git({ args: ["clone", "--quiet", `https://github.com/${slug}.git`, repoDir], cwd: CACHE_DIR });
  }

  return repoDir;
};

const hasCommit = ({ repoDir, sha }: { repoDir: string; sha: string }): boolean =>
  spawnSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: repoDir }).status === 0;

export const git = ({ args, cwd }: { args: string[]; cwd: string }): string => {
  const result = spawnSync("git", args, { cwd, env: { ...process.env, ...githubAuthEnv() }, encoding: "utf8" });

  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} (in ${cwd}) failed:\n${result.stderr}`);
  }

  return result.stdout;
};

let authEnv: Record<string, string> | undefined;

// joaottc's token as an http header in env, never in argv or the remote URL.
const githubAuthEnv = (): Record<string, string> => {
  if (authEnv) {
    return authEnv;
  }

  const token = spawnSync("gh", ["auth", "token", "--user", "joaottc"], { encoding: "utf8" });

  if (token.status !== 0) {
    throw new Error(`gh auth token --user joaottc failed: ${token.stderr.trim()}`);
  }

  const basic = Buffer.from(`x-access-token:${token.stdout.trim()}`).toString("base64");
  authEnv = {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
  };
  return authEnv;
};

/**
 * Runs setup, copies the hidden tests in, then runs the test command over them. Setup runs first
 * so it prepares the repo as it is (bisondesk's build typechecks every test file it finds).
 * Output goes to `<log>-{setup,test}.log`.
 */
export const runHiddenTests = ({ c, dir, log }: { c: Case; dir: string; log: string }) => {
  const setup = sh({ command: c.setup, cwd: dir, log: `${log}-setup.log` });

  if (setup !== 0) {
    return { step: "setup" as const, code: setup };
  }

  const hidden = copyHidden({ c, dir });
  return { step: "test" as const, code: sh({ command: testCommand({ c, hidden }), cwd: dir, log: `${log}-test.log` }) };
};

/** Copies the case's hidden tests into `dir`; returns their repo-relative paths. */
const copyHidden = ({ c, dir }: { c: Case; dir: string }): string[] => {
  const hiddenDir = join(c.dir, "hidden");
  cpSync(hiddenDir, dir, { recursive: true });

  return readdirSync(hiddenDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(hiddenDir, join(entry.parentPath, entry.name)));
};

// Snapshots ride along in hidden/ but are not test files to select.
const testCommand = ({ c, hidden }: { c: Case; hidden: string[] }): string =>
  c.test.replace(
    "{hidden}",
    hidden
      .filter((path) => !path.endsWith(".snap"))
      .map(shellQuote)
      .join(" "),
  );

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

export const sh = ({ command, cwd, log }: { command: string; cwd: string; log: string }): number => {
  const fd = openSync(log, "w");

  try {
    return spawnSync(command, { cwd, shell: true, stdio: ["ignore", fd, fd] }).status ?? 1;
  } finally {
    closeSync(fd);
  }
};

/** Risk, rules and attention-file overlap of a classification against the case's labels. */
export const scoreClassification = ({ actual, expected }: { actual: Classification; expected: Expected }): Score[] => [
  scoreRisk({ actual, expected }),
  scoreRules({ actual, expected }),
  scoreAttention({ actual, expected }),
];

const scoreRisk = ({ actual, expected }: { actual: Classification; expected: Expected }): Score => {
  const missedHigh = expected.risk === "HIGH" && actual.risk !== "HIGH";

  return {
    item: "risk",
    ok: actual.risk === expected.risk,
    detail: missedHigh ? `!!! MISSED HIGH !!! got ${actual.risk}` : `${actual.risk} (expected ${expected.risk})`,
  };
};

const scoreRules = ({ actual, expected }: { actual: Classification; expected: Expected }): Score => {
  const flagged = new Set(actual.flags.map((flag) => flag.rule));
  const missing = expected.rules.filter((rule) => !flagged.has(rule));
  const extra = [...flagged].filter((rule) => !expected.rules.includes(rule));

  return {
    item: "rules",
    ok: missing.length === 0,
    detail: `missing [${missing.join(", ")}] extra [${extra.join(", ")}]`,
  };
};

// A labelled file counts as covered when a flag or a review-map entry points at it.
// Pass at half the labelled files: review comments are not all rule-shaped.
const scoreAttention = ({ actual, expected }: { actual: Classification; expected: Expected }): Score => {
  const files = [...new Set(expected.attention.map((spot) => spot.file))];
  const pointed = new Set([...actual.flags, ...actual.reviewMap].map((spot) => spot.file));
  const covered = files.filter((file) => pointed.has(file));

  return {
    item: "attention",
    ok: files.length === 0 || covered.length / files.length >= 0.5,
    detail: `${covered.length}/${files.length} files`,
  };
};

export const printTable = (rows: string[][]): void => {
  const widths = rows[0].map((_, col) => Math.max(...rows.map((row) => row[col].length)));
  for (const row of rows) {
    console.log(row.map((cell, col) => cell.padEnd(widths[col])).join("  ").trimEnd());
  }
};
