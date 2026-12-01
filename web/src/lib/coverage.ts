// The coverage map's model. For each source of the listed cards that hold
// lines: the cards' spans and the omitted or withheld lines next to them, in
// line order, each with its description in words. That is all a view says
// about a source's lines; lines elsewhere are not described.
import type { Card } from "./view.ts";
import { reasonText, sideLabel, sourceLabel } from "./labels.ts";

export interface Part {
  kind: "card" | "gap";
  start: number;
  end: number;
  rank?: number;
  // The part in words: shown under the ruler, so nothing depends on a hover.
  text: string;
}
export interface Lane {
  key: string;
  side: "failed" | "baseline";
  label: string;
  parts: Part[];
  lo: number;
  hi: number;
  first: boolean;
  last: boolean;
}

export const lineSpan = (start: number, end: number) => (start === end ? `line ${start}` : `lines ${start}–${end}`);

export function lanes(cards: Card[]): Lane[] {
  const map = new Map<string, Lane>();
  for (const c of cards) {
    if (!c.lines) continue;
    const key = `${c.input}|${c.side}|${c.source}`;
    let lane = map.get(key);
    if (!lane) {
      lane = { key, side: c.side, label: `${sideLabel(c.side)} · ${sourceLabel(c)}`, parts: [], lo: Infinity, hi: -Infinity, first: false, last: false };
      map.set(key, lane);
    }
    lane.parts.push({ kind: "card", start: c.span.start, end: c.span.end, rank: c.rank, text: `Card ${c.rank}, ${lineSpan(c.span.start, c.span.end)}` });
    const b = c.coverage.before, a = c.coverage.after;
    const omitted = (start: number, end: number, n: number, reason?: string) =>
      lane!.parts.push({ kind: "gap", start, end, text: `${lineSpan(start, end)}: ${n} ${n === 1 ? "line" : "lines"} omitted, ${reasonText(reason)}` });
    const withheld = (n: number) => lane!.parts.push({ kind: "gap", start: n, end: n, text: `${lineSpan(n, n)}: withheld` });
    if (b?.state === "omitted" && b.lines) omitted(c.span.start - b.lines, c.span.start - 1, b.lines, b.reason);
    if (a?.state === "omitted" && a.lines) omitted(c.span.end + 1, c.span.end + a.lines, a.lines, a.reason);
    if (b?.state === "withheld") withheld(c.span.start - 1);
    if (a?.state === "withheld") withheld(c.span.end + 1);
    if (b?.state === "start_of_log" || b?.state === "start_of_file") lane.first = true;
    if (a?.state === "end_of_log" || a?.state === "end_of_file") lane.last = true;
  }
  for (const lane of map.values()) {
    // Two neighbouring cards report the gap between them once each.
    const seen = new Set<string>();
    lane.parts = lane.parts
      .filter((p) => {
        const id = `${p.kind}:${p.start}:${p.end}`;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .sort((x, y) => x.start - y.start || (x.kind === y.kind ? 0 : x.kind === "gap" ? -1 : 1));
    for (const p of lane.parts) {
      lane.lo = Math.min(lane.lo, p.start);
      lane.hi = Math.max(lane.hi, p.end);
    }
    if (lane.first) lane.lo = 1;
  }
  return [...map.values()];
}

// Where a part is drawn on its lane's ruler, in percent. A part under 0.8% of
// the ruler is widened to that, to stay visible; one at the far end is moved
// left rather than cut. The drawing is not what a reader taps.
export function place(lane: Lane, p: Part): { left: number; width: number } {
  const total = lane.hi - lane.lo + 1;
  const width = Math.min(100, Math.max(0.8, ((p.end - p.start + 1) / total) * 100));
  const left = Math.min(((p.start - lane.lo) / total) * 100, 100 - width);
  return { left, width };
}
