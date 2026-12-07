import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { vmArgs } from "./vm.ts";

describe("vmArgs", () => {
  const args = vmArgs({
    repos: [
      { name: "websites/server", host: "/Users/me/websites/server", common: "/Users/me/websites/server/.git" },
      { name: "web", host: "/Users/me/web-wt", common: "/Users/me/web/.git" },
    ],
    outbox: "/Users/me/.factory/vms/pay",
    home: "/tmp/home",
    plan: "/Users/me/plans",
    factory: "/Users/me/factory/factory",
    factoryHome: "/Users/me/.factory",
  });
  const mounts = args.filter((_, i) => args[i - 1] === "--mount-dir");

  it("mounts every run repo read-only into one VM", () => {
    assert.ok(mounts.includes("/Users/me/websites/server:/host/repos/websites/server:ro,uid=1000,gid=1000"));
    assert.ok(mounts.includes("/Users/me/web-wt:/host/repos/web:ro,uid=1000,gid=1000"));
    assert.ok(mounts.includes("/Users/me/web/.git:/Users/me/web/.git:ro,uid=1000,gid=1000"), "a linked worktree's git dir at its own path");
    assert.ok(!mounts.some((m) => m.startsWith("/Users/me/websites/server/.git:")), "a main checkout's git dir comes with it");
    for (const m of mounts.filter((m) => m.startsWith("/Users/me/") && !m.includes("/.factory"))) assert.match(m, /:ro,/);
  });

  it("mounts the plan folder read-only", () => {
    assert.ok(mounts.includes("/Users/me/plans:/Users/me/plans:ro,uid=1000,gid=1000"));
  });
});
