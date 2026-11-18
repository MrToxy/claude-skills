import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Rules } from "./artifacts.ts";
import { covers } from "./classify.ts";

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
