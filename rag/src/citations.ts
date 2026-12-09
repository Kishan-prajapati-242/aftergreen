// Citation checks: an evidence item is verified when every line it cites was
// shown to the model and its quote appears in those lines.

import type { Evidence } from "./types.ts";

export type DropReason = "line_not_shown" | "empty_quote" | "quote_not_in_lines";

export type DroppedEvidence = Evidence & { drop_reason: DropReason };

export type CitationCheck = { verified: Evidence[]; dropped: DroppedEvidence[] };

// Whitespace runs become one space, as LogDx-CI's quote check does.
export function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function checkCitations(evidence: Evidence[], shown: Map<number, string>): CitationCheck {
  const out: CitationCheck = { verified: [], dropped: [] };
  for (const e of evidence) {
    const reason = checkOne(e, shown);
    if (reason === null) out.verified.push(e);
    else out.dropped.push({ ...e, drop_reason: reason });
  }
  return out;
}

function checkOne(e: Evidence, shown: Map<number, string>): DropReason | null {
  const lines: string[] = [];
  for (let n = e.start_line; n <= e.end_line; n++) {
    const text = shown.get(n);
    if (text === undefined) return "line_not_shown";
    lines.push(text);
  }
  const quote = collapseWhitespace(e.quote);
  if (quote === "") return "empty_quote";
  return collapseWhitespace(lines.join("\n")).includes(quote) ? null : "quote_not_in_lines";
}
