// Context methods over a prepared log. Each method picks lines of the same
// cleaned and redacted log within the same budget, counted in each line's
// cost (Go's unit, bytes of the line's encoded object):
//   - aftergreen-tail: the last lines that fit;
//   - aftergreen-select-v1: Go's selection, as the prepared log records it;
//   - aftergreen-select-v2: failure signals with context windows (selectV2).
// A line withheld by redaction or too long has no text and is never chosen,
// so it is always part of a gap.

import { checkPrepared, fromChosen, fromPrepared, type LogContext } from "./context.ts";
import type { PreparedLine, PreparedLog } from "./types.ts";

export const METHODS = ["aftergreen-tail", "aftergreen-select-v1", "aftergreen-select-v2"] as const;
export type MethodName = (typeof METHODS)[number];

export function isMethod(s: string): s is MethodName {
  return (METHODS as readonly string[]).includes(s);
}

export function methodContext(method: MethodName, p: PreparedLog, budget: number): LogContext {
  switch (method) {
    case "aftergreen-tail":
      return selectTail(p, budget);
    case "aftergreen-select-v1":
      if (p.budget !== budget) throw new Error(`the prepared log's selection was made with budget ${p.budget}, not ${budget}`);
      return fromPrepared(p);
    case "aftergreen-select-v2":
      return selectV2(p, budget);
  }
}

type Usable = PreparedLine & { text: string; cost: number };

// The prepared log's lines, checked: each line with text has a cost.
function checkedLines(p: PreparedLog): PreparedLine[] {
  checkPrepared(p);
  for (const l of p.lines) {
    if (typeof l.text === "string" && !(Number.isInteger(l.cost) && l.cost! >= 0)) {
      throw new Error(`prepared log: line ${l.n} has text but no cost; prepare the log again`);
    }
  }
  return p.lines;
}

const usable = (l: PreparedLine): l is Usable => typeof l.text === "string";

// The last lines of the log, back from its end while they fit the budget.
// Lines with no text are skipped as gaps; the first line that does not fit
// ends the tail.
export function selectTail(p: PreparedLog, budget: number): LogContext {
  const lines = checkedLines(p);
  const kept = new Set<number>();
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!usable(l)) continue;
    if (used + l.cost > budget) break;
    used += l.cost;
    kept.add(l.n);
  }
  return fromChosen(p, (n) => kept.has(n));
}

// Signal families, in no order of importance.
export type Family = "github" | "error" | "test" | "crash" | "build" | "timeout" | "auth_network";

