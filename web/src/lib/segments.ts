// segments splits one cited line into pieces for display: a log line's
// leading timestamp, the question's words that the retriever matched,
// redaction markers, and everything else. The pieces are plain strings that
// the interface renders as text, never as HTML.
//
// The rules follow the tokenizer of contracts/retrieval-v0.md section 3: the
// same timestamp and marker forms, and words as runs of letters and decimal
// digits of 2 to 64 characters. Lower-casing uses JavaScript's full mapping,
// which differs from Go's simple mapping for a few characters; that can only
// change which words are highlighted.

export type Kind = "time" | "match" | "marker" | "control" | "text";

export interface Segment {
  kind: Kind;
  text: string;
}

const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z /;
// Invisible characters that change how text reads, such as bidirectional
// overrides and zero-width marks, are their own pieces, so that they can be
// shown instead of acting on the text around them.
// Line and paragraph separators are among them: a browser breaks a line at
// them, which would draw one cited line as two. So are Unicode tag characters.
const INVISIBLE = "\\u061c\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff\\u{e0000}-\\u{e007f}";
const PIECES = new RegExp(`\\[REDACTED:[a-z0-9]+(?:-[a-z0-9]+)*\\]|[${INVISIBLE}]|[\\p{L}\\p{Nd}]+`, "gu");
const CONTROL = new RegExp(`^[${INVISIBLE}]$`, "u");

export function segments(text: string, terms: readonly string[], logLine: boolean): Segment[] {
  const out: Segment[] = [];
  const push = (kind: Kind, s: string) => {
    if (s === "") return;
    const last = out[out.length - 1];
    if (last && last.kind === kind && kind === "text") last.text += s;
    else out.push({ kind, text: s });
  };
  let rest = text;
  if (logLine) {
    const m = TIMESTAMP.exec(rest);
    if (m) {
      push("time", m[0]);
      rest = rest.slice(m[0].length);
    }
  }
  const wanted = new Set(terms);
  let at = 0;
  for (const m of rest.matchAll(PIECES)) {
    const i = m.index ?? 0;
    push("text", rest.slice(at, i));
    const piece = m[0];
    if (piece.startsWith("[REDACTED:")) push("marker", piece);
    else if (CONTROL.test(piece)) push("control", piece);
    else {
      const n = [...piece].length;
      push(n >= 2 && n <= 64 && wanted.has(piece.toLowerCase()) ? "match" : "text", piece);
    }
    at = i + piece.length;
  }
  push("text", rest.slice(at));
  return out;
}
