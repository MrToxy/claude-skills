import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { steer } from "./agents.ts";
import { owned } from "./guard.ts";
import { attach, busy, event, idle, line } from "./ledger.ts";
import { head } from "./shell.ts";

export type Phase = { title: string; goal: string; acceptance: string[]; context: string };
export type Question = { question: string; checked: string[]; default: string; blocking: boolean };
// One settled choice. Questions and answers (preflight, ask, approvals) and the choices agents record with `decide`
// share .factory/questions.jsonl, each with an id (d1, d2, …). `supersedes` retires an earlier one.
export type Decision = Question & {
  answer: string;
  by: "agent" | "me" | "auto" | "implement" | "fix" | "tiebreak";
  why?: string;
  ruled_out?: string;
  files?: string[];
  supersedes?: string;
};
export type Recorded = Decision & { id: string; supersededBy?: string };
// A finding fix left alone because applying it would undo a recorded decision; tiebreak settles which stands.
export type Conflict = { finding: number; decision: string; why: string };

// How the run was started; .factory/run.json, so `resume` and the page know it too.
export type RunOptions = {
  repo: string;
  input: string;
  slug: string;
  worktree: string;
  branch: string;
  base: string;
  maxRounds: number;
  noPr: boolean;
  yes: boolean;
  agent: string[];
};

// Everything one run knows about itself, persisted under <worktree>/.factory/.
export type Run = RunOptions & { dir: string; replan: { found: string; why: string } | null };

// Every run on this machine, one line each, so the page can list them all.
export const RUNS = join(process.env.FACTORY_HOME ?? join(homedir(), ".factory"), "runs.jsonl");
export const UI_PORT = Number(process.env.FACTORY_UI_PORT ?? 4477);

export function createRun(options: RunOptions): Run {
  const run = openDir(options);
  writeFileSync(join(run.dir, "decisions.md"), "# Decisions\n\nEvery question, answer and assumption made while building this phase.\n");
  mkdirSync(dirname(RUNS), { recursive: true });
  appendFileSync(RUNS, `${JSON.stringify({ worktree: options.worktree, startedAt: new Date().toISOString() })}\n`);
  return run;
}

// A run already on disk, picked up again by `resume`.
export function openRun({ worktree }: { worktree: string }): Run {
  return openDir(JSON.parse(readFileSync(join(worktree, ".factory", "run.json"), "utf8")) as RunOptions);
}

