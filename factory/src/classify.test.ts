import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Rules } from "./artifacts.ts";
import { covers, workspaceRules } from "./classify.ts";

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
