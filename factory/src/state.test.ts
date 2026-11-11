import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { questionText } from "./state.ts";

describe("questionText", () => {
  const question = {
    question: "Should the seller confirmation email be reviewed under the lead-capture rule, or as its own rule?",
    body: `${"The sell form sends the visitor's details to the CRM, then emails a confirmation. ".repeat(3)}\n\n(a) One rule: fold the email files into lead-capture, since the email only follows a lead send and lives in the same action.`,
    checked: ["src/app/api/actions.ts"],
    default: "One rule.",
    blocking: true,
  };

  it("keeps every line within 100 columns", () => {
    for (const line of questionText(question).split("\n")) assert.ok(line.length <= 100, line);
  });

  it("hangs an option's wrapped lines under its text", () => {
    const lines = questionText(question).split("\n");
    const option = lines.findIndex((l) => l.startsWith("   (a) "));
    assert.match(lines[option + 1], /^ {7}\S/);
  });

  it("separates the question, its context, what was checked and the default with blank lines", () => {
    assert.match(questionText(question), /rule\?\n\n {3}The sell form[\s\S]*\n\n {3}Checked:\n {3}- src\/app\/api\/actions\.ts\n\n {3}If you just press enter:\n {5}One rule\.$/);
  });
});
