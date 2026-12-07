import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { stringify as toYaml } from "yaml";
import { z } from "zod";
import { resumeSessions, steer } from "./agents.ts";
import { type Contract, Design, REVIEW_PATH, Rules, RULES_PATH } from "./artifacts.ts";
import { owned } from "./guard.ts";
import { attach, busy, event, idle, line, scope, waiting } from "./ledger.ts";
import type { Repo } from "./repos.ts";
import { git, heads, type Heads } from "./shell.ts";

// drafted: the plan had no criteria, so extract wrote them; preflight's design note may replace them.
// repos: the repositories the plan names as changed by it (factory.ts stops a phase naming one outside the run).
export type Phase = { title: string; goal: string; acceptance: string[]; context: string; drafted?: boolean; repos?: string[] };
// `body`: what the question is about, when it needs more than a line. `actions`: replies offered as buttons, each
// answering with its value ("" = the default), beside the text field, whose hint is `steer`.
export type Question = {
  question: string; body?: string; checked: string[]; default: string; blocking: boolean;
  actions?: { choices: { label: string; value: string }[]; steer: string };
};
// One settled choice. Questions and answers (preflight, ask, approvals) and the choices agents record with `decide`
// share questions.jsonl in the run's store, each with an id (p<phase>.d<n>). `supersedes` retires an earlier one.
export type Decision = Question & {
  answer: string;
  by: "agent" | "me" | "auto" | "implement" | "fix" | "preflight" | "tiebreak";
  why?: string;
  ruled_out?: string;
  files?: string[];
  supersedes?: string;
};
// `phase`: the slug of the run that recorded it; entries from before plan stores have none.
export type Recorded = Decision & { id: string; phase?: string; supersededBy?: string };
// A finding fix left alone because applying it would undo a recorded decision; tiebreak settles which stands.
export type Conflict = { finding: number; decision: string; why: string };

// How the run was started; .factory/run.json, so `resume` and the page know it too.
export type RunOptions = {
  input: string;
  slug: string;
  workspace: string; // <root>/<slug>/, no git repo itself: .factory/ (run.dir) and one worktree per repo at <name>
  repos: Repo[]; // in --repo order: producers first
  maxRounds: number;
  budget?: number; // ms of work (wall clock minus waits on my answers) before the run stops; none = no limit
  noPr: boolean;
  yes: boolean;
  agent: string[];
  store?: string; // where questions.jsonl and repos.json live
};

// Everything one run knows about itself, persisted under <workspace>/.factory/.
export type Run = RunOptions & { dir: string; store: string; replan: { found: string; why: string } | null };

export const factoryHome = (): string => process.env.FACTORY_HOME ?? join(homedir(), ".factory");
// Every run on this machine, one line each, so the page can list them all.
export const RUNS = join(factoryHome(), "runs.jsonl");
export const UI_PORT = Number(process.env.FACTORY_UI_PORT ?? 4477);

export function createRun(options: RunOptions): Run {
  const run = openDir({ ...options, store: planStore(options) });
  mkdirSync(dirname(RUNS), { recursive: true });
  appendFileSync(RUNS, `${JSON.stringify({ workspace: options.workspace, startedAt: new Date().toISOString() })}\n`);
  saveRepos({ run });
  return run;
}

// A run already on disk, picked up again by `resume`. `change` is what the resume command line sets anew (a raised
// budget). A run.json from before workspaces has a worktree and no workspace: its stages, artifacts and events are
// shaped for one repo, so it is refused rather than half-read.
export function openRun({ workspace, change = {} }: { workspace: string; change?: Partial<RunOptions> }): Run {
  const options = JSON.parse(readFileSync(join(workspace, ".factory", "run.json"), "utf8")) as RunOptions & { worktree?: string };
  if (!options.workspace || options.worktree)
    throw new Error(`${options.worktree ?? workspace} started before multi-repo runs; finish it with the previous factory or start again`);
  return openDir({ ...options, ...change });
}

