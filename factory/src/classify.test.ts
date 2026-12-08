import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Rules } from "./artifacts.ts";
import { covers, inRepo, workspaceRules } from "./classify.ts";

describe("covers", () => {
  const auth = ["src/auth/**", "!**/*.test.*"];

  it("covers every file in a rule's folder, including ones added later", () => {
    assert.equal(covers({ globs: auth, file: "src/auth/session/new.ts" }), true);
  });

  it("leaves out files a !glob takes back", () => {
    assert.equal(covers({ globs: auth, file: "src/auth/login.test.ts" }), false);
  });

  it("does not cover a file no glob matches, even one no !glob excludes", () => {
    assert.equal(covers({ globs: auth, file: "src/api/contact.ts" }), false);
  });
});

describe("Rules", () => {
  it("rejects a rule whose globs only exclude", () => {
    assert.equal(Rules.safeParse([{ id: "auth", why: "who is signed in", globs: ["!**/*.test.*"] }]).success, false);
  });
});

describe("workspaceRules", () => {
  it("prefixes each repo's rule globs with its name", () => {
    const rules = workspaceRules({
      rules: {
        "websites/server": [{ id: "auth", why: "sessions", globs: ["src/auth/**", "!**/*.test.*"] }],
        web: [{ id: "auth", why: "login page", globs: ["/app/login/**"] }],
      },
    });

    assert.deepEqual(rules.map((r) => [r.id, r.globs]), [
      ["websites/server:auth", ["websites/server/src/auth/**", "!websites/server/**/*.test.*"]],
      ["web:auth", ["web/app/login/**"]],
    ]);
    assert.equal(covers({ globs: rules[0].globs, file: "web/src/auth/a.ts" }), false);
    assert.equal(covers({ globs: rules[0].globs, file: "websites/server/src/auth/a.ts" }), true);
  });
});

describe("inRepo", () => {
  it("drops a model flag pairing one repo's rule with another repo's file", () => {
    assert.equal(inRepo({ rule: "a:auth", file: "b/src/auth/login.ts", lines: [1, 2], by: "x" }), false);
    assert.equal(inRepo({ rule: "a:auth", file: "a/src/auth/login.ts", lines: [1, 2], by: "x" }), true);
    assert.equal(inRepo({ rule: "dependencies", file: "b/package.json", lines: [1, 2], by: "x" }), true);
  });
});

describe("workspaceRules across repos", () => {
  it("keeps two repos' same-id, same-path rules apart and applies each !glob only in its repo", () => {
    const rules = workspaceRules({
      rules: {
        a: [{ id: "auth", why: "a", globs: ["src/auth/**", "!**/*.test.*"] }],
        b: [{ id: "auth", why: "b", globs: ["src/auth/**"] }],
      },
    });

    assert.deepEqual(rules.map((r) => r.id), ["a:auth", "b:auth"]);
    assert.equal(covers({ globs: rules[0].globs, file: "a/src/auth/x.test.ts" }), false);
    assert.equal(covers({ globs: rules[1].globs, file: "b/src/auth/x.test.ts" }), true);
    assert.equal(covers({ globs: rules[1].globs, file: "a/src/auth/x.ts" }), false);
  });

  it("returns no rules for no repos", () => {
    assert.deepEqual(workspaceRules({ rules: {} }), []);
  });
});
