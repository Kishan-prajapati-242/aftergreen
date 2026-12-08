// A received job log as numbered, cleaned lines, and the inspection markers
// each line matches, for the hosted build's evidence view. The rules are the
// collector's, ported:
//  - numbering: contracts/bundle-v1.md section 4 (collector/logbundle,
//    splitLines): split on LF; a CR directly before an LF is dropped; a final
//    LF starts no line; an empty log has no lines. A line's number never
//    changes.
//  - cleaning: collector/logbundle cleanLine: malformed UTF-8 becomes U+FFFD,
//    a byte-order mark at the start of line 1 is dropped, ECMA-48 escape
//    sequences are removed, and so is every other control character except
//    tab. One difference: the browser's decoder writes one U+FFFD for each
//    malformed sequence, where the collector writes one for a run of them.
//  - markers: contracts/inspection-v0.md section 3 (collector/markers),
//    matched on the cleaned text. There is no redaction here, unlike a
//    bundle's text.
// For display only, a character that is invisible or changes the direction
// of the text around it is shown as its code point, apart from the text
// around it (displayParts), so that a log cannot pass off its own text as
// one.
//
// A marker says that a line's text has a shape, such as "##[error]" or
// "exit code 1". It does not say why the job failed.

export type ErrorMarker = "gha_error" | "npm_error" | "go_test_fail" | "pytest_failed" | "python_traceback" | "go_panic" | "error_line" | "timeout" | "failed_count";
export const ERROR_MARKERS: readonly ErrorMarker[] = ["gha_error", "npm_error", "go_test_fail", "pytest_failed", "python_traceback", "go_panic", "error_line", "timeout", "failed_count"];

export type LogLine = {
  // 1-based, as bundle-v1 numbers lines.
  n: number;
  // The leading GitHub Actions timestamp, if the line starts with one.
  timestamp: string | null;
  // The cleaned text without that timestamp.
  body: string;
  markers: ErrorMarker[];
  exitCode: number | null;
  stepHeader: boolean;
};

// The received bytes, split into the lines bundle-v1 numbers.
export function splitLines(bytes: Uint8Array): string[] {
  // ignoreBOM: the mark stays, so that cleanLine drops it as the collector
  // does, from line 1 only.
  const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes);
  if (text.length === 0) return [];
  const parts = text.split("\n");
  const endsWithLF = parts[parts.length - 1] === "";
  if (endsWithLF) parts.pop();
  for (let i = 0; i < parts.length; i++) {
    if ((i < parts.length - 1 || endsWithLF) && parts[i].endsWith("\r")) parts[i] = parts[i].slice(0, -1);
  }
  return parts;
}

const ESC = 0x1b;
const BEL = 0x07;
const ST = 0x9c;
const CSI = 0x9b;
// OSC, DCS, SOS, PM and APC as single C1 characters.
const STRING_STARTS = new Set([0x9d, 0x90, 0x98, 0x9e, 0x9f]);
// The second character of ESC ] (OSC), ESC P (DCS), ESC X (SOS), ESC ^ (PM)
// and ESC _ (APC).
const ESC_STRING_STARTS = new Set([0x5d, 0x50, 0x58, 0x5e, 0x5f]);

function isControl(cp: number): boolean {
  return (cp < 0x20 && cp !== 0x09) || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f);
}

// The index of a CSI sequence's final character, its parameters starting at
// i, or the last index if it never ends.
function skipCSI(cps: number[], i: number): number {
  for (; i < cps.length; i++) {
    const c = cps[i];
    if (c >= 0x40 && c <= 0x7e) return i;
    // Not a CSI character: the sequence ends before it, and it is kept.
    if (c < 0x20 || c > 0x7e) return i - 1;
  }
  return cps.length - 1;
}

// The index of a control string's terminator (BEL, ESC \ or ST), its body
// starting at i, or the last index if it never ends.
function skipString(cps: number[], i: number): number {
  for (; i < cps.length; i++) {
    if (cps[i] === BEL || cps[i] === ST) return i;
    if (cps[i] === ESC && i + 1 < cps.length && cps[i + 1] === 0x5c) return i + 1;
  }
  return cps.length - 1;
}

export function stripEscapes(s: string): string {
  let found = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === ESC || c === CSI || STRING_STARTS.has(c)) {
      found = true;
      break;
    }
  }
  if (!found) return s;
  const cps = Array.from(s, (ch) => ch.codePointAt(0) ?? 0);
  let out = "";
  for (let i = 0; i < cps.length; i++) {
    const c = cps[i];
    if (c === ESC && i + 1 < cps.length && cps[i + 1] === 0x5b) i = skipCSI(cps, i + 2);
    else if (c === CSI) i = skipCSI(cps, i + 1);
    else if (c === ESC && i + 1 < cps.length && ESC_STRING_STARTS.has(cps[i + 1])) i = skipString(cps, i + 2);
    else if (STRING_STARTS.has(c)) i = skipString(cps, i + 1);
    else if (c === ESC) {
      let j = i + 1;
      while (j < cps.length && cps[j] >= 0x20 && cps[j] <= 0x2f) j++;
      // A final character ends the sequence; a lone ESC is dropped and the
      // next character kept.
      i = j < cps.length && cps[j] >= 0x30 && cps[j] <= 0x7e ? j : j - 1;
    } else out += String.fromCodePoint(c);
  }
  return out;
}

