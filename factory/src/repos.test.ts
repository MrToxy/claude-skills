import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { catalog, checkPicks, createWorkspace, outsideRepos, resolveBases, sdkConsumers } from "./repos.ts";

const git = ({ cwd, args }: { cwd: string; args: string[] }) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

// A git repo at `path` on main with one commit, its origin `origin` when given.
function repo({ path, origin }: { path: string; origin?: string }): string {
  mkdirSync(path, { recursive: true });
  git({ cwd: path, args: ["init", "-q", "-b", "main"] });
  git({ cwd: path, args: ["commit", "-q", "--allow-empty", "-m", "base"] });
  if (origin) git({ cwd: path, args: ["remote", "add", "origin", origin] });
  return realpathSync(path);
}

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

describe("createWorkspace", () => {
  it("creates one workspace with a worktree per repo, each on factory/<slug>", () => {
    const root = tmp("factory-ws-");
    const repos = ["websites/server", "web"].map((name) => ({ name, host: repo({ path: join(root, "src", name) }), base: "main" }));

    const { workspace } = createWorkspace({ root: join(root, "runs"), slug: "pay", repos });

    assert.equal(workspace, join(root, "runs", "pay"));
    for (const r of repos) {
      const cwd = join(workspace, r.name);
      assert.equal(git({ cwd, args: ["rev-parse", "--show-toplevel"] }), cwd);
      assert.equal(git({ cwd, args: ["branch", "--show-current"] }), "factory/pay");
      assert.equal(git({ cwd, args: ["rev-parse", "--path-format=absolute", "--git-common-dir"] }), join(r.host, ".git"));
    }
  });
});

describe("outsideRepos", () => {
  it("stops a phase naming a repo outside the run and names the --repo flag", () => {
    const message = outsideRepos({ phase: { repos: ["server", "mobile"] }, repos: ["websites/server", "web"] });

    assert.match(message ?? "", /mobile/);
    assert.match(message ?? "", /--repo mobile/);
    assert.doesNotMatch(message ?? "", /--repo server/);
    assert.equal(outsideRepos({ phase: { repos: ["server"] }, repos: ["websites/server"] }), null);
  });
});

describe("sdkConsumers", () => {
  it("finds a consumer by its package.json dependency on the changed SDK", () => {
    const workspace = tmp("factory-sdk-");
    const files: Record<string, Record<string, string>> = {
      bisondesk: { "packages/pay-sdk/package.json": JSON.stringify({ name: "@b/pay-sdk" }) },
      web: { "apps/site/package.json": JSON.stringify({ devDependencies: { "@b/pay-sdk": "1.0.0" } }) },
      api: { "package.json": JSON.stringify({ dependencies: { "@b/other-sdk": "1.0.0" } }) },
    };
    for (const [name, tree] of Object.entries(files)) {
      repo({ path: join(workspace, name) });
      for (const [file, text] of Object.entries(tree)) {
        mkdirSync(join(workspace, name, file, ".."), { recursive: true });
        writeFileSync(join(workspace, name, file), text);
      }
    }
    const diff = "diff --git a/bisondesk/packages/pay-sdk/index.ts b/bisondesk/packages/pay-sdk/index.ts\n+x\n";

    assert.deepEqual(sdkConsumers({ workspace, repos: ["bisondesk", "web", "api"], diff }), ["web"]);
    assert.deepEqual(sdkConsumers({ workspace, repos: ["bisondesk", "web", "api"], diff: "diff --git a/web/app.ts b/web/app.ts\n" }), []);
  });
});

describe("catalog", () => {
  it("rejects non-git, non-GitHub and duplicate-origin entries", () => {
    const dir = tmp("factory-projects-");
    mkdirSync(join(dir, "notes"));
    repo({ path: join(dir, "gitlab"), origin: "https://gitlab.com/o/gitlab.git" });
    repo({ path: join(dir, "web"), origin: "git@github.com:o/web.git" });
    repo({ path: join(dir, "web-copy"), origin: "https://github.com/O/web" });

    assert.throws(() => catalog({ dir }), (error: Error) =>
      /notes is not a git repo/.test(error.message) && /gitlab has no GitHub origin/.test(error.message) && /are both o\/web/.test(error.message));
  });

  it("names a repo by its path from the common ancestor", () => {
    const root = tmp("factory-names-");
    const dir = join(root, "projects");
    mkdirSync(dir);
    symlinkSync(repo({ path: join(root, "code", "websites", "server"), origin: "https://github.com/o/server.git" }), join(dir, "server"));
    symlinkSync(repo({ path: join(root, "code", "apps", "web"), origin: "https://github.com/o/web.git" }), join(dir, "web"));

    assert.deepEqual(catalog({ dir }).map((e) => [e.name, e.origin]), [["websites/server", "o/server"], ["apps/web", "o/web"]]);
  });
});

describe("resolveBases", () => {
  it("picks each repo's base from flags, the previous phase, then main", () => {
    const root = tmp("factory-bases-");
    const repos = ["api", "web", "site", "docs"].map((name) => ({ name, host: repo({ path: join(root, name) }) }));
    git({ cwd: join(root, "web"), args: ["branch", "release"] });

    const bases = resolveBases({ repos, base: ["api=hotfix", "release"], previous: { api: "factory/one", site: "factory/one" } });

    assert.deepEqual(bases, { api: "hotfix", web: "release", site: "factory/one", docs: "main" });
  });
});

describe("checkPicks", () => {
  it("refuses a pick outside the catalog", () => {
    const entries = [{ name: "web", host: "/p/web", origin: "o/web" }];

    assert.throws(() => checkPicks({ picks: ["web", "mobile"], catalog: entries }), /mobile: not in the projects folder/);
    assert.doesNotThrow(() => checkPicks({ picks: ["web"], catalog: entries }));
  });
});