// A run picked up again: stages with an artifact are skipped. The stage that was cut short either resumes its Claude
// sessions (their edits stay), or starts over: each repo reset to its own head when the stage began.
export function resumeRun({ workspace, budget }: { workspace: string; budget?: number }): Run {
  const run = openRun({ workspace, change: budget == null ? {} : { budget } });
  rmSync(join(run.dir, "result.json"), { force: true });
  const { sessions, startedAt } = cutShort(run);
  if (sessions.size) {
    resumeSessions(sessions);
    line(`↻ resuming ${[...sessions.keys()].join(", ")}`);
  } else if (startedAt) {
    for (const r of run.repos.filter((r) => startedAt[r.name])) git({ args: ["reset", "-q", "--hard", startedAt[r.name]], cwd: join(run.workspace, r.name) });
    line(`↻ ${Object.entries(startedAt).map(([name, sha]) => `${name} reset to ${sha.slice(0, 7)}`).join(", ")}, where the unfinished stage began`);
  }
  return run;
}

// From events.jsonl: the last stage that started without finishing, and its Claude sessions that never ended.
function cutShort(run: Run): { sessions: Map<string, string>; startedAt?: Heads } {
  const events = readJsonl<Record<string, string> & { heads?: Heads }>({ file: join(run.dir, "events.jsonl") });
  const lastStart = events.findLastIndex((e) => e.type === "stage" && e.status === "start");
  if (lastStart < 0) return { sessions: new Map() };
  const after = events.slice(lastStart + 1);
  if (after.some((e) => e.type === "stage" && e.status === "done")) return { sessions: new Map() };
  const sessions = new Map<string, string>();
  for (const e of after) {
    if (e.type === "session") sessions.set(e.label, e.sessionId);
    if (e.type === "session-end") sessions.delete(e.label);
  }
  return { sessions, startedAt: events[lastStart].heads };
}

