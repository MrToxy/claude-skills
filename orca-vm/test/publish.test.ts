import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

process.env.ORCA_VM_HOME = mkdtempSync(join(tmpdir(), "orca-vm-publish-"));
const { allowPublish, claimVersion, settleUpload } = await import("../src/publish.ts");
const MINUTE = 60_000;

describe("approving a publish", () => {
  it("refuses without an approval", () => assert.match(claimVersion({ name: "none", version: "1.0.1" })!, /allow-publish none/));
  it("covers every package of one version, and no second version", () => {
    allowPublish({ name: "one", now: 0 });
    for (let i = 0; i < 3; i++) {
      assert.equal(claimVersion({ name: "one", version: "1.0.1", now: MINUTE }), undefined);
      settleUpload({ name: "one", isUploaded: true });
    }
    assert.match(claimVersion({ name: "one", version: "1.0.2", now: MINUTE })!, /1\.0\.1 took it/);
  });
  it("ends after 30 minutes", () => {
    allowPublish({ name: "late", now: 0 });
    assert.equal(claimVersion({ name: "late", version: "1.0.1", now: 29 * MINUTE }), undefined);
    assert.match(claimVersion({ name: "late", version: "1.0.1", now: 30 * MINUTE })!, /approval/);
  });
  it("is still open for the next version when another publish took the first", () => {
    allowPublish({ name: "race", now: 0 });
    claimVersion({ name: "race", version: "1.0.1", now: 1 });
    settleUpload({ name: "race", isUploaded: false });
    assert.equal(claimVersion({ name: "race", version: "1.0.2", now: 2 }), undefined);
  });
  it("keeps its version when a later upload fails", () => {
    allowPublish({ name: "part", now: 0 });
    claimVersion({ name: "part", version: "1.0.1", now: 1 });
    settleUpload({ name: "part", isUploaded: true });
    settleUpload({ name: "part", isUploaded: false });
    assert.match(claimVersion({ name: "part", version: "1.0.2", now: 2 })!, /took it/);
  });
});
