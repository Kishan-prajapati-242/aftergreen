// The retrieval view contracts v0 and v1 (contracts/retrieval-v0.md and
// retrieval-v1.md), as this prototype reads them. parseView checks a view's
// shape and bounds before any of it is shown, and refuses anything else with
// a fixed code and a pointer made only of member names these contracts define
// and array indexes, so a refusal never repeats the file's content. A v1 view
// ranks as v0 does and also names the question's function words and counts
// the matched passages that share any other word; each version has its own
// members.
//
// This is not the contract's check. Only the Go command can show that a view
// follows from its inputs (aftergreen-retrieve -check VIEW FAILED BASELINE
// SUPPLEMENT). A view opened in the browser is therefore unverified.

import { FUNCTION_WORDS } from "./functionwords.ts";

export const SCHEMA = "aftergreen.retrieval.v0";
export const SCHEMA_V1 = "aftergreen.retrieval.v1";
export const MAX_VIEW_BYTES = 4 << 20;
export const MAX_CARDS = 50;
export const PASSAGE_LINES = 8;

// Section 8's statements, in order. A view with other statements comes from
// another version of the contract, or was edited.
export const STATEMENTS = [
  "Scores rank passages by BM25 retrieval relevance to the question's words. They are not probabilities, diagnoses or causes.",
  "Log passages hold only included lines. Omitted and withheld lines are never shown or filled in, and no passage crosses one.",
  "Source passages are the supplement's text of files it records as read at each run's head commit. A run's head SHA does not prove what its job checked out.",
  "The baseline is a provisional success artifact. Nothing here shows that the two runs are comparable.",
] as const;

// Contract v1's statements: v0's four, then one about function words.
export const STATEMENTS_V1 = [
  ...STATEMENTS,
  'Function words such as "the" and "what" count in the ranking as every word does. A passage that shares only function words with the question can still be listed, but that is not evidence that it bears on the question.',
] as const;

export type Input = "failed_bundle" | "success_artifact" | "source_context";
export type Side = "failed" | "baseline";

// A supplement string: kept text, or withheld with its reason.
export type Kept = { text: string } | { withheld: "redacted" | "too_long" };

export interface Line {
  n: number;
  text: string;
  job?: Kept;
  step?: number;
  key?: Kept;
}

export interface Entry {
  section?: string;
  name?: Kept;
  path?: Kept;
  change: "added" | "removed" | "changed";
  fields?: string[];
  value?: Kept;
  version?: Kept;
  resolved?: Kept;
  integrity?: Kept;
  link?: boolean;
}

export interface Edge {
  state: string;
  reason?: string;
  lines?: number;
}

export interface Coverage {
  extent?: string;
  basis?: string;
  before?: Edge;
  after?: Edge;
  redacted_inline?: boolean;
  last_line_may_be_cut?: boolean;
  lines_complete?: boolean;
  entry_fields_only?: boolean;
}

export interface Card {
  rank: number;
  score: number;
  input: Input;
  side: Side;
  source: string;
  path?: string;
  span: { start: number; end: number };
  lines?: Line[];
  entry?: Entry;
  matched_terms: string[];
  coverage: Coverage;
}

export interface SourceRow {
  input: Input;
  side: Side;
  source: string;
  status: string;
  extent?: string;
  reason?: string;
  file_status?: string;
  passages: number;
  lines: number;
}

export interface InputDoc {
  schema: string;
  evidence_class: "simulated" | "collected_public";
  evidence_sha256: string;
  head_sha: string;
}

export interface View {
  schema: typeof SCHEMA | typeof SCHEMA_V1;
  statements: string[];
  // function_words: v1 only; always present in a v1 view.
  question: { text: string; tokens: string[]; function_words?: string[] };
  k: number;
  inputs: {
    failed: InputDoc;
    baseline: InputDoc;
    supplement: { schema: string; sha256: string; outcome: string; requests: number };
  };
  index: { tokenizer: string; passage_lines: number; k1: number; b: number; passages: number; sources: SourceRow[] };
  // content_matched: v1 only; always present in a v1 view.
  ranking: { matched: number; listed: number; content_matched?: number };
  cards: Card[];
}

export type Result = { ok: true; view: View } | { ok: false; code: RefusalCode; pointer: string };