function openDir(options: RunOptions): Run {
  const dir = join(options.worktree, ".factory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), `${JSON.stringify({ ...options, pid: process.pid }, null, 2)}\n`);
  attach(join(dir, "events.jsonl"));
  return { ...options, dir, replan: null };
}

export function writeJson({ run, name, value }: { run: Run; name: string; value: unknown }): void {
  writeFileSync(join(run.dir, name), `${JSON.stringify(value, null, 2)}\n`);
  owned({ file: join(run.dir, name) });
}

export function readPhase(run: Run): Phase {
  return JSON.parse(readFileSync(join(run.dir, "phase.json"), "utf8")) as Phase;
}

export function decisionsText(run: Run): string {
  return readFileSync(join(run.dir, "decisions.md"), "utf8");
}

// One check a stage's output must pass, with what it saw: a green check says what it verified.
export type Checked = { check: string; ok: boolean; note: string };

// One stage of the flow. Its artifact, .factory/<name>[-<round>].json, is the checkpoint: present and
// valid → the stage ran to the end before, and its artifact is returned without running it again.
// Otherwise fn runs, then `checks` verify what it produced (an agent proposes, code disposes): any
// red → the stage fails and writes no artifact. Timed in log.jsonl either way.
export async function stage<T>({ run, name, round, schema, fn, checks }: {
  run: Run; name: string; round?: number; schema: z.ZodType<T>; fn: () => Promise<T>; checks?: (value: T) => Checked[];
}): Promise<T> {
  const artifact = `${name}${round === undefined ? "" : `-${round}`}.json`;
  const label = `${name}${round === undefined ? "" : ` (round ${round})`}`;
  const file = join(run.dir, artifact);
  const prior = existsSync(file) ? schema.safeParse(JSON.parse(readFileSync(file, "utf8"))) : undefined;
  if (prior?.success) {
    line(`↷ ${label} done earlier`);
    event({ type: "stage", stage: name, round, artifact, status: "skipped" });
    return prior.data;
  }
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  line(`▶ ${label}`);
  event({ type: "stage", stage: name, round, artifact, status: "start", head: head({ cwd: run.worktree }) });
  busy({ stage: label });
  const done = (ok: boolean, detail?: unknown) => {
    appendFileSync(join(run.dir, "log.jsonl"), `${JSON.stringify({ stage: name, startedAt, ms: Date.now() - t0, ok, round, detail })}\n`);
    event({ type: "stage", stage: name, round, artifact, status: ok ? "done" : "failed", ms: Date.now() - t0, ...(ok ? {} : { error: String(detail) }) });
    line(`${ok ? "✓" : "✗"} ${label} ${Math.round((Date.now() - t0) / 1000)}s`);
  };
  try {
    const value = await fn();
    const results = checks?.(value) ?? [];
    for (const r of results) {
      line(`  ${r.ok ? "✓" : "✗"} ${r.check}: ${r.note}`);
      event({ type: "check", stage: name, round, ...r });
    }
    const red = results.filter((r) => !r.ok);
    if (red.length) throw new Error(`${label} failed its checks: ${red.map((r) => `${r.check} (${r.note})`).join("; ")}`);
    // Written whole, then renamed: a crash mid-write leaves the old file or none, never half an artifact.
    writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
    owned({ file });
    done(true, summarize(value));
    return value;
  } catch (error) {
    done(false, String(error));
    throw error;
  }
}

function summarize(value: unknown): unknown {
  const text = JSON.stringify(value ?? null);
  return text.length > 2000 ? `${text.slice(0, 2000)}…` : value;
}

// Answers one question per the handoff's onAsk: non-blocking → the agent's default;
// blocking → me at the terminal, or the default marked `auto` when nobody is there (--yes).
export async function answer({ run, question }: { run: Run; question: Question }): Promise<Decision> {
  const decision: Decision = !question.blocking
    ? { ...question, answer: question.default, by: "agent" }
    : run.yes
      ? { ...question, answer: question.default, by: "auto" }
      : { ...question, answer: (await prompt({ run, question })) || question.default, by: "me" };
  record({ run, decision });
  return decision;
}

export function record({ run, decision }: { run: Run; decision: Decision }): string {
  const id = `d${readDecisions(run).length + 1}`;
  const store = join(run.dir, "questions.jsonl");
  const log = join(run.dir, "decisions.md");
  appendFileSync(store, `${JSON.stringify({ id, ...decision })}\n`);
  appendFileSync(
    log,
    [
      `\n## ${id} · ${decision.question}`,
      `- answer: ${decision.answer}`,
      `- by: ${decision.by}${decision.blocking ? " (blocking)" : ""}`,
      ...(decision.why ? [`- why: ${decision.why}`] : []),
      ...(decision.ruled_out ? [`- ruled out: ${decision.ruled_out}`] : []),
      ...(decision.files?.length ? [`- files: ${decision.files.join(", ")}`] : []),
      ...(decision.supersedes ? [`- supersedes: ${decision.supersedes}`] : []),
      ...(decision.checked.length ? [`- checked: ${decision.checked.join("; ")}`] : []),
      `- proposed default: ${decision.default}`,
      "",
    ].join("\n"),
  );
  owned({ file: store });
  owned({ file: log });
  return id;
}

// Every decision in order, each with its id and, once retired, the id that retired it.
export function readDecisions(run: Run): Recorded[] {
  const all = readJsonl<Decision & { id?: string }>({ file: join(run.dir, "questions.jsonl") }).map((d, i): Recorded => ({ ...d, id: d.id ?? `d${i + 1}` }));
  for (const d of all) {
    const retired = d.supersedes && all.find((old) => old.id === d.supersedes);
    if (retired) retired.supersededBy = d.id;
  }
  return all;
}

// Yes/no for proposals that change the repo or the plan. --yes never approves.
export async function approve({ run, title, body }: { run: Run; title: string; body: string }): Promise<boolean> {
  if (run.yes) return false;
  const reply = await ask({ run, pending: { kind: "approval", title, body }, text: `\n── ${title} ──\n${body}\n`, question: "Apply? [y/N] " });
  return /^y(es)?$/i.test(reply.trim());
}

async function prompt({ run, question }: { run: Run; question: Question }): Promise<string> {
  const text = `\n❓ ${question.question}\n   checked: ${question.checked.join("; ")}\n   default: ${question.default}`;
  return (await ask({ run, pending: { kind: "question", ...question }, text, question: "   answer (enter = default): " })).trim();
}

// Waits on me in two places at once: the terminal, and .factory/pending/<id>.json for the page, which
// answers by writing .factory/answers/<id>.json. The first answer wins; the other side stops waiting.
// The spinner stops meanwhile, so the prompt stays the terminal's last line (`just wait` reads it).
async function ask({ run, pending, text, question }: { run: Run; pending: Record<string, unknown>; text: string; question: string }): Promise<string> {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const pendingFile = join(run.dir, "pending", `${id}.json`);
  const answerFile = join(run.dir, "answers", `${id}.json`);
  mkdirSync(dirname(pendingFile), { recursive: true });
  writeFileSync(pendingFile, JSON.stringify({ id, ...pending }));
  const resume = idle();
  console.log(text);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const terminal = new AbortController();
  let poll: NodeJS.Timeout | undefined;
  const reply = await new Promise<string>((resolve) => {
    rl.question(question, { signal: terminal.signal }).then(resolve, () => {}); // aborted, or stdin closed: the page answers
    poll = setInterval(() => {
      if (!existsSync(answerFile)) return;
      const { answer } = JSON.parse(readFileSync(answerFile, "utf8")) as { answer: string };
      console.log(`\n   answered on the page: ${answer || "(default)"}`);
      resolve(answer);
    }, 1000);
  });
  clearInterval(poll);
  terminal.abort();
  rl.close();
  rmSync(pendingFile, { force: true });
  resume();
  return reply;
}

// Messages the page sends the agents, .factory/steer/<id>.json. Each also goes into decisions.md, so later
// agents and a resumed run know it; a blockquote, so the preflight check's count of "## " stays questions only.
export function watchSteering(run: Run): void {
  const dir = join(run.dir, "steer");
  setInterval(() => {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const { message, to } = JSON.parse(readFileSync(join(dir, f), "utf8")) as { message: string; to: string };
      rmSync(join(dir, f));
      const got = steer({ message, to });
      appendFileSync(join(run.dir, "decisions.md"), `\n> **Steer from me** (to ${to}): ${message.replace(/\n/g, "\n> ")}\n`);
      owned({ file: join(run.dir, "decisions.md") });
      line(`✉ from the page → ${got.join(", ") || "queued for the next agent"}: ${message}`);
      event({ type: "steer", message, to, delivered: got });
    }
  }, 1000).unref();
}

