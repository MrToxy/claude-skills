import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { proveHarness } from "./harness.ts";

function harness(config: object): string {
  const dir = mkdtempSync(join(tmpdir(), "factory-harness-"));
  writeFileSync(join(dir, "harness.json"), JSON.stringify(config));
  return dir;
}

describe("proveHarness", () => {
  it("is READY when every proof check passes", async () => {
    const proof = await proveHarness({ dir: harness({ proof: ["true"] }), id: "t", code: tmpdir() });
    assert.equal(proof.code, 0);
    assert.match(proof.verdict, /READY/);
    assert.deepEqual(proof.red, []);
  });

  it("reports an environment failure with the command and what it printed", async () => {
    const proof = await proveHarness({ dir: harness({ env: ["echo 'Cannot connect to the Docker daemon' >&2; exit 1"], proof: ["true"] }), id: "t", code: tmpdir() });
    assert.equal(proof.code, 4);
    assert.match(proof.verdict, /environment failure/);
    assert.match(proof.red[0], /^env `echo .*` exited 1: Cannot connect to the Docker daemon$/);
  });

  it("reports a red check: the script's own first run is the baseline", async () => {
    const proof = await proveHarness({ dir: harness({ proof: ["echo 'mock answered 200, expected 402'; exit 1"] }), id: "t", code: tmpdir() });
    assert.equal(proof.code, 1);
    assert.match(proof.red[0], /mock answered 200, expected 402/);
  });

  it("runs the stack on the worktree's code, not the checkout the harness lives in", async () => {
    const worktree = mkdtempSync(join(tmpdir(), "factory-wt-"));
    writeFileSync(join(worktree, "phase-feature.ts"), "");
    const proof = await proveHarness({ dir: harness({ proof: ['test -f "$CODE_DIR/phase-feature.ts"'] }), id: "t", code: worktree });
    assert.equal(proof.code, 0, proof.red.join("\n"));
  });
});