// The decisions every phase of a plan file shares: FACTORY_HOME/plans/<name>-<hash of its path>/, whichever repos
// its phases touch. A prompt has no plan: FACTORY_HOME/prompts/<slug>/. plan.json keeps the plan's path, which the
// hash can't give back. A store created before this lived in a repo's .factory/plans/<same>/: its first use here
// copies that, never over anything, and leaves it in place.
export function planStore({ input, slug, repos }: Pick<RunOptions, "input" | "slug"> & { repos: Pick<Repo, "host">[] }): string {
  if (!existsSync(input)) {
    const dir = join(factoryHome(), "prompts", slug);
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  const path = realpathSync(input);
  const name = `${basename(path, extname(path))}-${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
  const dir = join(factoryHome(), "plans", name);
  if (!existsSync(dir))
    for (const legacy of repos.map((r) => join(r.host, ".factory", "plans", name)).filter(existsSync))
      cpSync(legacy, dir, { recursive: true, force: false });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.json"), `${JSON.stringify({ path })}\n`);
  return dir;
}

// <store>/repos.json: the plan's repos, in order, and per phase the branch it left in each repo it changed. A
// later phase defaults to those repos, each based on the branch the latest phase left in it.
export type ReposFile = { repos: string[]; phases: Record<string, Record<string, string>> };

export function readRepos({ store }: { store: string }): ReposFile & { previous: Record<string, string> } {
  const file = join(store, "repos.json");
  const saved: ReposFile = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as ReposFile) : { repos: [], phases: {} };
  return { ...saved, previous: Object.assign({}, ...Object.values(saved.phases)) as Record<string, string> };
}

// `branches`: the repos this phase changed, with its branch in each; none yet when the run starts.
export function saveRepos({ run, branches = {} }: { run: Run; branches?: Record<string, string> }): void {
  withLock({ dir: run.store, fn: () => {
    const { repos, phases } = readRepos(run);
    const file = join(run.store, "repos.json");
    const value: ReposFile = { repos: [...new Set([...run.repos.map((r) => r.name), ...repos])], phases: { ...phases, [run.slug]: branches } };
    writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
  } });
}

function openDir(options: RunOptions): Run {
  const dir = join(options.workspace, ".factory");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), `${JSON.stringify({ ...options, pid: process.pid }, null, 2)}\n`);
  attach(join(dir, "events.jsonl"));
  return { ...options, dir, store: options.store ?? dir, replan: null };
}

export function writeJson({ run, name, value }: { run: Run; name: string; value: unknown }): void {
  writeFileSync(join(run.dir, name), `${JSON.stringify(value, null, 2)}\n`);
  owned({ file: join(run.dir, name) });
}

export function readPhase(run: Run): Phase {
  return JSON.parse(readFileSync(join(run.dir, "phase.json"), "utf8")) as Phase;
}

// The design note I approved in preflight.
export function readDesign(run: Run): Design {
  return Design.parse((JSON.parse(readFileSync(join(run.dir, "preflight.json"), "utf8")) as { design: unknown }).design);
}

// The plan's decisions, then this run's steer messages, as markdown. Prompts get the active ones, the page every
// one, the PR body only this run's.
export function decisionsText({ run, which = "active" }: { run: Pick<Run, "dir" | "store" | "slug">; which?: "active" | "all" | "mine" }): string {
  const keep = { active: (d: Recorded) => !d.supersededBy, all: () => true, mine: (d: Recorded) => (d.phase ?? run.slug) === run.slug }[which];
  const steers = join(run.dir, "steer.md");
  return [...readDecisions(run).filter(keep).map((d) => entryText({ d, slug: run.slug })), ...(existsSync(steers) ? [readFileSync(steers, "utf8").trim()] : [])].join("\n\n");
}

function entryText({ d, slug }: { d: Recorded; slug: string }): string {
  return [
    `## ${d.id} · ${d.question}`,
    `- answer: ${d.answer}`,
    `- by: ${d.by}${d.blocking ? " (blocking)" : ""}`,
    ...(d.phase && d.phase !== slug ? [`- from phase: ${d.phase}`] : []),
    ...(d.body ? [`- about:\n${d.body}`] : []),
    ...(d.why ? [`- why: ${d.why}`] : []),
    ...(d.ruled_out ? [`- ruled out: ${d.ruled_out}`] : []),
    ...(d.files?.length ? [`- files: ${d.files.join(", ")}`] : []),
    ...(d.supersedes ? [`- supersedes: ${d.supersedes}`] : []),
    ...(d.supersededBy ? [`- superseded by: ${d.supersededBy}`] : []),
    ...(d.checked.length ? [`- checked: ${d.checked.join("; ")}`] : []),
    `- proposed default: ${d.default}`,
  ].join("\n");
}

// One check a stage's output must pass, with what it saw: a green check says what it verified.
export type Checked = { check: string; ok: boolean; note: string };

// One stage of the flow. Its artifact, .factory/<name>[-<round>].json, is the checkpoint: present and
// valid → the stage ran to the end before, and its artifact is returned without running it again.
// Otherwise fn runs, then `checks` verify what it produced (an agent proposes, code disposes): any
// red → the stage fails and writes no artifact. Timed in log.jsonl either way.
/**
 * Written whole, then renamed: a crash mid-write leaves the old file or none, never half an artifact.
 */
export async function stage<T>({ run, name, round, schema, fn, checks }: {
  run: Run; name: string; round?: number; schema: z.ZodType<T>; fn: () => Promise<T>; checks?: (value: T) => Checked[];
}): Promise<T> {
  const artifact = `${name}${round == null ? "" : `-${round}`}.json`;
  const label = `${name}${round == null ? "" : ` (round ${round})`}`;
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
  event({ type: "stage", stage: name, round, artifact, status: "start", heads: heads({ run }) });
  busy({ stage: label });
  Object.assign(scope, { stage: name, round });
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
  const { actions: _actions, ...asked } = question;
  const decision: Decision = !question.blocking
    ? { ...asked, answer: question.default, by: "agent" }
    : run.yes
      ? { ...asked, answer: question.default, by: "auto" }
      : { ...asked, answer: (await prompt({ run, question })) || question.default, by: "me" };
  record({ run, decision });
  return decision;
}