export type RefusalCode = "too_large" | "not_json" | "not_a_view" | "statements_differ";

// Messages for each refusal: fixed text, never the file's content.
export const REFUSAL_MESSAGES: Record<RefusalCode, string> = {
  too_large: "The file is over 4 MiB, the limit of a retrieval view.",
  not_json: "The file is not JSON.",
  not_a_view: "The file is not a retrieval view this prototype can read.",
  statements_differ: "The file's statements differ from those of the contract version this prototype reads. It may come from another version, or have been edited.",
};

class Refusal {
  code: RefusalCode;
  pointer: string;
  constructor(code: RefusalCode, pointer: string) {
    this.code = code;
    this.pointer = pointer;
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
// A job log's source ID: the bundle contract's id.
const SOURCE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// A token: 2 to 64 letters or digits, counted as characters, not UTF-16
// units. Go's Unicode tables can be newer than the browser's, so a letter the
// browser does not know yet (unassigned there) is accepted too.
const TOKEN = /^[\p{L}\p{Nd}\p{Cn}]{2,64}$/u;
// The reasons the bundle and supplement contracts define, and no others: a
// reason is shown as words, so an unknown one is not read.
const OMITTED_REASONS = ["outside_selected_span", "line_too_long", "line_limit", "redacted"];
const COMPARE_REASONS = ["not_requested", "file_unavailable", "not_utf8", "too_many_lines", "invalid_json", "not_an_object", "unsupported_lockfile_version"];
// The edges section 5 gives each kind of passage, before and after it.
const LOG_BEFORE = ["start_of_log", "continues", "omitted"];
const LOG_AFTER = ["end_of_log", "not_received", "continues", "omitted"];
const FILE_BEFORE = ["start_of_file", "withheld", "continues", "not_listed"];
const FILE_AFTER = ["end_of_file", "withheld", "continues", "not_listed"];
const FILE_STATUSES = ["fetched", "missing", "not_regular", "too_large", "unsupported_encoding", "tree_truncated", "revision_unavailable", "not_fetched", "not_requested"];
const MAX_TEXT = 8192;
// Control characters, other than a tab, never appear in kept text: a line is
// split on newlines, and the producers remove terminal controls.
const CONTROLS = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/;

// Code-point order, which is the byte order of UTF-8 that the contract uses.
function before(a: string, b: string): boolean {
  const x = Array.from(a, (c) => c.codePointAt(0) ?? 0);
  const y = Array.from(b, (c) => c.codePointAt(0) ?? 0);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i];
  return x.length < y.length;
}

// sorted checks that a list of words is distinct and in byte order.
function sorted(words: string[], at: string): string[] {
  for (let i = 1; i < words.length; i++) if (!before(words[i - 1], words[i])) fail(at);
  return words;
}

const fail = (pointer: string): never => {
  throw new Refusal("not_a_view", pointer);
};

type Obj = Record<string, unknown>;

function obj(x: unknown, at: string, allowed: string[], required: string[]): Obj {
  if (typeof x !== "object" || x === null || Array.isArray(x)) fail(at);
  const o = x as Obj;
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(at);
  for (const k of required) if (!(k in o)) fail(at);
  return o;
}

function str(x: unknown, at: string, max = MAX_TEXT, pattern?: RegExp): string {
  if (typeof x !== "string" || x.length > max || CONTROLS.test(x) || (pattern && !pattern.test(x))) fail(at);
  return x as string;
}

function oneOf<T extends string>(x: unknown, at: string, values: readonly T[]): T {
  if (typeof x !== "string" || !values.includes(x as T)) fail(at);
  return x as T;
}

function int(x: unknown, at: string, min: number, max: number): number {
  if (typeof x !== "number" || !Number.isInteger(x) || x < min || x > max) fail(at);
  return x as number;
}

function bool(x: unknown, at: string): boolean {
  if (typeof x !== "boolean") fail(at);
  return x as boolean;
}

function arr(x: unknown, at: string, max: number): unknown[] {
  if (!Array.isArray(x) || x.length > max) fail(at);
  return x as unknown[];
}

function kept(x: unknown, at: string): Kept {
  if (typeof x === "string") return { text: str(x, at) };
  const o = obj(x, at, ["withheld"], ["withheld"]);
  return { withheld: oneOf(o.withheld, at, ["redacted", "too_long"] as const) };
}

function edge(x: unknown, at: string, states: string[]): Edge {
  const o = obj(x, at, ["state", "reason", "lines"], ["state"]);
  const e: Edge = { state: oneOf(o.state, at + "/state", states) };
  if (e.state === "omitted") {
    e.reason = oneOf(o.reason, at + "/reason", OMITTED_REASONS);
    e.lines = int(o.lines, at + "/lines", 1, 1e8);
  } else if ("reason" in o || "lines" in o) fail(at);
  return e;
}

function inputDoc(x: unknown, at: string, schema: string): InputDoc {
  const o = obj(x, at, ["schema", "evidence_class", "evidence_sha256", "head_sha"], ["schema", "evidence_class", "evidence_sha256", "head_sha"]);
  if (o.schema !== schema) fail(at + "/schema");
  return {
    schema,
    evidence_class: oneOf(o.evidence_class, at + "/evidence_class", ["simulated", "collected_public"] as const),
    evidence_sha256: str(o.evidence_sha256, at + "/evidence_sha256", 64, HEX64),
    head_sha: str(o.head_sha, at + "/head_sha", 40, HEX40),
  };
}

const SOURCE_KINDS = ["workflow", "manifest", "lockfile"] as const;

function sourceRow(x: unknown, at: string, want: { input: Input; side: Side; source?: string }): SourceRow {
  const o = obj(x, at, ["input", "side", "source", "status", "extent", "reason", "file_status", "passages", "lines"], ["input", "side", "source", "status", "passages", "lines"]);
  if (o.input !== want.input || o.side !== want.side || (want.source !== undefined && o.source !== want.source)) fail(at);
  const r: SourceRow = {
    input: want.input,
    side: want.side,
    source: str(o.source, at + "/source", 64, SOURCE_ID),
    status: "",
    passages: int(o.passages, at + "/passages", 0, 1e6),
    lines: int(o.lines, at + "/lines", 0, 1e8),
  };
  if (want.input === "source_context") {
    r.status = oneOf(o.status, at + "/status", ["compared", "not_compared"] as const);
    if ("reason" in o) r.reason = oneOf(o.reason, at + "/reason", COMPARE_REASONS);
    if ((r.status === "not_compared") !== (r.reason !== undefined)) fail(at);
    if ("file_status" in o) r.file_status = oneOf(o.file_status, at + "/file_status", FILE_STATUSES);
    if ("extent" in o) fail(at);
  } else {
    r.status = oneOf(o.status, at + "/status", ["present", "missing"] as const);
    if ("extent" in o) r.extent = oneOf(o.extent, at + "/extent", ["complete", "prefix", "partial"] as const);
    if ("reason" in o || "file_status" in o) fail(at);
  }
  return r;
}

function entry(x: unknown, at: string, source: string): Entry {
  const o = obj(x, at, ["section", "name", "path", "change", "fields", "value", "version", "resolved", "integrity", "link"], ["change"]);
  const e: Entry = { change: oneOf(o.change, at + "/change", ["added", "removed", "changed"] as const) };
  if (source === "manifest") {
    if ("path" in o || "fields" in o || "version" in o || "resolved" in o || "integrity" in o || "link" in o) fail(at);
    e.section = str(o.section, at + "/section", 64, /^[A-Za-z]{1,64}$/);
    e.name = kept(o.name, at + "/name");
    if ("value" in o) e.value = kept(o.value, at + "/value");
  } else {
    if ("section" in o || "name" in o || "value" in o) fail(at);
    e.path = kept(o.path, at + "/path");
    if ("fields" in o) e.fields = arr(o.fields, at + "/fields", 4).map((f, i) => oneOf(f, `${at}/fields/${i}`, ["version", "resolved", "integrity", "link"]));
    for (const k of ["version", "resolved", "integrity"] as const) if (k in o) e[k] = kept(o[k], `${at}/${k}`);
    if ("link" in o) e.link = bool(o.link, at + "/link");
  }
  return e;
}

function card(x: unknown, at: string, i: number, tokens: string[]): Card {
  const o = obj(x, at, ["rank", "score", "input", "side", "source", "path", "span", "lines", "entry", "matched_terms", "coverage"], ["rank", "score", "input", "side", "source", "span", "matched_terms", "coverage"]);
  const c: Card = {
    rank: int(o.rank, at + "/rank", i + 1, i + 1),
    score: 0,
    input: oneOf(o.input, at + "/input", ["failed_bundle", "success_artifact", "source_context"] as const),
    side: oneOf(o.side, at + "/side", ["failed", "baseline"] as const),
    source: "",
    span: { start: 0, end: 0 },
    matched_terms: [],
    coverage: {},
  };
  if (typeof o.score !== "number" || !Number.isFinite(o.score) || o.score <= 0 || o.score > 1e6) fail(at + "/score");
  c.score = o.score as number;
  if ((c.input === "failed_bundle" && c.side !== "failed") || (c.input === "success_artifact" && c.side !== "baseline")) fail(at + "/side");
  c.source = c.input === "source_context" ? oneOf(o.source, at + "/source", SOURCE_KINDS) : str(o.source, at + "/source", 64, SOURCE_ID);
  const span = obj(o.span, at + "/span", ["start", "end"], ["start", "end"]);
  c.span = { start: int(span.start, at + "/span/start", 1, 1e8), end: int(span.end, at + "/span/end", 1, 1e8) };
  if (c.span.end < c.span.start) fail(at + "/span");
  const isEntry = c.source === "manifest" || c.source === "lockfile";
  if (c.input === "source_context") c.path = str(o.path, at + "/path", 256, /^[^\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]{1,256}$/u);
  else if ("path" in o) fail(at + "/path");
  if (isEntry) {
    if ("lines" in o || c.span.end !== c.span.start) fail(at);
    c.entry = entry(o.entry, at + "/entry", c.source);
  } else {
    if ("entry" in o) fail(at + "/entry");
    const lines = arr(o.lines, at + "/lines", PASSAGE_LINES);
    if (lines.length !== c.span.end - c.span.start + 1) fail(at + "/lines");
    c.lines = lines.map((l, j) => {
      const lo = obj(l, `${at}/lines/${j}`, ["n", "text", "job", "step", "key"], ["n", "text"]);
      const line: Line = { n: int(lo.n, `${at}/lines/${j}/n`, c.span.start + j, c.span.start + j), text: str(lo.text, `${at}/lines/${j}/text`) };
      if (c.input !== "source_context" && ("job" in lo || "step" in lo || "key" in lo)) fail(`${at}/lines/${j}`);
      if ("job" in lo) line.job = kept(lo.job, `${at}/lines/${j}/job`);
      if ("step" in lo) line.step = int(lo.step, `${at}/lines/${j}/step`, 1, 1e6);
      if ("key" in lo) line.key = kept(lo.key, `${at}/lines/${j}/key`);
      return line;
    });
  }
  c.matched_terms = arr(o.matched_terms, at + "/matched_terms", 64).map((t, j) => str(t, `${at}/matched_terms/${j}`, 128));
  if (c.matched_terms.length === 0 || c.matched_terms.some((t) => !tokens.includes(t))) fail(at + "/matched_terms");
  sorted(c.matched_terms, at + "/matched_terms");
  const cov = obj(o.coverage, at + "/coverage", ["extent", "basis", "before", "after", "redacted_inline", "last_line_may_be_cut", "lines_complete", "entry_fields_only"], []);
  const cv: Coverage = {};
  if ("extent" in cov) cv.extent = oneOf(cov.extent, at + "/coverage/extent", ["complete", "prefix", "partial"] as const);
  if ("basis" in cov) cv.basis = oneOf(cov.basis, at + "/coverage/basis", ["run_head_sha"] as const);
  const isLogKind = c.input !== "source_context";
  if ("before" in cov) cv.before = edge(cov.before, at + "/coverage/before", isLogKind ? LOG_BEFORE : FILE_BEFORE);
  if ("after" in cov) cv.after = edge(cov.after, at + "/coverage/after", isLogKind ? LOG_AFTER : FILE_AFTER);
  // A start can only be line 1, and no more lines can be omitted before a
  // passage than lie before it.
  const b = cv.before;
  if (b && (b.state === "start_of_log" || b.state === "start_of_file") && c.span.start !== 1) fail(at + "/coverage/before");
  if (b && b.state !== "start_of_log" && b.state !== "start_of_file" && c.span.start === 1) fail(at + "/coverage/before");
  if (b?.state === "omitted" && (b.lines ?? 0) > c.span.start - 1) fail(at + "/coverage/before/lines");
  for (const k of ["redacted_inline", "last_line_may_be_cut", "lines_complete", "entry_fields_only"] as const) if (k in cov) cv[k] = bool(cov[k], `${at}/coverage/${k}`);
  // Each kind of passage carries the coverage section 5 gives it.
  const isLog = c.input !== "source_context";
  if (isLog && (cv.extent === undefined || cv.basis !== undefined || !cv.before || !cv.after || cv.redacted_inline === undefined || cv.last_line_may_be_cut === undefined)) fail(at + "/coverage");
  if (!isLog && cv.basis !== "run_head_sha") fail(at + "/coverage");
  if (isEntry && cv.entry_fields_only !== true) fail(at + "/coverage");
  if (c.source === "workflow" && (!cv.before || !cv.after || cv.lines_complete === undefined)) fail(at + "/coverage");
  c.coverage = cv;
  return c;
}

function check(x: unknown): View {
  const o = obj(x, "", ["schema", "statements", "question", "k", "inputs", "index", "ranking", "cards"], ["schema", "statements", "question", "k", "inputs", "index", "ranking", "cards"]);
  if (o.schema !== SCHEMA && o.schema !== SCHEMA_V1) fail("/schema");
  const v1 = o.schema === SCHEMA_V1;
  const want: readonly string[] = v1 ? STATEMENTS_V1 : STATEMENTS;
  const statements = arr(o.statements, "/statements", 8).map((s, i) => str(s, `/statements/${i}`, 1024));
  if (statements.length !== want.length || statements.some((s, i) => s !== want[i])) throw new Refusal("statements_differ", "/statements");
  const qMembers = v1 ? ["text", "tokens", "function_words"] : ["text", "tokens"];
  const q = obj(o.question, "/question", qMembers, qMembers);
  const text = str(q.text, "/question/text", 512);
  if (new TextEncoder().encode(text).length > 512 || /\p{Cc}/u.test(text)) fail("/question/text");
  const tokens = arr(q.tokens, "/question/tokens", 64).map((t, i) => str(t, `/question/tokens/${i}`, 128, TOKEN));
  if (tokens.length === 0) fail("/question/tokens");
  sorted(tokens, "/question/tokens");
  // v1: the question's function words, a subset of its tokens in byte order.
  let functionWords: string[] | undefined;
  if (v1) {
    functionWords = arr(q.function_words, "/question/function_words", 64).map((t, i) => str(t, `/question/function_words/${i}`, 128, TOKEN));
    sorted(functionWords, "/question/function_words");
    if (functionWords.some((w) => !tokens.includes(w))) fail("/question/function_words");
    // They are exactly the question's tokens on contract v1's list.
    const listed = tokens.filter((t) => FUNCTION_WORDS.has(t));
    if (listed.length !== functionWords.length || listed.some((t, i) => t !== functionWords![i])) fail("/question/function_words");
  }
  const k = int(o.k, "/k", 1, MAX_CARDS);
  const inp = obj(o.inputs, "/inputs", ["failed", "baseline", "supplement"], ["failed", "baseline", "supplement"]);
  const sup = obj(inp.supplement, "/inputs/supplement", ["schema", "sha256", "outcome", "requests"], ["schema", "sha256", "outcome", "requests"]);
  if (sup.schema !== "aftergreen.source-context.v0") fail("/inputs/supplement/schema");
  const inputs = {
    failed: inputDoc(inp.failed, "/inputs/failed", "aftergreen.bundle.v1"),
    baseline: inputDoc(inp.baseline, "/inputs/baseline", "aftergreen.success.v0"),
    supplement: {
      schema: "aftergreen.source-context.v0",
      sha256: str(sup.sha256, "/inputs/supplement/sha256", 64, HEX64),
      outcome: oneOf(sup.outcome, "/inputs/supplement/outcome", ["complete", "incomplete"] as const),
      requests: int(sup.requests, "/inputs/supplement/requests", 0, 1e4),
    },
  };
  const ix = obj(o.index, "/index", ["tokenizer", "passage_lines", "k1", "b", "passages", "sources"], ["tokenizer", "passage_lines", "k1", "b", "passages", "sources"]);
  if (ix.tokenizer !== "aftergreen.tokens.1" || ix.passage_lines !== PASSAGE_LINES || ix.k1 !== 1.2 || ix.b !== 0.75) fail("/index");
  const rows = arr(ix.sources, "/index/sources", 8);
  if (rows.length !== 8) fail("/index/sources");
  const wants: { input: Input; side: Side; source?: string }[] = [
    { input: "failed_bundle", side: "failed" },
    { input: "success_artifact", side: "baseline" },
  ];
  for (const s of SOURCE_KINDS) for (const side of ["failed", "baseline"] as const) wants.push({ input: "source_context", side, source: s });
  const sources = rows.map((r, i) => sourceRow(r, `/index/sources/${i}`, wants[i]));
  const index = { tokenizer: "aftergreen.tokens.1", passage_lines: PASSAGE_LINES, k1: 1.2, b: 0.75, passages: int(ix.passages, "/index/passages", 0, 1e6), sources };
  const rMembers = v1 ? ["matched", "listed", "content_matched"] : ["matched", "listed"];
  const rk = obj(o.ranking, "/ranking", rMembers, rMembers);
  const matched = int(rk.matched, "/ranking/matched", 0, 1e6);
  const ranking: View["ranking"] = { matched, listed: int(rk.listed, "/ranking/listed", 0, k) };
  if (v1) ranking.content_matched = int(rk.content_matched, "/ranking/content_matched", 0, matched);
  const cards = arr(o.cards, "/cards", MAX_CARDS).map((c, i) => card(c, `/cards/${i}`, i, tokens));
  if (cards.length !== ranking.listed || ranking.matched < ranking.listed || ranking.matched > index.passages) fail("/ranking");
  // The first k matched passages are listed (section 4 of both versions).
  if (ranking.listed !== Math.min(k, ranking.matched)) fail("/ranking/listed");
  for (let i = 1; i < cards.length; i++) if (cards[i].score > cards[i - 1].score) fail(`/cards/${i}/score`);
  // A card's source must be one of the view's rows, of its input and side.
  for (const [i, c] of cards.entries()) {
    if (!sources.some((r) => r.input === c.input && r.side === c.side && r.source === c.source && r.passages > 0)) fail(`/cards/${i}/source`);
  }
  // v1: content_matched counts every matched passage that shares a word other
  // than a function word, so it covers the listed ones that do, and equals
  // their number when every match is listed.
  if (v1 && functionWords) {
    const cm = ranking.content_matched!;
    const other = cards.filter((c) => c.matched_terms.some((t) => !functionWords!.includes(t))).length;
    if (other > cm || (ranking.listed === ranking.matched && other !== cm)) fail("/ranking/content_matched");
    if ((functionWords.length === 0 && cm !== ranking.matched) || (functionWords.length === tokens.length && cm !== 0)) fail("/ranking/content_matched");
    // A listed card that shares only function words is a matched passage
    // without another word, so those cards bound content_matched from above.
    if (cm > ranking.matched - (ranking.listed - other)) fail("/ranking/content_matched");
  }
  const question = v1 ? { text, tokens, function_words: functionWords } : { text, tokens };
  return { schema: v1 ? SCHEMA_V1 : SCHEMA, statements, question, k, inputs, index, ranking, cards };
}

// parseView checks a parsed value.
export function parseView(x: unknown): Result {
  try {
    return { ok: true, view: check(x) };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, code: e.code, pointer: e.pointer };
    return { ok: false, code: "not_a_view", pointer: "" };
  }
}

// parseViewText checks a file's text, given its size in bytes.
export function parseViewText(text: string, bytes: number): Result {
  if (bytes > MAX_VIEW_BYTES) return { ok: false, code: "too_large", pointer: "" };
  let x: unknown;
  try {
    x = JSON.parse(text);
  } catch {
    return { ok: false, code: "not_json", pointer: "" };
  }
  return parseView(x);
}

// keptText gives a kept string's text, or null when it was withheld.
export function keptText(k: Kept | undefined): string | null {
  if (!k) return null;
  return "text" in k ? k.text : null;
}
