import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseView, type Card } from "./view.ts";
import { lanes, place } from "./coverage.ts";

const load = (f: string) => {
  const r = parseView(JSON.parse(readFileSync(new URL(`./demo/views/${f}`, import.meta.url), "utf8")));
  if (!r.ok) throw new Error(f);
  return r.view;
};

test("every listed card that holds lines is mapped once, in line order", () => {
  for (const f of ["case-a-1.json", "case-b-2.json", "case-c-1.json"]) {
    const view = load(f);
    const ls = lanes(view.cards);
    const mapped = ls.flatMap((l) => l.parts.filter((p) => p.kind === "card").map((p) => p.rank));
    const expected = view.cards.filter((c) => c.lines).map((c) => c.rank);
    assert.deepEqual([...mapped].sort((x, y) => x! - y!), expected, f);
    for (const l of ls) {
      const starts = l.parts.map((p) => p.start);
      assert.deepEqual(starts, [...starts].sort((x, y) => x - y), `${f}: ${l.label}`);
      for (const p of l.parts) {
        const at = place(l, p);
        assert.ok(at.left >= 0 && at.width > 0 && at.left + at.width <= 100.0001, `${f}: ${p.text}`);
      }
    }
  }
});

test("a gap is described in words: its lines, its size and its reason", () => {
  const view = load("case-c-1.json");
  const gaps = lanes(view.cards).flatMap((l) => l.parts.filter((p) => p.kind === "gap").map((p) => p.text));
  assert.ok(gaps.length >= 2);
  for (const g of gaps) assert.match(g, /^lines? \d+(–\d+)?: (\d+ lines? omitted, [a-z ]+|withheld)$/);
  // The 36 and 35 omitted lines around one failed-log card (the case summary).
  assert.ok(gaps.some((g) => / 36 lines omitted, outside the selected span$/.test(g)));
  assert.ok(gaps.some((g) => / 35 lines omitted, outside the selected span$/.test(g)));
});

test("a one-line part keeps its minimum width at either end of a long ruler", () => {
  const lane = { key: "k", side: "failed" as const, label: "", parts: [], lo: 1, hi: 400, first: true, last: true };
  for (const n of [1, 200, 400]) {
    const at = place(lane, { kind: "card", start: n, end: n, text: "" });
    assert.ok(at.width >= 0.8, `line ${n}: width ${at.width}`);
    assert.ok(at.left >= 0 && at.left + at.width <= 100.0001, `line ${n}: ${at.left} + ${at.width}`);
  }
});

test("two neighbouring cards share one gap, and entry cards are not mapped", () => {
  const edge = (state: string, lines?: number) => (lines ? { state, reason: "outside_selected_span", lines } : { state });
  const card = (rank: number, start: number, end: number, before: object, after: object): Card => ({
    rank, score: 1, input: "failed_bundle", side: "failed", source: "failed.job_log", span: { start, end },
    lines: Array.from({ length: end - start + 1 }, (_, i) => ({ n: start + i, text: "x" })), matched_terms: ["x"],
    coverage: { extent: "complete", before: before as never, after: after as never, redacted_inline: false, last_line_may_be_cut: false },
  });
  const entry: Card = { rank: 3, score: 1, input: "source_context", side: "failed", source: "manifest", path: "package.json", span: { start: 4, end: 4 }, entry: { change: "added" }, matched_terms: ["x"], coverage: { basis: "run_head_sha", entry_fields_only: true } };
  const [lane, ...rest] = lanes([card(1, 1, 5, edge("start_of_log"), edge("omitted", 11)), card(2, 17, 20, edge("omitted", 11), edge("end_of_log")), entry]);
  assert.equal(rest.length, 0);
  assert.deepEqual(
    lane.parts.map((p) => p.text),
    ["Card 1, lines 1–5", "lines 6–16: 11 lines omitted, outside the selected span", "Card 2, lines 17–20"],
  );
  assert.equal(lane.lo, 1);
  assert.equal(lane.hi, 20);
  assert.ok(lane.first && lane.last);
});
