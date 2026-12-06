import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { proveHarness, unrecorded } from "./harness.ts";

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

describe("unrecorded", () => {
  const built = { need: "payments mock declines 4000000000000002", status: "built" as const, feature: "mocks/payments.mjs" };
  const covered = { need: "service on the slot's ports", status: "covered" as const, feature: "start.sh" };

  it("passes a built need whose recipe this stage wrote", () => {
    const recipes = [{ need: built.need, recipe: "recipes/vendor-mock.md", why: "failure modes by test card" }];
    assert.deepEqual(unrecorded({ needs: [built, covered], recipes, changed: ["recipes/vendor-mock.md"] }), []);
  });

  it("passes a built need with no recipe and a reason", () => {
    const recipes = [{ need: built.need, recipe: null, why: "a seed only this repo's tenants use" }];
    assert.deepEqual(unrecorded({ needs: [built], recipes, changed: [] }), []);
  });

  it("flags a built need with no entry, while covered needs need none", () => {
    assert.match(unrecorded({ needs: [built, covered], recipes: [], changed: [] }).join(), /declines 4000000000000002: no recipe entry/);
    assert.equal(unrecorded({ needs: [built, covered], recipes: [], changed: [] }).length, 1);
  });

  it("flags a named recipe the stage never wrote", () => {
    const recipes = [{ need: built.need, recipe: "recipes/vendor-mock.md", why: "" }];
    assert.match(unrecorded({ needs: [built], recipes, changed: [] })[0], /was not written by this stage/);
  });

  it("flags no recipe with no reason", () => {
    const recipes = [{ need: built.need, recipe: null, why: " " }];
    assert.match(unrecorded({ needs: [built], recipes, changed: [] })[0], /no recipe and no reason/);
  });
});
