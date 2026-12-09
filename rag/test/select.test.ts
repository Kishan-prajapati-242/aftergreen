import { test } from "node:test";
import assert from "node:assert/strict";
import { fromPrepared, modelText, shownLines, type LogContext } from "../src/context.ts";
import { lineFamilies, methodContext, rankSignals, selectTail, selectV2, signalFamilies, type Family } from "../src/select.ts";
import type { PreparedLog } from "../src/types.ts";
import { samplePrepared } from "../testdata/fixtures.ts";

// A prepared log of these lines; null is a withheld line. Each line with
// text costs 10, so a budget of 10k holds k lines.
function prep(texts: (string | null)[], selected: number[] = []): PreparedLog {
  return {
    line_count: texts.length,
    budget: 100,
    selected_lines: selected.length,
    redactions: {},
    lines: texts.map((t, i) => {
      const n = i + 1;
      const sel = selected.includes(n);
      if (t === null) return { n, selected: false, reason: "redacted" as const };
      return sel ? { n, selected: true, text: t, cost: 10 } : { n, selected: false, text: t, cost: 10, reason: "outside_selected_span" as const };
    }),
  };
}

const filler = (count: number, from = 1) => Array.from({ length: count }, (_, i) => `ordinary output ${from + i}`);
const shown = (p: PreparedLog, ctx: LogContext) => [...shownLines(ctx).keys()];
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

test("the tail is the last lines that fit, with withheld lines as gaps", () => {
  const p = prep(["a", "b", "c", null, "e", "f"]);
  const ctx = selectTail(p, 30);
  assert.deepEqual([...shownLines(ctx).keys()], [3, 5, 6]);
  assert.equal(modelText(ctx), "... 2 lines omitted ...\n3| c\n... 1 lines omitted ...\n5| e\n6| f");
  // The first line that does not fit ends the tail, even when an earlier one would.
  const uneven = prep(["a", "b", "c"]);
  uneven.lines[1].cost = 50;
  assert.deepEqual([...shownLines(selectTail(uneven, 25)).keys()], [3]);
  assert.deepEqual([...shownLines(selectTail(p, 0)).keys()], []);
});

test("each family's common formats are recognized after a timestamp", () => {
  const cases: [string, Family[]][] = [
    ["2026-11-09T10:00:00.1234567Z ##[error]Process completed with exit code 2.", ["github"]],
    ["Process completed with exit code 0.", []],
    ["src/main.rs:3:5: error[E0308]: mismatched types", ["error"]],
    ["ModuleNotFoundError: No module named 'x'", ["error"]],
    ["src/a.ts(3,1): error TS2345: Argument of type", ["error"]],
    ["[ERROR] Failed to execute goal", ["error"]],
    ["FATAL: database is down", ["error"]],
    ["FAILED tests/test_a.py::test_x - assert 1 == 2", ["test"]],
    ["--- FAIL: TestPrompt (0.01s)", ["test"]],
    ["  ✕ adds numbers (3 ms)", ["test"]],
    ["  ● Sum › adds numbers", ["test"]],
    ["    a_test.go:9: expected 3, got 4", ["test"]],
    ["Traceback (most recent call last):", ["crash"]],
    ["Caused by: java.io.IOException: closed", ["crash"]],
    ["panic: runtime error: index out of range", ["crash", "error"]],
    ["Segmentation fault (core dumped)", ["crash"]],
    ["Killed", ["crash"]],
    ["FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory", ["error", "crash"]],
    ["BUILD FAILED in 2m 3s", ["test", "build"]],
    ["FAILURE: Build failed with an exception.", ["build"]],
    ["npm ERR! code ELIFECYCLE", ["build"]],
    ["npm error code E404", ["build"]],
    [" ERR_PNPM_OUTDATED_LOCKFILE  Cannot install", ["build"]],
    ["The operation timed out after 60 s", ["timeout"]],
    ["git@github.com: Permission denied (publickey).", ["auth_network"]],
    ["HTTP 403 Forbidden", ["auth_network"]],
    ["API rate limit exceeded for 1.2.3.4", ["auth_network"]],
    ["read ECONNRESET", ["auth_network"]],
    ["fatal: detected dubious ownership in repository at '/srv/app'", ["error"]],
    ["Found 12 errors in 3 files (checked 140 source files)", ["error"]],
    ["No tests found, exiting with code 1", ["error"]],
    ["=================================== FAILURES ===================================", ["test"]],
    ["Tests:       2 failed, 3 skipped, 40 passed, 45 total", ["test"]],
    ["thread 'main' panicked at src/main.rs:2:5:", ["crash"]],
    ["mypy.....................................................................Failed", ["build"]],
    ["Compiling tokio v1.0.0", []],
    ["  expected_value = compute()", []],
    ["test result: ok. 4013 passed", []],
    ["  werror: true", []],
    ["  fail_ci_if_error: false", []],
    ["    Expected: 3", []], // only as a pair, below
  ];
  for (const [text, want] of cases) assert.deepEqual([...signalFamilies(text)].sort(), [...want].sort(), text);
});

