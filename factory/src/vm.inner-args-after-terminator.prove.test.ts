import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { describe, it } from "node:test";

const git = ({ cwd, args }: { cwd: string; args: string[] }) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

// The Mac the launcher runs on: a projects folder with repo `web`, a plan, and msb/security stubs that record `msb exec`.
async function mac(): Promise<{ plan: string; entered: () => string[] }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-launch-")));
  const stubs = join(root, "bin");
  mkdirSync(stubs);
  const script = ({ name, body }: { name: string; body: string }) => {
    writeFileSync(join(stubs, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(stubs, name), 0o755);
  };
  script({ name: "security", body: "echo token" });
  script({ name: "msb", body: `[ "$1" = exec ] && printf '%s\\n' "$@" > "$MSB_EXEC_LOG"; exit 0` });
  const web = join(root, "projects", "web");
  mkdirSync(web, { recursive: true });
  git({ cwd: web, args: ["init", "-q", "-b", "main"] });
  git({ cwd: web, args: ["commit", "-q", "--allow-empty", "-m", "base"] });
  git({ cwd: web, args: ["remote", "add", "origin", "https://github.com/o/web.git"] });
  const plan = join(root, "plans", "pay.md");
  mkdirSync(join(root, "plans"));
  writeFileSync(plan, "# Pay\n");
  const ui = createServer((_, res) => res.end("[]"));
  await new Promise<void>((done) => ui.listen(0, done));
  Object.assign(process.env, {
    HOME: join(root, "home"), FACTORY_HOME: join(root, "fh"), FACTORY_PROJECTS: join(root, "projects"),
    FACTORY_UI_PORT: String((ui.address() as { port: number }).port), MSB_EXEC_LOG: join(root, "exec.log"),
    PATH: `${stubs}:${process.env.PATH}`,
  });
  mkdirSync(join(root, "home"));
  ui.unref();
  return { plan, entered: () => readFileSync(join(root, "exec.log"), "utf8").split("\n") };
}

describe("runInVm", () => {
  it("hands the factory in the VM its repos when the progress page's arguments put the input after --", async () => {
    const { plan, entered } = await mac();
    const { runInVm } = await import("./vm.ts");

    await runInVm({ argv: ["--repo", "web", "--no-pr", "--", plan] });

    const args = entered().slice(entered().indexOf("/host/factory/vm/enter.sh") + 1);
    const { values } = parseArgs({ args, allowPositionals: true, strict: false, options: { repo: { type: "string", multiple: true, default: [] } } });
    assert.deepEqual(values.repo, ["web"]);
  });
});