const questionShape = {
  question: z.string(),
  checked: z.array(z.string()).describe("What you read before asking: plan sections, files, ADRs, docs"),
  default: z.string().describe("What you will do if nobody answers, and why"),
  blocking: z.boolean().describe("true when the answer changes behavior, scope, data or acceptance criteria, or your default departs from the plan"),
};
export const questionSchema = z.object(questionShape);

// The tools agents get to settle things. implement: ask, propose_acceptance, replan, decide. fix: decide, decisions,
// decisions_all, and conflict when it is given somewhere to put them.
export function runTools({ run, by, conflicts }: { run: Run; by: "implement" | "fix"; conflicts?: Conflict[] }) {
  const ask = tool(
    "ask",
    "Ask the operator a question you could not answer from the plan, code, ADRs or docs. Non-blocking questions return your default immediately.",
    questionShape,
    async (question) => text((await answer({ run, question })).answer),
  );
  const proposeAcceptance = tool(
    "propose_acceptance",
    "Propose a change to the phase's acceptance criteria. Applies only if the operator approves; otherwise keep building against the current criteria.",
    { acceptance: z.array(z.string()).describe("The full new list"), why: z.string() },
    async ({ acceptance, why }) => {
      const phase = readPhase(run);
      const body = `why: ${why}\n\nnow:\n${phase.acceptance.map((a) => `- ${a}`).join("\n")}\n\nproposed:\n${acceptance.map((a) => `- ${a}`).join("\n")}`;
      const ok = await approve({ run, title: "Acceptance criteria change", body });
      record({
        run,
        decision: { question: "Change acceptance criteria?", checked: [why], default: "keep current criteria", blocking: true, answer: ok ? `approved:\n${acceptance.map((a) => `  - ${a}`).join("\n")}` : "rejected — current criteria stand", by: run.yes ? "auto" : "me" },
      });
      if (ok) writeJson({ run, name: "phase.json", value: { ...phase, acceptance } });
      return text(ok ? "Approved. Build against the new criteria." : "Rejected. Keep the current criteria.");
    },
  );
  const replan = tool(
    "replan",
    "Stop the phase: what you learned invalidates it (wrong assumption, missing prerequisite, phase must be split). Call it, then end your turn.",
    { found: z.string(), why: z.string() },
    async ({ found, why }) => {
      run.replan = { found, why };
      return text("Recorded. End your turn now without further changes.");
    },
  );
  const decide = tool(
    "decide",
    "Record a choice a later reader of the code could not infer from it: what you chose, why, and what you ruled out. Returns its id.",
    {
      question: z.string().describe("The choice, as a question"),
      answer: z.string().describe("What you chose"),
      why: z.string(),
      ruled_out: z.string().describe("The alternatives you rejected, and why"),
      files: z.array(z.string()).describe("The files the choice shapes"),
      supersedes: z.string().optional().describe("The id of an earlier decision this one replaces"),
    },
    async ({ supersedes, ...choice }) => {
      const refused = supersedes && refuseSupersede({ run, id: supersedes });
      if (refused) return text(refused);
      return text(record({ run, decision: { ...choice, ...(supersedes ? { supersedes } : {}), checked: [], default: choice.answer, blocking: false, by } }));
    },
  );
  const decisions = tool(
    "decisions",
    "The active decisions that touch these files or mention these words. Call it before changing code someone chose on purpose.",
    { files: z.array(z.string()).optional(), query: z.string().optional().describe("Words to look for in the question, answer and why") },
    async ({ files, query }) => text(JSON.stringify(relevant({ run, files, query }), null, 2)),
  );
  const decisionsAll = tool("decisions_all", "Every decision of this run, superseded ones included.", {}, async () => text(JSON.stringify(readDecisions(run), null, 2)));
  const conflict = tool(
    "conflict",
    "A finding you did not apply because doing so would undo a recorded decision. Skip the finding; tiebreak settles which stands.",
    { finding: z.number().int().describe("The finding's [n]"), decision: z.string().describe("The decision's id"), why: z.string().describe("How the finding contradicts it") },
    async (entry) => {
      conflicts?.push(entry);
      return text("Recorded. Skip this finding and go on with the rest.");
    },
  );
  const tools = by === "implement" ? [ask, proposeAcceptance, replan, decide] : [decide, decisions, decisionsAll, ...(conflicts ? [conflict] : [])];
  return { factory: createSdkMcpServer({ name: "factory", version: "1.0.0", tools }) };
}