// Common failure-line formats, matched against a line's text after one
// leading timestamp. A line belongs to every family whose pattern it matches.
export const SIGNALS: { family: Family; re: RegExp }[] = [
  // GitHub Actions runner: an error annotation, from the runner or a problem matcher.
  { family: "github", re: /##\[error\]/ },
  // GitHub Actions runner: the step's non-zero exit.
  { family: "github", re: /Process completed with exit code [1-9]/ },

  // Compilers, linters and CLIs (gcc, clang, rustc, go, eslint): "error:"; Python and JavaScript: "TypeError:" and the like.
  { family: "error", re: /\berror:|Error:/ },
  // rustc: an error with its code, such as error[E0308].
  { family: "error", re: /\berror\[E\d+\]/ },
  // Logging frameworks, Maven, pytest and many CLIs: an ERROR level or status.
  { family: "error", re: /\bERROR\b/ },
  // TypeScript compiler: error TS2345.
  { family: "error", re: /\berror TS\d+/ },
  // Logging frameworks and runtimes: a FATAL level.
  { family: "error", re: /\bFATAL\b/ },

  // pytest, Jest, Go, Maven Surefire, ctest and others: FAIL and FAILED.
  { family: "test", re: /\bFAIL(?:ED)?\b/ },
  // go test: a failed test or package.
  { family: "test", re: /--- FAIL/ },
  // Jest: a failed test's mark.
  { family: "test", re: /✕/ },
  // Jest: the heading of a failed test's report.
  { family: "test", re: /●/ },
  // Python unittest and pytest, Node's assert: an assertion error.
  { family: "test", re: /AssertionError/ },
  // go test, JUnit, assertion libraries: expected and actual values on one line.
  { family: "test", re: /\bexpected\b.*\b(?:got|but was|actual|received)\b/i },
  // (Jest's and Vitest's "Expected:" and "Received:" lines count only as a pair: see PAIR_RE.)

  // Python: a traceback.
  { family: "crash", re: /\bTraceback\b/ },
  // Java, Kotlin, .NET, Python, JavaScript: an exception.
  { family: "crash", re: /Exception\b/ },
  // Java and Kotlin: the cause of a chained exception.
  { family: "crash", re: /Caused by:/ },
  // Go: a panic.
  { family: "crash", re: /\bpanic:/ },
  // Native code: a crash.
  { family: "crash", re: /Segmentation fault|core dumped/ },
  // Linux, shells and the runner: a killed process, often by the out-of-memory killer.
  { family: "crash", re: /\bKilled\b|exit code 137\b/ },
  // Node.js, the JVM, the kernel: out of memory.
  { family: "crash", re: /out of memory/i },

  // Ant and Gradle: the build's failure.
  { family: "build", re: /BUILD FAILED|\bFAILURE:/ },
  // npm: an error line (npm ERR! before npm 9, npm error since).
  { family: "build", re: /npm ERR!|\bnpm error\b/ },
  // Node.js and pnpm: an error code, such as ERR_PNPM_OUTDATED_LOCKFILE.
  { family: "build", re: /\bERR_[A-Z0-9_]+/ },

  // Any tool: a timeout.
  { family: "timeout", re: /timed out|\btimeout\b/i },

  // Shells, ssh, file systems and Node.js (EACCES): a permission error.
  { family: "auth_network", re: /permission denied/i },
  // HTTP: unauthorized and forbidden responses.
  { family: "auth_network", re: /\b40[13]\b|Unauthorized/ },
  // GitHub and package registries: rate limiting.
  { family: "auth_network", re: /rate limit/i },
  // Node.js and libc: a reset connection or a socket timeout.
  { family: "auth_network", re: /ECONNRESET|ETIMEDOUT/ },

  // Formats added for the tuning cases:
  // git: a fatal error, such as "fatal: detected dubious ownership in repository".
  { family: "error", re: /\bfatal:/ },
  // mypy: its summary, "Found 3 errors in 2 files".
  { family: "error", re: /\bFound [1-9]\d* errors? in \d+ files?/ },
  // Jest, Node.js and many CLIs: a process that exited with a non-zero code ("exiting with code 1").
  { family: "error", re: /\bexit(?:ed|ing)? with (?:exit )?code [1-9]/ },
  // pytest: the FAILURES and ERRORS sections and the short test summary.
  { family: "test", re: /^=+ (?:FAILURES|ERRORS|short test summary info) =+$/ },
  // Jest, pytest, cargo nextest and others: a count of failed tests or suites ("Tests: 1 failed").
  { family: "test", re: /\b[1-9]\d* failed\b/ },
  // Rust: a panic ("thread 'main' panicked at src/main.rs:2:5").
  { family: "crash", re: /\bpanicked at\b/ },
  // pre-commit: a hook that failed ("mypy........Failed").
  { family: "build", re: /\.{3,}Failed$/ },
];

// Jest and Vitest: an "Expected" or "Received" line. It is a test signal only
// when a line of the other kind is within PAIR_DISTANCE lines, as in
// "Expected: 3" followed by "Received: 4".
export const PAIR_RE = /^\s*[-+]?\s*(Expected|Received)\b/;
const PAIR_DISTANCE = 3;

const TIMESTAMP_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z /;

// A line's text after one leading timestamp, as Go's markers.Body reads it.
export function body(text: string): string {
  return text.replace(TIMESTAMP_RE, "");
}

// A step header: "##[group]Run " after an optional timestamp.
export function isStepHeader(text: string): boolean {
  return body(text).startsWith("##[group]Run ");
}

// The families one line's own text matches, pairs aside.
export function signalFamilies(text: string): Set<Family> {
  const b = body(text);
  return new Set(SIGNALS.filter((s) => s.re.test(b)).map((s) => s.family));
}

// Each line's signal families. A step header and the lines after it up to
// the next "##[endgroup]" or "##[group]" echo the step's script, inputs and
// environment, not its output, so they carry no signal. An Expected or
// Received line adds "test" when its pair is near.
export function lineFamilies(lines: PreparedLine[]): Set<Family>[] {
  const out: Set<Family>[] = [];
  const pair: (string | null)[] = [];
  let inStepGroup = false;
  for (const l of lines) {
    const b = usable(l) ? body(l.text) : null;
    if (b !== null && b.startsWith("##[group]")) inStepGroup = b.startsWith("##[group]Run ");
    else if (b !== null && b.startsWith("##[endgroup]")) inStepGroup = false;
    if (b === null || inStepGroup) {
      out.push(new Set());
      pair.push(null);
      continue;
    }
    out.push(signalFamilies(l.text!));
    pair.push(PAIR_RE.exec(b)?.[1] ?? null);
  }
  pair.forEach((kind, i) => {
    if (kind === null) return;
    for (let j = Math.max(0, i - PAIR_DISTANCE); j <= Math.min(pair.length - 1, i + PAIR_DISTANCE); j++) {
      if (pair[j] !== null && pair[j] !== kind) {
        out[i].add("test");
        return;
      }
    }
  });
  return out;
}

export type SelectV2Settings = {
  before: number; // window lines before a signal line
  after: number; // and after it
  head: number; // first lines always taken
  tail: number; // last lines always taken
  blockGap: number; // a signal line with another within this many lines before it is inside a block
};

// Chosen on the tuning cases by selection coverage.
export const SELECT_V2: SelectV2Settings = { before: 5, after: 15, head: 5, tail: 30, blockGap: 3 };

// A message with its numbers and hex runs replaced, for spotting repeats.
function messageKey(text: string): string {
  return body(text).replace(/[0-9a-f]{7,}/gi, "#").replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
}

// Failing steps: each line from a step header through a GitHub line in that
// step, the error annotation or the non-zero exit that ends it.
function failingSteps(lines: PreparedLine[], fams: Set<Family>[]): boolean[] {
  const inStep = new Array<boolean>(lines.length).fill(false);
  let header = -1;
  lines.forEach((l, i) => {
    if (usable(l) && isStepHeader(l.text)) header = i;
    if (fams[i].has("github") && header >= 0) for (let j = header; j <= i; j++) inStep[j] = true;
  });
  return inStep;
}

// Signal lines in the order selection v2 takes them, as 0-based indexes,
// by rank and, within a rank, later lines first:
//   0. GitHub annotations and the non-zero exit line;
//   1. the first and the last line of each other family;
//   2. every other signal line, ordered by three keys, the first deciding:
//      a line in a failing step before one outside; a message's first
//      occurrence before a repeat (numbers aside); a line that starts a
//      block (no signal line within blockGap lines before it) before one
//      inside a block.
export function rankSignals(lines: PreparedLine[], s: SelectV2Settings = SELECT_V2): number[] {
  const fams = lineFamilies(lines);
  const inFailingStep = failingSteps(lines, fams);
  const rank = new Map<number, number>();
  const first = new Map<Family, number>();
  const last = new Map<Family, number>();
  const seen = new Set<string>();
  let lastSignal = -Infinity;
  fams.forEach((f, i) => {
    if (f.size === 0) return;
    if (f.has("github")) rank.set(i, 0);
    else {
      const key = messageKey(lines[i].text!);
      const outside = inFailingStep[i] ? 0 : 1;
      const repeat = seen.has(key) ? 1 : 0;
      const inBlock = i - lastSignal <= s.blockGap ? 1 : 0;
      seen.add(key);
      rank.set(i, 2 + outside * 4 + repeat * 2 + inBlock);
    }
    lastSignal = i;
    for (const fam of f) {
      if (fam === "github") continue;
      if (!first.has(fam)) first.set(fam, i);
      last.set(fam, i);
    }
  });
  for (const i of [...first.values(), ...last.values()]) rank.set(i, Math.min(rank.get(i)!, 1));
  return [...rank.keys()].sort((a, b) => rank.get(a)! - rank.get(b)! || b - a);
}

// Selection v2. The first `head` and last `tail` lines come first. Then each
// signal line in rankSignals order brings, in this order, itself, the nearest
// step header at or before it, and its window of `before` lines before and
// `after` lines after, nearest first. What is left of the budget then goes to
// the tail, back from the end up to the first line that does not fit. A line
// is added when it fits in what is left of the budget, and skipped
// otherwise; a signal line that does not fit brings nothing. Lines already
// chosen cost nothing more.
export function selectV2(p: PreparedLog, budget: number, s: SelectV2Settings = SELECT_V2): LogContext {
  const lines = checkedLines(p);
  const n = lines.length;
  const chosen = new Set<number>();
  let used = 0;
  const add = (i: number): boolean => {
    if (i < 0 || i >= n) return false;
    if (chosen.has(i)) return true;
    const l = lines[i];
    if (!usable(l) || used + l.cost > budget) return false;
    chosen.add(i);
    used += l.cost;
    return true;
  };

  for (let i = 0; i < Math.min(s.head, n); i++) add(i);
  for (let i = Math.max(n - s.tail, 0); i < n; i++) add(i);

  const header: number[] = [];
  let h = -1;
  lines.forEach((l, i) => {
    if (usable(l) && isStepHeader(l.text)) h = i;
    header.push(h);
  });

  for (const i of rankSignals(lines, s)) {
    if (!add(i)) continue;
    if (header[i] >= 0) add(header[i]);
    for (let d = 1; d <= Math.max(s.before, s.after); d++) {
      if (d <= s.before) add(i - d);
      if (d <= s.after) add(i + d);
    }
  }
  for (let i = n - 1; i >= 0; i--) {
    if (chosen.has(i) || !usable(lines[i])) continue;
    if (!add(i)) break;
  }
  return fromChosen(p, (ln) => chosen.has(ln - 1));
}
