// A diagnosis context: ordered log lines, each with its original line number
// when known, and gaps where lines were left out. The model and the scorer
// see the same lines; only the model's copy carries line numbers.

import type { PreparedLog } from "./types.ts";

export type ContextItem =
  | { kind: "line"; n?: number; text: string }
  | { kind: "gap"; count: number };

export type LogContext = {
  items: ContextItem[];
  totalLines?: number; // lines in the original log, when known
};

export function gapLine(count: number): string {
  return `... ${count} lines omitted ...`;
}

// The log as the model reads it: "<line number>| <text>" per line, and a gap
// line per gap. A line with no number is shown as "| <text>" and cannot be
// cited.
export function modelText(ctx: LogContext): string {
  return ctx.items
    .map((it) => (it.kind === "gap" ? gapLine(it.count) : it.n === undefined ? `| ${it.text}` : `${it.n}| ${it.text}`))
    .join("\n");
}

// The same lines and gaps without number prefixes: what a scorer checks
// quotes against.
export function scorerText(ctx: LogContext): string {
  return ctx.items.map((it) => (it.kind === "gap" ? gapLine(it.count) : it.text)).join("\n");
}

// The numbered lines the model saw, by line number.
export function shownLines(ctx: LogContext): Map<number, string> {
  const shown = new Map<number, string>();
  for (const it of ctx.items) {
    if (it.kind === "line" && it.n !== undefined) shown.set(it.n, it.text);
  }
  return shown;
}

export type ContextStats = { lines_shown: number; gaps: number; lines_omitted: number; model_chars: number; scorer_chars: number };

export function contextStats(ctx: LogContext): ContextStats {
  let shown = 0;
  let gaps = 0;
  let omitted = 0;
  for (const it of ctx.items) {
    if (it.kind === "line") shown++;
    else {
      gaps++;
      omitted += it.count;
    }
  }
  return { lines_shown: shown, gaps, lines_omitted: omitted, model_chars: modelText(ctx).length, scorer_chars: scorerText(ctx).length };
}

// The selected lines of a prepared log, with a gap for each run of lines not
// selected. Throws when the prepared log is not well formed.
export function fromPrepared(p: PreparedLog): LogContext {
  if (!Number.isInteger(p.line_count) || p.line_count < 0 || !Array.isArray(p.lines) || p.lines.length !== p.line_count) {
    throw new Error("prepared log: line_count does not match its lines");
  }
  const items: ContextItem[] = [];
  let gap = 0;
  p.lines.forEach((l, i) => {
    if (l.n !== i + 1) throw new Error(`prepared log: entry ${i} has number ${l.n}`);
    if (!l.selected) {
      gap++;
      return;
    }
    if (typeof l.text !== "string") throw new Error(`prepared log: selected line ${l.n} has no text`);
    if (gap > 0) items.push({ kind: "gap", count: gap });
    gap = 0;
    items.push({ kind: "line", n: l.n, text: l.text });
  });
  if (gap > 0) items.push({ kind: "gap", count: gap });
  return { items, totalLines: p.line_count };
}
