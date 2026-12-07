import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const git = ({ cwd, args }: { cwd: string; args: string[] }) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

// The Mac the launcher runs on: a projects folder with repo `web`, a plan, and msb/security stubs that record `msb exec`.
async function mac(): Promise<{ plan: string; home: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "factory-launch-")));
  const stubs = join(root, "bin");
  mkdirSync(stubs);
  const script = ({ name, body }: { name: string; body: string }) => {
    writeFileSync(join(stubs, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(stubs, name), 0o755);
  };
  script({ name: "security", body: "echo token" });
  script({ name: "msb", body: `[ "$1" = exec ] && [ -n "\${MSB_HOOK:-}" ] && bash "$MSB_HOOK" "$FACTORY_HOME/vms/$2"; exit 0` });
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
    FACTORY_UI_PORT: String((ui.address() as { port: number }).port),
    PATH: `${stubs}:${process.env.PATH}`,
  });
  mkdirSync(join(root, "home"));
  ui.unref();
  return { plan, home: join(root, "fh") };
}


// The factory in the VM, first launch: cut short before the plan-update stage, so nothing in the outbox. The resume
// then proposes the plan update, I say yes, and it finishes.
function vmWrites({ plan }: { plan: string }): { resume: () => void } {
  const hook = join(process.env.FACTORY_HOME!, "..", "hook.sh");
  writeFileSync(hook, "exit 0\n");
  process.env.MSB_HOOK = hook;
  return {
    resume: () =>
      writeFileSync(hook, `out="$1/runs/s"; mkdir -p "$out"
echo '{"summary":["x"],"applied":true,"plan":"${plan}"}' > "$out/plan-update.json"
printf '# Proposed plan update\\n\\n---\\n\\nNEW PLAN\\n' > "$out/plan-update.md"
echo '{"outcome":"pr-opened"}' > "$out/result.json"
`),
  };
}

describe("runInVm", () => {
  it("writes the plan update I approved on a resume to the plan file", async () => {
    const { plan } = await mac();
    const vm = vmWrites({ plan });
    const { runInVm } = await import("./vm.ts");
    await runInVm({ argv: ["--repo", "web", "--no-pr", plan] });
    assert.equal(readFileSync(plan, "utf8"), "# Pay\n");

    vm.resume();
    await runInVm({ argv: ["--resume", readdirSync(join(process.env.FACTORY_HOME!, "vms"))[0], "--no-pr"] });

    assert.equal(readFileSync(plan, "utf8"), "NEW PLAN\n");
  });
});
