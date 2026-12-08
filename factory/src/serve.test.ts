import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

// A run over two repos registered in a throwaway FACTORY_HOME, served by a real serve.ts on a free port.
describe("serve", () => {
  it("lists a multi-repo run with every repo name and the first repo's branch", async () => {
    const home = mkdtempSync(join(tmpdir(), "factory-serve-"));
    const ws = join(home, "ws");
    mkdirSync(join(ws, ".factory"), { recursive: true });
    const repos = [{ name: "api", host: "/h/api", base: "main", branch: "factory/x" }, { name: "web", host: "/h/web", base: "main", branch: "factory/x" }];
    writeFileSync(join(ws, ".factory", "run.json"), JSON.stringify({ slug: "x", workspace: ws, repos }));
    writeFileSync(join(home, "runs.jsonl"), `${JSON.stringify({ workspace: ws })}\n`);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const server = spawn("node", ["--import", "tsx", join(import.meta.dirname, "serve.ts")], { env: { ...process.env, FACTORY_HOME: home, FACTORY_UI_PORT: String(port) }, stdio: "ignore" });
    try {
      const body = await untilUp({ url: `http://127.0.0.1:${port}/api/runs` });
      const run = body.runs.find((r: { slug: string }) => r.slug === "x");
      assert.equal(run?.repo, "api web");
      assert.equal(run?.branch, "factory/x");
    } finally {
      server.kill();
    }
  });
});

async function untilUp({ url }: { url: string }): Promise<{ runs: { slug: string; repo: string; branch: string }[] }> {
  for (let i = 0; i < 100; i++) {
    try {
      return (await (await fetch(url)).json()) as never;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("serve did not come up");
}
