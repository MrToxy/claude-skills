import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planGh } from "../src/gh.ts";

const allowed = ["acme/app", "acme/web"];
const plan = (line: string | string[]) => planGh({ argv: typeof line === "string" ? line.split(" ") : line, repo: "acme/app", branch: "me/feature", allowed });
const accept = (line: string | string[]) => {
  const result = plan(line);
  assert.ok(result.ok, result.ok ? "" : result.why);
  return result;
};

describe("gh calls that run", () => {
  it("reads the current branch's pull request when none is named", () => {
    const { targets, needs, args } = accept("pr view --json number,url");
    assert.deepEqual({ targets, needs, args }, { targets: ["me/feature"], needs: [], args: ["--json=number,url"] });
  });
  it("reads another repo of the VM, by flag or by address, in any case", () => {
    assert.equal(accept("pr list -R Acme/Web").repo, "acme/web");
    assert.deepEqual(accept("pr view https://github.com/acme/web/pull/7").targets, ["7"]);
    assert.equal(accept("pr view https://github.com/acme/web/pull/7").repo, "acme/web");
  });
  it("creates a pull request only from a branch the broker must check", () => {
    const { needs, args } = accept(["pr", "create", "-t", "Title", "--body-file", "b.md", "-B", "main"]);
    assert.deepEqual(needs, [{ kind: "branch", ref: "me/feature" }]);
    assert.deepEqual(args, ["--title=Title", "--body-file=b.md", "--base=main", "--head=me/feature"]);
  });
  it("checks every pull request of a stack", () => assert.deepEqual(accept("stack link one 12").needs, [{ kind: "pr", ref: "one" }, { kind: "pr", ref: "12" }]));
  it("checks the pull request and the comment of a reply", () => {
    const { needs } = accept(["api", "repos/{owner}/{repo}/pulls/4/comments/99/replies", "-f", "body=Done"]);
    assert.deepEqual(needs, [{ kind: "pr", ref: "4" }, { kind: "comment", ref: "99@4" }]);
  });
  it("reads api paths of the VM's repos", () => assert.equal(accept("api repos/acme/web/pulls/4/comments?per_page=100 --paginate").args[0], "repos/acme/web/pulls/4/comments?per_page=100"));
  it("reads what Orca's own pull request panel asks for", () => {
    assert.deepEqual(accept("api --hostname github.com repos/acme/app/pulls?head=acme%3Awk&state=all --include").args, ["repos/acme/app/pulls?head=acme%3Awk&state=all", "--method=GET", "--include"]);
  });
  it("keeps a value that looks like a flag a value", () => assert.deepEqual(accept(["pr", "comment", "4", "-b", "--repo=evil/x"]).args, ["--body=--repo=evil/x"]));
});

describe("gh calls that are refused", () => {
  const refused = [
    "pr merge 4", "pr close 4", "pr review 4 --approve", "repo delete acme/app", "secret list", "auth token", "workflow run deploy", "release create v1", "gist create x",
    "pr view 4 -R evil/app", "pr view https://github.com/evil/app/pull/4", "pr view https://github.com/evil/app/pull/4 -R acme/app", "repo view evil/app", "pr view 4 --web",
    "api repos/evil/app/pulls", "api repos/acme/app/../../user/repos", "api repos/acme/app/%2e%2e/x", "api graphql -f query={viewer{login}}", "api graphql --input x", "api orgs/acme/members", "api /user/repos",
    "api -X PUT repos/acme/app/pulls/4/merge", "api -X DELETE repos/acme/app/git/refs/heads/main", "api -X PATCH repos/acme/app/pulls/4 -f state=closed", "api repos/acme/app/pulls -f title=x",
    "api repos/acme/app/issues/4/comments -F body=@/etc/passwd", "api repos/acme/app/pulls --hostname evil.com", "api repos/acme/app/pulls --input x", "api repos/acme/application2/pulls",
    "pr list --search repo:evil/app", "pr list -S foo --search org:evil", "issue list --search=user:evil", "run rerun", "run view abc", "pr view 4 5",
  ];
  for (const line of refused) it(line, () => assert.equal(plan(line).ok, false));
  it("a search that uses OR to leave the repo", () => assert.equal(plan(["pr", "list", "-S", "a OR b"]).ok, false));
  it("a header other than Accept", () => assert.equal(plan(["api", "repos/acme/app/pulls", "-H", "Authorization: x"]).ok, false));
  it("a pull request without a title, which gh would ask for", () => assert.equal(plan("pr create --body x").ok, false));
  it("anything outside a repo of the VM", () => assert.equal(planGh({ argv: ["pr", "list"], repo: "evil/app", branch: null, allowed }).ok, false));
});

describe("graphql", () => {
  const start = "query($owner: String!, $repo: String!, $pr: Int!) { repository(owner: $owner, name: $repo) {";
  const ask = ({ query, owner = "acme", more = [] as string[] }: { query: string; owner?: string; more?: string[] }) => plan(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", "repo=app", "-F", "pr=4", ...more]);
  it("reads a pull request of the VM's repo", () => {
    const result = ask({ query: `${start} pullRequest(number: $pr) { reviewThreads(first: 100) { nodes { isResolved comments(first: 5) { nodes { body author { login ... on User { name } } } } } } } } }`, more: ["--include", "--hostname", "github.com"] });
    assert.ok(result.ok, result.ok ? "" : result.why);
  });
  const refused = {
    "another repo": ask({ query: `${start} pullRequest(number: $pr) { title } } }`, owner: "evil" }),
    "two owners": ask({ query: `${start} pullRequest(number: $pr) { title } } }`, more: ["-f", "owner=evil"] }),
    "a mutation": ask({ query: "mutation($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { id } }" }),
    "a second root": ask({ query: `${start} id } viewer { login } }` }),
    "a second root that closes itself": ask({ query: `${start} id } repository(owner: $owner, name: $repo) { id } }` }),
    "an alias to another repo": ask({ query: `${start} id } x: repository(owner: "evil", name: "app") { id } }` }),
    "the owner's other repos": ask({ query: `${start} owner { repositories(first: 9) { nodes { name } } } } }` }),
    "a nested repository": ask({ query: `${start} pullRequest(number: $pr) { repository { id } } } }` }),
    "a named fragment": ask({ query: `${start} ...F } } fragment F on Repository { id }` }),
    "file contents by name": ask({ query: `${start} object(expression: $pr) { id } } }` }),
  };
  for (const [what, result] of Object.entries(refused)) it(`refuses ${what}`, () => assert.equal(result.ok, false));
});
