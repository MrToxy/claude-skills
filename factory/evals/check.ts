// Validates the golden set itself, no agent involved: every case's hidden tests must fail at
// `ref` and pass at `shipped`, and every review rule must match a file in the repo.
// Usage: tsx evals/check.ts [case]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { covers } from "../src/classify.ts";
import { CACHE_DIR, type Case, checkout, git, loadCases, printTable, readRules, runHiddenTests } from "./lib.ts";

const LOG_DIR = join(CACHE_DIR, "logs");

const main = () => {
  mkdirSync(LOG_DIR, { recursive: true });
  const rows = loadCases(process.argv[2]).map(checkCase);

  printTable([["case", "@ref", "@shipped", "dead rules", "verdict"], ...rows.map((row) => row.cells)]);
  console.log(`\nlogs: ${LOG_DIR}`);
  process.exit(rows.every((row) => row.ok) ? 0 : 1);
};

const checkCase = (c: Case) => {
  console.error(`checking ${c.id}…`);
  const atRef = runAt({ c, sha: c.ref, label: "ref" });
  const atShipped = runAt({ c, sha: c.shipped, label: "shipped" });
  const dead = deadRules(c);
  const ok = atRef.step === "test" && atRef.code !== 0 && atShipped.step === "test" && atShipped.code === 0;

  return {
    ok,
    cells: [c.id, outcome(atRef), outcome(atShipped), dead.join(",") || "-", ok ? "ok" : "BROKEN"],
  };
};

const runAt = ({ c, sha, label }: { c: Case; sha: string; label: string }) => {
  const dir = checkout({ c, sha });
  return runHiddenTests({ c, dir, log: join(LOG_DIR, `${c.id}-${label}`) });
};

const outcome = ({ step, code }: { step: "setup" | "test"; code: number }): string =>
  step === "setup" ? `SETUP FAIL (${code})` : code === 0 ? "PASS" : "FAIL";

// Rules whose globs match nothing at `shipped` can never be flagged.
const deadRules = (c: Case): string[] => {
  const dir = join(CACHE_DIR, "worktrees", c.id);
  const files = git({ args: ["ls-tree", "-r", "--name-only", c.shipped], cwd: dir }).split("\n");

  return readRules(c)
    .filter((rule) => !files.some((file) => covers({ globs: rule.globs, file })))
    .map((rule) => rule.id);
};

main();
