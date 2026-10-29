import { appendFileSync } from "node:fs";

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
  if (next !== undefined) {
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

function start(): void {
  if (!tty || timer) return;
  timer = setInterval(draw, 100);
  timer.unref();
}

function draw(): void {
  if (!timer) return;
  frame = (frame + 1) % FRAMES.length;
  const now = Date.now();
  // "updated" before the detail: a narrow terminal cuts the end, and the time is what tells busy from stuck.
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