// Ids are p<k>.d<n>: k is the run's place among the plan's phases by first entry, n its own count. Phases of
// one plan may run at once: the store's lock holds from reading the ids to appending, so no two get one id.
export function record({ run, decision }: { run: Run; decision: Decision }): string {
  return withLock({ dir: run.store, fn: () => {
    const all = readDecisions(run);
    const phases = [...new Set(all.flatMap((d) => (d.phase ? [d.phase] : [])))];
    const k = (phases.includes(run.slug) ? phases.indexOf(run.slug) : phases.length) + 1;
    const id = `p${k}.d${all.filter((d) => d.phase === run.slug).length + 1}`;
    const store = join(run.store, "questions.jsonl");
    appendFileSync(store, `${JSON.stringify({ id, phase: run.slug, ...decision })}\n`);
    owned({ file: store });
    return id;
  } });
}

// <dir>/.lock, a directory: mkdir either makes it or fails, atomically, across processes. Taken by retrying; one
// older than STALE_MS was left by a run that died holding it.
const STALE_MS = 30_000;
function withLock<T>({ dir, fn }: { dir: string; fn: () => T }): T {
  const lock = join(dir, ".lock");
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > STALE_MS) rmSync(lock, { recursive: true, force: true });
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.random() * 20);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// Every decision in order, each with its id and, once retired, the id that retired it.
export function readDecisions(run: Pick<Run, "store">): Recorded[] {
  const all = readJsonl<Decision & { id?: string; phase?: string }>({ file: join(run.store, "questions.jsonl") }).map((d, i): Recorded => ({ ...d, id: d.id ?? `d${i + 1}` }));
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

// A proposal I accept with enter or answer with what to change; "" = accepted. --yes accepts.
async function propose({ run, title, body }: { run: Run; title: string; body: string }): Promise<string> {
  if (run.yes) return "";
  const pending = { kind: "question", question: title, body, checked: [], default: "approve", actions: { choices: [{ label: "Approve", value: "" }], steer: "What to change" } };
  return (await ask({ run, pending, text: `\n── ${title} ──\n${body}\n`, question: "enter = approve, or what to change: " })).trim();
}

// The verifier's contract (contract.json) as prompt text: per criterion, the evidence verify-done will require.
export function contractText(run: Pick<Run, "dir">): string {
  const file = join(run.dir, "contract.json");
  if (!existsSync(file)) return "None yet.";
  const { clauses } = JSON.parse(readFileSync(file, "utf8")) as Contract;
  return clauses.map((c, i) => [`${i + 1}. ${c.criterion}`, ...c.requires.map((r) => `   - ${r}`)].join("\n")).join("\n");
}

export function designText(design: Design): string {
  return [
    `Approach: ${design.approach}`,
    "",
    "Non-goals:",
    ...design.nonGoals.map((n) => `- ${n}`),
    "",
    "Acceptance criteria:",
    ...design.acceptance.flatMap((a, i) => [
      `${i + 1}. ${a.criterion}`,
      `   tests: ${a.tests.map((t) => `${t.file} › ${t.name}`).join("; ")}`,
      `   evidence (${a.evidence.kind}): ${a.evidence.what}`,
    ]),
    "",
    `Done: ${design.done}`,
  ].join("\n");
}

// Text for the terminal, wrapped at its width (at most 100 columns), each line indented; line breaks in the text
// are kept, and a list item's wrapped lines hang under its text.
function wrap({ text, indent }: { text: string; indent: string }): string {
  const width = Math.min(process.stdout.columns || 100, 100) - indent.length;
  return text.split("\n").map((para) => {
    const hang = " ".repeat(/^\s*(?:[-*•]|\(?\w\)|\d+\.)\s+/.exec(para)?.[0].length ?? 0);
    const lines: string[] = [];
    let current = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (current && current.length + 1 + word.length > width) {
        lines.push(current);
        current = hang + word;
      } else current = current ? `${current} ${word}` : word;
    }
    lines.push(current);
    return lines.map((l) => `${indent}${l}`.trimEnd()).join("\n");
  }).join("\n");
}

async function prompt({ run, question }: { run: Run; question: Question }): Promise<string> {
  return (await ask({ run, pending: { kind: "question", ...question }, text: `\n${questionText(question)}\n`, question: "   › " })).trim();
}