export function cleanLine(s: string, first: boolean): string {
  const text = stripEscapes(first && s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
  let clean = true;
  for (let i = 0; i < text.length; i++) {
    if (isControl(text.charCodeAt(i))) {
      clean = false;
      break;
    }
  }
  if (clean) return text;
  let out = "";
  for (const ch of text) if (!isControl(ch.codePointAt(0) ?? 0)) out += ch;
  return out;
}

// Format characters (bidirectional controls among them), line and
// paragraph separators, and every other character Unicode says to show as
// nothing: fillers, variation selectors, the combining grapheme joiner, tags.
const INVISIBLE = /[\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

export type DisplayPart = { text: string } | { codePoint: string };

// For display: the text, with each invisible or direction-changing
// character as its code point (U+XXXX) in a part of its own.
export function displayParts(s: string): DisplayPart[] {
  const parts: DisplayPart[] = [];
  let run = "";
  for (const ch of s) {
    if (INVISIBLE.test(ch)) {
      if (run) parts.push({ text: run });
      run = "";
      parts.push({ codePoint: `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}` });
    } else run += ch;
  }
  if (run) parts.push({ text: run });
  return parts;
}

const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z /;
const ERROR_LINE = /^[A-Za-z]*Error: /;
const TIMEOUT = /(?:^|[^A-Za-z0-9_])(?:TimeoutError|Timed out|timed out)(?:[^A-Za-z0-9_]|$)/;
const FAILED_COUNT = /(?:^|[^A-Za-z0-9_])[1-9][0-9]* failed(?:[^A-Za-z0-9_]|$)/;
const EXIT = /Process completed with exit code ([1-9][0-9]{0,9})(?:[^0-9]|$)/;

export function errorMarkers(body: string): ErrorMarker[] {
  const un = body.replace(/^[ \t]+/, "");
  const out: ErrorMarker[] = [];
  const add = (ok: boolean, name: ErrorMarker) => {
    if (ok) out.push(name);
  };
  add(body.includes("##[error]"), "gha_error");
  add(body.startsWith("npm ERR!") || body === "npm error" || body.startsWith("npm error "), "npm_error");
  add(un.startsWith("--- FAIL: ") || body === "FAIL" || body.startsWith("FAIL ") || body.startsWith("FAIL\t"), "go_test_fail");
  add(body.startsWith("FAILED "), "pytest_failed");
  add(un.startsWith("Traceback (most recent call last):"), "python_traceback");
  add(body.startsWith("panic: "), "go_panic");
  add(ERROR_LINE.test(un), "error_line");
  add(TIMEOUT.test(body), "timeout");
  add(FAILED_COUNT.test(body), "failed_count");
  return out;
}

export function exitCode(body: string): number | null {
  const m = EXIT.exec(body);
  return m ? Number(m[1]) : null;
}

// Every line of the log, numbered, cleaned and matched.
export function readLog(bytes: Uint8Array): LogLine[] {
  return splitLines(bytes).map((raw, i) => {
    const text = cleanLine(raw, i === 0);
    const stamp = TIMESTAMP.exec(text);
    const body = stamp ? text.slice(stamp[0].length) : text;
    return {
      n: i + 1,
      timestamp: stamp ? stamp[0].trimEnd() : null,
      body,
      markers: errorMarkers(body),
      exitCode: exitCode(body),
      stepHeader: body.startsWith("##[group]Run "),
    };
  });
}

export type MarkerSummary = { marker: ErrorMarker | "nonzero_exit" | "step_header"; count: number; lines: number[] };

// For each kind of observation, how many lines show it and the first few of
// them, in the inspection's order.
export function summarize(lines: LogLine[], firstLines = 5): MarkerSummary[] {
  const kinds: MarkerSummary["marker"][] = [...ERROR_MARKERS, "nonzero_exit", "step_header"];
  const out = new Map<MarkerSummary["marker"], MarkerSummary>(kinds.map((k) => [k, { marker: k, count: 0, lines: [] }]));
  const note = (k: MarkerSummary["marker"], n: number) => {
    const s = out.get(k);
    if (!s) return;
    s.count++;
    if (s.lines.length < firstLines) s.lines.push(n);
  };
  for (const l of lines) {
    for (const m of l.markers) note(m, l.n);
    if (l.exitCode !== null) note("nonzero_exit", l.n);
    if (l.stepHeader) note("step_header", l.n);
  }
  return kinds.map((k) => out.get(k) as MarkerSummary).filter((s) => s.count > 0);
}
