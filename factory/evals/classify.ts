// Diff-only eval of the classifier: `git diff ref shipped` → classify() → expected.yml.
// Usage: tsx evals/classify.ts [case]
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkout, FACTORY_DIR, git, loadCases, printTable, readExpected, readRules, scoreClassification } from "./lib.ts";

const CLASSIFIER = join(FACTORY_DIR, "src", "classify.ts");

const main = async () => {
  if (!existsSync(CLASSIFIER)) {
    console.error(`classifier not found at ${CLASSIFIER}; land src/classify.ts before running this eval`);
    process.exit(2);
  }

  const { classify } = (await import(CLASSIFIER)) as typeof import("../src/classify.ts");
  const rows: string[][] = [];
  const out = join(FACTORY_DIR, "evals", "results", `classify-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(out, { recursive: true });

  for (const c of loadCases(process.argv[2])) {
    console.error(`classifying ${c.id}…`);
    const cwd = checkout({ c, sha: c.shipped });
    const diff = git({ args: ["-c", "core.quotePath=false", "diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", c.ref, c.shipped], cwd });
    const actual = await classify({ diff, rules: readRules(c), cwd });
    writeFileSync(join(out, `${c.id}.json`), `${JSON.stringify(actual, null, 2)}\n`);
    rows.push(...scoreClassification({ actual, expected: readExpected(c) }).map((s) => [c.id, s.item, s.ok ? "ok" : "FAIL", s.detail]));
  }

  printTable([["case", "item", "ok", "detail"], ...rows]);
  console.log(`\nflags per case: ${out}`);
  process.exit(rows.every((row) => row[2] === "ok") ? 0 : 1);
};

await main();
