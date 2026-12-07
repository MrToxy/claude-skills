import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

// The run's terminal ledger: every event is a timestamped line. On a TTY a spinner line under them
// names what is running and when it last showed a sign of life, so a quiet stage reads as busy, not stuck.
// Every line and event also goes to .factory/events.jsonl once attached, for the progress page.
const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const tty = Boolean(process.stdout.isTTY);

let stage = "";
let since = Date.now();
let detail = "";
let updatedAt = Date.now();
let frame = 0;
let timer: NodeJS.Timeout | undefined;
let eventsFile = "";

export function attach(file: string): void {
  eventsFile = file;
}

// The stage running now, stamped on every agent event so the page can total each stage's agents.
export const scope: { stage?: string; round?: number } = {};

// One agent call's full record, .factory/trace/<id>.jsonl: its prompt, each tool call with input and output, its
// usage. Read only by the page, on demand; events.jsonl gets the call's summary.
const TRACE_LIMIT = 20_000;
export function trace(id: string, value: Record<string, unknown>): void {
  if (!eventsFile) return;
  const dir = join(dirname(eventsFile), "trace");
  mkdirSync(dir, { recursive: true });
  const cut = (v: unknown) => {
    const text = typeof v === "string" ? v : JSON.stringify(v ?? null);
    return text.length > TRACE_LIMIT ? `${text.slice(0, TRACE_LIMIT)}… (${text.length - TRACE_LIMIT} more chars)` : text;
  };
  const record = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ["text", "input", "output"].includes(k) ? cut(v) : v]));
  appendFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify({ t: new Date().toISOString(), ...record })}\n`);
}

// Time spent waiting on my answers, which the time budget doesn't count. Asks can overlap: it runs while any is open.
let asking = 0;
let askedAt = 0;
let waitedMs = 0;

export function waiting(on: boolean): void {
  if (on && asking++ === 0) askedAt = Date.now();
  if (!on && --asking === 0) waitedMs += Date.now() - askedAt;
}

export function waited(): number {
  return waitedMs + (asking ? Date.now() - askedAt : 0);
}

// A structured row for the page (stage start/end, agent sessions); the terminal sees only line().
export function event(value: Record<string, unknown>): void {
  if (eventsFile) appendFileSync(eventsFile, `${JSON.stringify({ t: new Date().toISOString(), ...value })}\n`);
}

// A permanent row: clears the spinner, prints, redraws it.
export function line(text: string): void {
  clear();
  console.log(`${clock(Date.now())} ${text}`);
  event({ type: "line", text });
  updatedAt = Date.now();
  draw();
}

// A sign of life: a new stage restarts the elapsed clock, a detail (tool, recipe, output) only replaces the last one.
export function busy({ stage: next, detail: text = "" }: { stage?: string; detail?: string }): void {
  if (next != null) {
    stage = next;
    since = Date.now();
  }
  detail = text;
  updatedAt = Date.now();
  start();
}

// Stops the spinner (a prompt, the run's end); the returned function starts it again if it was running.
export function idle(): () => void {
  const wasRunning = Boolean(timer);
  clearInterval(timer);
  timer = undefined;
  clear();
  return () => {
    if (wasRunning) start();
  };
}

// Never while a question waits: the agent's stream keeps calling busy(), and a redraw would erase the prompt line.
function start(): void {
  if (!tty || timer || asking) return;
  timer = setInterval(draw, 100);
  timer.unref();
}

/**
 * "updated" before the detail: a narrow terminal cuts the end, and the time is what tells busy from stuck.
 */
function draw(): void {
  if (!timer) return;
  frame = (frame + 1) % FRAMES.length;
  const now = Date.now();
  const head = [FRAMES[frame], stage, duration(now - since)].filter(Boolean).join(" ");
  const text = `${head} · updated ${clock(updatedAt)} (${duration(now - updatedAt)} ago)${detail ? ` › ${detail}` : ""}`;
  process.stdout.write(`\r\x1b[2K${text.slice(0, (process.stdout.columns ?? 120) - 1)}`);
}

function clear(): void {
  if (tty) process.stdout.write("\r\x1b[2K");
}

function clock(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 8);
}

function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}
