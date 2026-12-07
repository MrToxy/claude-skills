import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asWritten, testRan } from "./review.ts";

const NAME = "rejects an expired card";
const source = ({ line }: { line: string }) => `describe("checkout", () => {\n  ${line}\n});\n`;
const passed = { code: 0, out: `✓ checkout > ${NAME} 4ms\n Tests  1 passed | 3 skipped` };

describe("testRan", () => {
  it("counts a test whose run exited 0 and printed its name", () => {
    assert.equal(testRan({ name: NAME, source: source({ line: `it("${NAME}", () => {});` }), run: passed }), null);
  });

  it("rejects a test the walkthrough never ran", () => {
    assert.match(testRan({ name: NAME, source: source({ line: `it("${NAME}", () => {});` }) }) ?? "", /never ran/);
  });

  it("rejects a red run", () => {
    assert.match(testRan({ name: NAME, source: source({ line: `it("${NAME}", () => {});` }), run: { ...passed, code: 1 } }) ?? "", /exited 1/);
  });

  it("rejects a run whose output never names the test", () => {
    assert.match(testRan({ name: NAME, source: source({ line: `it("${NAME}", () => {});` }), run: { code: 0, out: "No test files found, exiting with code 0" } }) ?? "", /never names it/);
  });

  for (const line of [`it.skip("${NAME}", () => {});`, `xit("${NAME}", () => {});`, `test.todo("${NAME}");`])
    it(`rejects a test marked skipped: ${line}`, () => {
      assert.match(testRan({ name: NAME, source: source({ line }), run: passed }) ?? "", /skipped/);
    });

  it("ignores other tests skipped in the same file", () => {
    const file = `${source({ line: `it("${NAME}", () => {});` })}it.skip("something else", () => {});\n`;
    assert.equal(testRan({ name: NAME, source: file, run: passed }), null);
  });
  it("refuses a test that passes on base's product code too", () => {
    assert.match(testRan({ name: NAME, source: source({ line: `it("${NAME}", () => {});` }), run: { ...passed, base: { code: 0 } } }) ?? "", /passes on base/);
  });

  it("counts a test that fails on base's product code", () => {
    assert.equal(testRan({ name: NAME, source: source({ line: `it("${NAME}", () => {});` }), run: { ...passed, base: { code: 1 } } }), null);
  });
});

describe("asWritten", () => {
  it("finds a test whose name has a quote its source escapes", () => {
    const name = "a rate-limited charge answers 503 with the payments API's Retry-After";
    assert.ok(asWritten("test('a rate-limited charge answers 503 with the payments API\\'s Retry-After', () => {});").includes(name));
  });
});
