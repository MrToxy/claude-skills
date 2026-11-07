import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { allow, type Ctx } from "./bastion.ts";

const BRANCH = "factory/add-x-20261107";
const REPO = "acme/app";
const withPr: Ctx = { branch: BRANCH, pr: { number: 42, url: "https://github.com/acme/app/pull/42" }, repo: REPO };
const noPr: Ctx = { ...withPr, pr: null };

function allowed({ cmd, ctx = withPr }: { cmd: string; ctx?: Ctx }): string[] {
  const v = allow({ argv: cmd.split(" "), ctx });
  assert.ok(v.ok, `expected "${cmd}" allowed, got: ${v.ok ? "" : v.why}`);
  return v.args;
}

function denied({ cmd, ctx = withPr }: { cmd: string; ctx?: Ctx }): void {
  const v = allow({ argv: cmd.split(" "), ctx });
  assert.equal(v.ok, false, `expected "${cmd}" denied, got args: ${v.ok ? v.args.join(" ") : ""}`);
}

describe("bastion allowlist", () => {
  it("never merges, closes, reopens or deletes, by any path", () => {
    for (const cmd of [
      "pr merge 42", "pr merge 42 --auto", "pr close 42", "pr reopen 42", "pr edit 42 --base main",
      "pr edit 42 --add-reviewer x", "repo delete acme/app", "api -X PUT repos/acme/app/pulls/42/merge",
      "api graphql -f query=mutation{mergePullRequest}", "api -X DELETE repos/acme/app/git/refs/heads/main",
      "secret set X", "workflow run ci.yml", "release create v1", "auth token",
    ]) denied({ cmd });
  });

  it("touches only the run's own PR, branch and workflow runs", () => {
    for (const cmd of [
      "pr view 7", "pr view factory/other", "pr view https://github.com/acme/app/pull/7", "pr edit 7 --title x",
      "run list --branch main", "api repos/acme/app/pulls/7/comments",
      "api repos/acme/app/pulls/7/comments/1/replies -f body=x",
    ]) denied({ cmd });
    denied({ cmd: "pr create --base main --head main", ctx: noPr });
  });

  it("refuses flags outside a command's list and the caller's own -R", () => {
    for (const cmd of ["pr view 42 --web", "pr view 42 -R evil/repo", "pr view 42 --repo=evil/repo", "pr create --base main --reviewer x", "run rerun 9"])
      denied({ cmd });
  });

  it("reads a PR by number, URL, branch or nothing, always as the run's PR in its repo", () => {
    for (const ref of ["42", "#42", "https://github.com/acme/app/pull/42", BRANCH, ""])
      assert.deepEqual(allowed({ cmd: `pr view ${ref} --json url`.replace("  ", " ") }), ["pr", "view", "42", "--json", "url", "-R", REPO]);
  });

  it("opens the PR only from the run's branch, and only once", () => {
    assert.deepEqual(allowed({ cmd: "pr create --base main --title T --body-file b.md --draft", ctx: noPr }), [
      "pr", "create", "--base", "main", "--title", "T", "--body-file", "b.md", "--draft", "--head", BRANCH, "-R", REPO,
    ]);
    denied({ cmd: "pr create --base main --title T" });
    denied({ cmd: "pr edit --body-file b.md", ctx: noPr });
  });

  it("checks workflow runs and review comments on GitHub before acting", () => {
    const rerun = allow({ argv: ["run", "rerun", "9", "--failed"], ctx: withPr });
    assert.ok(rerun.ok && rerun.check && "run" in rerun.check && rerun.check.run === "9");
    const reply = allow({ argv: ["api", "repos/{owner}/{repo}/pulls/42/comments/5/replies", "-f", "body=done"], ctx: withPr });
    assert.ok(reply.ok && reply.check && "comment" in reply.check && reply.check.comment === "5");
    assert.deepEqual(allowed({ cmd: "api repos/{owner}/{repo}/issues/42/comments --paginate" }), ["api", "repos/acme/app/issues/42/comments", "--paginate"]);
  });
});
