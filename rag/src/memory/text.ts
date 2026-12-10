// Text for searching the failure memory: a record's document text, the query
// text of a new failure, the normalization both get, and BM25's words.

import { body, lineFamilies, selectV2 } from "../select.ts";
import type { PreparedLine, PreparedLog } from "../types.ts";
import type { RecordFields } from "./record.ts";

// A record's document text: its symptom, error line quotes, root cause and
// tools, one per line.
export function documentText(f: RecordFields): string {
  return [f.symptom, ...f.error_lines.map((e) => e.quote), f.root_cause, f.tools.join(" ")].filter((s) => s.trim() !== "").join("\n");
}

const PATH_END = String.raw`[^\s'"\x60,;:()[\]{}<>|]*`;

// Normalization rules, applied in this order.
const RULES: [RegExp, string][] = [
  // Line-number prefixes of the excerpt format ("12| ") and timestamps go first.
  [/^[ \t]*\d+\| ?/gm, ""],
  [/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})? ?/g, ""],
  [/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, ""],
  // Temporary paths, whole: /tmp, macOS /var/folders, the runner's _temp, Windows %TEMP%.
  [new RegExp(String.raw`(?:/private)?/(?:tmp|var/folders)\b${PATH_END}|/(?:home|Users)/runner/work/_temp\b${PATH_END}|[A-Za-z]:[\\/](?:Users[\\/][^\\/\s]+[\\/]AppData[\\/]Local[\\/]Temp|a[\\/]_temp)\b${PATH_END}`, "g"), "<tmp>"],
  // The runner's workspace prefix: /home/runner/work/<repo>/<repo>, then any /home/runner/work/<repo>.
  [/\/(?:home|Users)\/runner\/work\/(?!_temp\b|_actions\b|_tool\b)([^/\s'"`]+)\/\1(?![^/\s'"`])/g, "<workdir>"],
  [/[A-Za-z]:[\\/]a[\\/](?!_temp\b|_actions\b|_tool\b)([^\\/\s'"`]+)[\\/]\1(?![^\\/\s'"`])/g, "<workdir>"],
  [/\/(?:home|Users)\/runner\/work\/(?!_temp\b|_actions\b|_tool\b)[^/\s'"`]+/g, "<workdir>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  // Hex hashes: 7 or more hex digits with at least one letter and one digit, or 0x and hex digits.
  [/(?<![0-9A-Za-z])(?=[0-9a-fA-F]*[a-fA-F])(?=[0-9a-fA-F]*\d)[0-9a-fA-F]{7,}(?![0-9A-Za-z])/g, "<hex>"],
  [/\b0x[0-9a-fA-F]+\b/g, "<hex>"],
  // Durations such as 3.2s, 450 ms, 1m23s and 2 minutes.
  [/(?<![\w.])\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)(?:\s?\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|m|mins?|minutes?))*(?!\w)/g, "<dur>"],
  [/(?<![0-9A-Za-z_.])\d+(?:[.,]\d+)*(?![0-9A-Za-z_])/g, "<num>"],
];

// Text with line-number prefixes and timestamps dropped, and temporary paths,
// workspace prefixes, UUIDs, hex hashes, durations and numbers replaced by
// placeholders. Documents and queries both get it, before BM25's words are
// taken and before they are embedded.
export function normalize(text: string): string {
  return RULES.reduce((t, [re, to]) => t.replace(re, to), text);
}

// BM25's words: lower-case runs of 2 to 64 letters or digits of the
// normalized text.
export function words(text: string): string[] {
  return (normalize(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => {
    const n = [...w].length;
    return n >= 2 && n <= 64;
  });
}

export const QUERY_CHARS = 1500;
export const QUERY_LINE_CHARS = 400;
export const EXCERPT_BUDGET = 12000;

const EXIT_RE = /Process completed with exit code [1-9]/;
const ANNOTATION_RE = /##\[error\]/;

// The lines (0-based indexes) a query takes from the shown lines, in the
// order they are taken: the non-zero exit lines; the first and last of the
// other error annotations and the first and last line of each other signal
// family; then the remaining error annotations. Families are read over the
// whole log, since a step's echoed script carries no signal (lineFamilies).
export function queryLineOrder(lines: PreparedLine[], shown: Set<number>): number[] {
  const fams = lineFamilies(lines);
  const exits: number[] = [];
  const annotations: number[] = [];
  const first = new Map<string, number>();
  const last = new Map<string, number>();
  fams.forEach((f, i) => {
    if (f.size === 0 || !shown.has(lines[i].n)) return;
    const b = body(lines[i].text!);
    if (EXIT_RE.test(b)) exits.push(i);
    else if (ANNOTATION_RE.test(b)) annotations.push(i);
    for (const fam of f) {
      if (fam === "github") continue;
      if (!first.has(fam)) first.set(fam, i);
      last.set(fam, i);
    }
  });
  const ends = annotations.length ? [annotations[0], annotations[annotations.length - 1]] : [];
  return [...new Set([...exits, ...ends, ...first.values(), ...last.values(), ...annotations])];
}

// The query text of a failure, from its aftergreen-select-v2 context at the
// excerpt's budget: the lines queryLineOrder gives, each without its
// timestamp and cut to QUERY_LINE_CHARS, taken in that order while they fit
// in maxChars, skipping repeats, and written in log order. A context with no
// signal line gives its last lines instead.
export function queryText(p: PreparedLog, budget = EXCERPT_BUDGET, maxChars = QUERY_CHARS): string {
  const ctx = selectV2(p, budget);
  const shown = new Set<number>();
  for (const it of ctx.items) if (it.kind === "line" && it.n !== undefined) shown.add(it.n);
  let order = queryLineOrder(p.lines, shown);
  if (order.length === 0) order = [...shown].map((n) => n - 1).reverse();
  const text = (i: number) => [...body(p.lines[i].text!).trim()].slice(0, QUERY_LINE_CHARS).join("");
  const taken: number[] = [];
  const seen = new Set<string>();
  let used = 0;
  for (const i of order) {
    const t = text(i);
    if (t === "" || seen.has(t)) continue;
    const cost = [...t].length + (taken.length ? 1 : 0);
    if (used + cost > maxChars) continue;
    seen.add(t);
    taken.push(i);
    used += cost;
  }
  return taken
    .sort((a, b) => a - b)
    .map(text)
    .join("\n");
}