// Agents may replace an agent's decision, never one I made.
function refuseSupersede({ run, id }: { run: Run; id: string }): string | null {
  const target = readDecisions(run).find((d) => d.id === id);
  if (!target) return `No decision ${id}. Call decisions_all for the ids.`;
  if (target.supersededBy) return `${id} is already superseded by ${target.supersededBy}.`;
  if (target.by === "me") return `${id} was decided by the operator; only the operator can replace it. Follow it.`;
  return null;
}

// Active decisions naming any of the files (line numbers ignored), else any word of 4+ letters from the query.
// No arguments: every active decision.
export function relevant({ run, files, query }: { run: Run; files?: string[]; query?: string }): Recorded[] {
  const active = readDecisions(run).filter((d) => !d.supersededBy);
  const bare = (file: string) => file.replace(/:\d+(-\d+)?$/, "").replace(/^\.\//, "");
  const wanted = new Set((files ?? []).map(bare));
  const byFile = active.filter((d) => d.files?.some((f) => wanted.has(bare(f))));
  if (byFile.length) return byFile;
  const words = (query ?? "").toLowerCase().split(/\W+/).filter((w) => w.length >= 4);
  if (!words.length) return wanted.size ? [] : active;
  return active.filter((d) => {
    const body = [d.question, d.answer, d.why ?? ""].join(" ").toLowerCase();
    return words.some((w) => body.includes(w));
  });
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

// A .jsonl file's records. A line cut short by a crash or power loss is skipped, not fatal.
export function readJsonl<T = Record<string, unknown>>({ file }: { file: string }): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((l) => {
    try {
      return l ? [JSON.parse(l) as T] : [];
    } catch {
      return [];
    }
  });
}