test("a step's echoed script and inputs carry no signal; Expected and Received count as a pair", () => {
  const fams = lineFamilies(
    prep([
      "2026-11-09T10:00:00Z ##[group]Run npm test -- --timeout=30m", // 1
      "  TESTFLAGS: --timeout=30m", //                                  2
      "  retry-exempt-status-codes: 401,403", //                         3
      "##[endgroup]", //                                                4
      "Error: real output", //                                          5
      "    Expected: 3", //                                             6
      "    Received: 4", //                                             7
      "Received 0 of 104857600 (0.0%), 0.0 MBs/sec", //                 8
      "plain", //                                                       9
      "plain", //                                                      10
      "plain", //                                                      11
      "Received 9 of 9 (100.0%)", //                                   12
    ]).lines,
  );
  assert.deepEqual(
    fams.map((f) => [...f].sort().join(",")),
    ["", "", "", "", "error", "test", "test", "test", "", "", "", ""],
  );
});

test("signal lines are ranked by GitHub lines, families' first and last lines, then step, repeats and blocks", () => {
  const p = prep([
    "setup", //                              1
    "ERROR alpha", //                         2: first of the family
    "plain", "plain", "plain", "plain", //    3-6
    "ERROR beta", //                          7: outside the failing step, a block start
    "ERROR beta", //                          8: outside, a repeat, in a block
    "plain", "plain", "plain", "plain", //    9-12
    "##[group]Run npm test", //              13: the failing step's header
    "##[endgroup]", //                       14
    "plain", "plain", "plain", "plain", //   15-18
    "ERROR gamma 1", //                      19: in the step, a block start
    "ERROR delta", //                        20: in the step, in a block
    "ERROR gamma 2", //                      21: in the step, a repeat (numbers aside), in a block
    "plain", "plain", "plain", "plain", //   22-25
    "ERROR epsilon", //                      26: in the step, a block start
    "##[error]Process completed with exit code 1.", // 27: GitHub
    "ERROR zeta", //                         28: last of the family
  ]);
  assert.deepEqual(
    rankSignals(p.lines).map((i) => i + 1),
    [27, 28, 2, 26, 19, 20, 21, 7, 8],
  );
});

test("selection v2 keeps the head, the tail, each signal's window and step header, then fills from the tail", () => {
  const texts: (string | null)[] = filler(200);
  texts[49] = "2026-11-09T10:00:00Z ##[group]Run npm test"; // line 50
  texts[50] = "##[endgroup]"; // line 51
  texts[99] = "npm ERR! code ELIFECYCLE"; // line 100
  texts[96] = null; // line 97 is withheld
  const p = prep(texts);
  const want = [...range(1, 5), 50, ...range(95, 96), ...range(98, 115), ...range(171, 200)];
  assert.equal(want.length, 56);
  assert.deepEqual(shown(p, selectV2(p, 560)), want);
  // Room left over goes to the tail, back from the end.
  assert.deepEqual(shown(p, selectV2(p, 600)), [...range(1, 5), 50, ...range(95, 96), ...range(98, 115), ...range(167, 200)]);
});

test("selection v2 spends the budget in rank order", () => {
  const texts = filler(400);
  texts[99] = "error: early"; // line 100, error family, first
  texts[199] = "error: middle"; // line 200, neither first nor last
  texts[299] = "error: late"; // line 300, last
  const p = prep(texts);
  const base = 5 + 30; // head and tail
  const win = 1 + 5 + 15;
  // Room for the head, the tail and two whole windows: the first and the
  // last line of the family, not the middle one.
  const lines = shown(p, selectV2(p, (base + 2 * win) * 10));
  assert.deepEqual(
    lines.filter((n) => n > 5 && n < 371),
    [...range(95, 115), ...range(295, 315)],
  );
  // With room for one more line, the middle signal line alone comes in.
  const more = shown(p, selectV2(p, (base + 2 * win + 1) * 10));
  assert.ok(more.includes(200) && !more.includes(199) && !more.includes(201));
  // The budget is never exceeded, and a signal line that does not fit brings nothing.
  const big = prep(texts);
  big.lines[299].cost = 1000;
  const tight = shown(big, selectV2(big, (base + win) * 10));
  assert.equal(tight.length, base + win);
  assert.ok(tight.includes(100) && !tight.includes(300) && !tight.includes(299));
});

test("methods: v1 is Go's selection; a line with text and no cost is refused", () => {
  const p = samplePrepared();
  assert.deepEqual(methodContext("aftergreen-select-v1", p, 48000), fromPrepared(p));
  assert.throws(() => methodContext("aftergreen-select-v1", p, 1000), /budget 48000, not 1000/);
  assert.deepEqual([...shownLines(methodContext("aftergreen-tail", p, 48000)).keys()], [1, 2, 3, 4, 6, 8]);
  assert.deepEqual([...shownLines(methodContext("aftergreen-select-v2", p, 48000)).keys()], [1, 2, 3, 4, 6, 8]);
  delete p.lines[3].cost;
  assert.throws(() => methodContext("aftergreen-tail", p, 48000), /line 4 has text but no cost/);
});