// A question as the terminal shows it: the question, its context and options, what was checked, the default.
export function questionText(question: Question): string {
  const { actions } = question;
  const options = actions ? [...actions.choices.map((c) => `${c.label}: ${c.value || "enter"}`), actions.steer].join(" · ") : "";
  return [
    `❓ ${wrap({ text: question.question, indent: "   " }).trimStart()}`,
    question.body && wrap({ text: question.body, indent: "   " }),
    options && wrap({ text: options, indent: "   " }),
    question.checked.length && `   Checked:\n${question.checked.map((c) => wrap({ text: `- ${c}`, indent: "   " })).join("\n")}`,
    `   If you just press enter:\n${wrap({ text: question.default, indent: "     " })}`,
  ].filter(Boolean).join("\n\n");
}

// Waits on me in two places at once: the terminal, and .factory/pending/<id>.json for the page, which
// answers by writing .factory/answers/<id>.json. The first answer wins; the other side stops waiting.
// The spinner stops meanwhile, so the prompt stays the terminal's last line (`just wait` reads it).
/**
 * aborted, or stdin closed: the page answers
 */
async function ask({ run, pending, text, question }: { run: Run; pending: Record<string, unknown>; text: string; question: string }): Promise<string> {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const pendingFile = join(run.dir, "pending", `${id}.json`);
  const answerFile = join(run.dir, "answers", `${id}.json`);
  mkdirSync(dirname(pendingFile), { recursive: true });
  writeFileSync(pendingFile, JSON.stringify({ id, ...pending }));
  waiting(true);
  const resume = idle();
  console.log(text);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const terminal = new AbortController();
  let poll: NodeJS.Timeout | undefined;
  const reply = await new Promise<string>((resolve) => {
    rl.question(question, { signal: terminal.signal }).then(resolve, () => {});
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
  waiting(false);
  resume();
  return reply;
}

// Messages the page sends the agents, .factory/steer/<id>.json. Each one delivered or queued also goes into
// steer.md, which decisionsText appends, so later agents of this phase and a resumed run know it. Later phases do
// not: an agent that wants one kept records it with `decide`.
export function watchSteering(run: Run): void {
  const dir = join(run.dir, "steer");
  setInterval(() => {
    if (!existsSync(dir)) return;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
      const { message, to } = JSON.parse(readFileSync(join(dir, f), "utf8")) as { message: string; to: string };
      rmSync(join(dir, f));
      const got = steer({ message, to });
      const lost = !got.length && to !== "all";
      if (!lost) {
        appendFileSync(join(run.dir, "steer.md"), `\n> **Steer from me** (to ${to}): ${message.replace(/\n/g, "\n> ")}\n`);
        owned({ file: join(run.dir, "steer.md") });
      }
      line(`✉ from the page → ${got.join(", ") || (lost ? `${to} ended, not delivered` : "queued for the next agent")}: ${message}`);
      event({ type: "steer", message, to, delivered: got });
    }
  }, 1000).unref();
}

const questionShape = {
  question: z.string().describe("The question alone, one or two sentences"),
  body: z.string().optional().describe("What the operator needs to answer it: the context; a blank line; each option on its own line as '(a) ...'; a blank line; your recommendation"),
  checked: z.array(z.string()).describe("What you read before asking: plan sections, files, ADRs, docs"),
  default: z.string().describe("What you will do if nobody answers, and why"),
  blocking: z.boolean().describe("true when the answer changes behavior, scope, data or acceptance criteria, or your default departs from the plan"),
};
export const questionSchema = z.object(questionShape);

// The tools agents get to settle things. implement: ask, propose_acceptance, replan, decide, decisions,
// decisions_all. fix: decide, decisions, decisions_all, and conflict when it is given somewhere to put them.
// preflight: ask, propose_design, decisions, decisions_all; `preflight` gets the questions asked and the approved design.
/**
 * neither has a decide tool
 */
export function runTools({ run, by, conflicts, preflight, rules }: {
  run: Run; by: "implement" | "fix" | "preflight" | "review-rules" | "local-stack"; conflicts?: Conflict[]; preflight?: { asked: number; design?: Design }; rules?: { approved?: { rules: Rules; review: string } };
}) {
  const ask = tool(
    "ask",
    "Ask the operator a question you could not answer from the plan, code, ADRs or docs. Non-blocking questions return your default immediately.",
    questionShape,
    async (question) => {
      if (preflight) preflight.asked++;
      return text((await answer({ run, question })).answer);
    },
  );
  const proposeDesign = tool(
    "propose_design",
    "Show the operator your design note. Returns approved, or what to change: revise the note and call this again.",
    Design.shape,
    async (design) => {
      const reply = await propose({ run, title: "Design for this phase: approve, or say what to change", body: designText(design) });
      record({ run, decision: { question: "Approve the design note?", checked: [], default: "approve", blocking: true, answer: reply || "approved", by: run.yes ? "auto" : "me" } });
      if (reply) return text(`Not approved. The operator says: ${reply}\nRevise the note and call propose_design again.`);
      if (preflight) preflight.design = design;
      return text("Approved. Return answered and end your turn.");
    },
  );
  const note = tool(
    "note",
    "Tell the operator, in one line, something you found: a sensitive area, a candidate rule and its files, a gap. They watch these while you read.",
    { text: z.string() },
    async ({ text: said }) => {
      line(`  ● ${said}`);
      return text("Shown.");
    },
  );
  const proposeRules = tool(
    "propose_rules",
    `Show the operator the review rules (${RULES_PATH}) and REVIEW.md together. Returns approved, or what to change: revise and call this again.`,
    { rules: Rules, review: z.string().describe(`The full ${REVIEW_PATH}: per area, what reviewers watch for and what you found`) },
    async ({ rules: drafted, review: prose }) => {
      const review = prose.includes(`@${RULES_PATH}`) ? prose : `${prose.trimEnd()}\n\n@${RULES_PATH}\n`;
      const reply = await propose({ run, title: "Review rules and REVIEW.md for this repo: approve, or say what to change", body: `${REVIEW_PATH}:\n\n${review}\n\n${RULES_PATH}:\n\n${toYaml(drafted)}` });
      record({ run, decision: { question: "Approve the review rules and REVIEW.md?", checked: [], default: "approve", blocking: true, answer: reply || "approved", by: "me" } });
      if (reply) return text(`Not approved. The operator says: ${reply}\nRevise and call propose_rules again.`);
      if (rules) rules.approved = { rules: drafted, review };
      return text("Approved. End your turn.");
    },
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
      return text(record({ run, decision: { ...choice, ...(supersedes ? { supersedes } : {}), checked: [], default: choice.answer, blocking: false, by: by === "review-rules" || by === "local-stack" ? "agent" : by } }));
    },
  );
  const decisions = tool(
    "decisions",
    "The active decisions that touch these files or mention these words. Call it before changing code someone chose on purpose.",
    { files: z.array(z.string()).optional(), query: z.string().optional().describe("Words to look for in the question, answer and why") },
    async ({ files, query }) => text(JSON.stringify(relevant({ run, files, query }), null, 2)),
  );
  const decisionsAll = tool("decisions_all", "Every decision of this plan, superseded ones included.", {}, async () => text(JSON.stringify(readDecisions(run), null, 2)));
  const conflict = tool(
    "conflict",
    "A finding you did not apply because doing so would undo a recorded decision. Skip the finding; tiebreak settles which stands.",
    { finding: z.number().int().describe("The finding's [n]"), decision: z.string().describe("The decision's id"), why: z.string().describe("How the finding contradicts it") },
    async (entry) => {
      conflicts?.push(entry);
      return text("Recorded. Skip this finding and go on with the rest.");
    },
  );
  const tools = {
    implement: [ask, proposeAcceptance, replan, decide, decisions, decisionsAll],
    fix: [decide, decisions, decisionsAll, ...(conflicts ? [conflict] : [])],
    preflight: [ask, proposeDesign, decisions, decisionsAll],
    "review-rules": [ask, note, proposeRules],
    "local-stack": [ask, note],
  }[by];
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
