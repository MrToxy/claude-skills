import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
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
    assert.throws(() => git({ cwd: workspace, args: ["rev-parse", "--show-toplevel"] }), "the workspace root is no git repo");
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

/** Fixture: bisondesk with the SDK @b/pay-sdk, and one consumer repo whose package.json is `consumer`, plus optional files. */
describe("sdkConsumers matrix", () => {
  function fixture({ consumer, extra = {} }: { consumer: Record<string, unknown>; extra?: Record<string, string> }): string {
    const workspace = tmp("factory-sdk-matrix-");
    repo({ path: join(workspace, "bisondesk") });
    repo({ path: join(workspace, "web") });
    const put = (name: string, file: string, text: string) => {
      mkdirSync(join(workspace, name, file, ".."), { recursive: true });
      writeFileSync(join(workspace, name, file), text);
    };
    put("bisondesk", "packages/pay-sdk/package.json", JSON.stringify({ name: "@b/pay-sdk" }));
    put("bisondesk", "package.json", JSON.stringify({ dependencies: { "@b/pay-sdk": "workspace:*" } }));
    put("web", "package.json", JSON.stringify(consumer));
    for (const [file, text] of Object.entries(extra)) put("web", file, text);
    return workspace;
  }
  const sdkDiff = "diff --git a/bisondesk/packages/pay-sdk/index.ts b/bisondesk/packages/pay-sdk/index.ts\n+x\n";
  const consumers = (workspace: string, diff = sdkDiff) => sdkConsumers({ workspace, repos: ["bisondesk", "web"], diff });

  it("counts dependencies, devDependencies and peerDependencies, at the root or nested", () => {
    for (const key of ["dependencies", "devDependencies", "peerDependencies"])
      assert.deepEqual(consumers(fixture({ consumer: { [key]: { "@b/pay-sdk": "1" } } })), ["web"], key);
    assert.deepEqual(consumers(fixture({ consumer: {}, extra: { "packages/ui/package.json": JSON.stringify({ peerDependencies: { "@b/pay-sdk": "1" } }) } })), ["web"]);
  });

  it("does not count node_modules, a similarly named SDK, an unrelated change or bisondesk itself", () => {
    assert.deepEqual(consumers(fixture({ consumer: {}, extra: { "node_modules/x/package.json": JSON.stringify({ dependencies: { "@b/pay-sdk": "1" } }) } })), []);
    assert.deepEqual(consumers(fixture({ consumer: { dependencies: { "@b/pay-sdk-extra": "1", "@b/pay": "1" } } })), []);
    assert.deepEqual(consumers(fixture({ consumer: { dependencies: { "@b/pay-sdk": "1" } } }), "diff --git a/bisondesk/packages/pay-sdk-extra/x.ts b/bisondesk/packages/pay-sdk-extra/x.ts\n"), []);
    assert.deepEqual(consumers(fixture({ consumer: { dependencies: { "@b/pay-sdk": "1" } } }), "diff --git a/bisondesk/src/x.ts b/bisondesk/src/x.ts\n"), []);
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

  it("rejects an entry with no origin at all", () => {
    const dir = tmp("factory-noorigin-");
    repo({ path: join(dir, "local") });

    assert.throws(() => catalog({ dir }), /local has no GitHub origin \(no origin\)/);
  });

  it("names a lone repo by its basename and resolves a link to its realpath", () => {
    const root = tmp("factory-one-");
    const dir = join(root, "projects");
    mkdirSync(dir);
    symlinkSync(repo({ path: join(root, "code", "deep", "server"), origin: "https://github.com/o/server.git" }), join(dir, "linked"));

    assert.deepEqual(catalog({ dir }).map((e) => [e.name, e.host]), [["server", join(root, "code", "deep", "server")]]);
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

describe("just project", () => {
  const cli = ({ dir, args }: { dir: string; args: string[] }) =>
    spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./repos.ts", import.meta.url)), ...args], { encoding: "utf8", env: { ...process.env, FACTORY_PROJECTS: dir } });

  it("links a checkout, lists it, and refuses a folder that is no catalog entry without leaving a link", () => {
    const root = tmp("factory-cli-");
    const dir = join(root, "projects");
    const checkout = repo({ path: join(root, "code", "web"), origin: "git@github.com:o/web.git" });

    const added = cli({ dir, args: ["add", checkout] });
    assert.equal(added.status, 0, added.stderr);
    assert.ok(lstatSync(join(dir, "web")).isSymbolicLink());
    assert.match(cli({ dir, args: ["ls"] }).stdout, new RegExp(`^web\\to/web\\t${checkout}$`, "m"));

    const local = repo({ path: join(root, "code", "local") });
    const refused = cli({ dir, args: ["add", local] });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /no GitHub origin/);
    assert.ok(!existsSync(join(dir, "local")));
  });

  it("clones a URL through git and removes a clone the catalog rejects", () => {
    const root = tmp("factory-cli-url-");
    const dir = join(root, "projects");
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh
if [ "$1" = "clone" ]; then
  /usr/bin/env -i PATH="$ORIG_PATH" git init -q -b main "$4" && /usr/bin/env -i PATH="$ORIG_PATH" git -C "$4" remote add origin "$FAKE_ORIGIN"
else
  exec /usr/bin/env -i PATH="$ORIG_PATH" git "$@"
fi
`, { mode: 0o755 });
    const run = (origin: string, url: string) =>
      spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./repos.ts", import.meta.url)), "add", url], {
        encoding: "utf8",
        env: { ...process.env, FACTORY_PROJECTS: dir, ORIG_PATH: process.env.PATH, PATH: `${bin}:${process.env.PATH}`, FAKE_ORIGIN: origin },
      });

    assert.equal(run("https://github.com/o/api.git", "https://github.com/o/api.git").status, 0);
    assert.ok(existsSync(join(dir, "api", ".git")));
    const bad = run("https://gitlab.com/o/site.git", "https://gitlab.com/o/site.git");
    assert.notEqual(bad.status, 0);
    assert.ok(!existsSync(join(dir, "site")));
  });
});
