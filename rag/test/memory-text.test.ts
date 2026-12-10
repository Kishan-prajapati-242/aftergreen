import { test } from "node:test";
import assert from "node:assert/strict";
import { documentText, normalize, queryLineOrder, queryText, words } from "../src/memory/text.ts";
import type { PreparedLog } from "../src/types.ts";
import { sampleRecord } from "../testdata/fixtures.ts";

// A prepared log of the given lines, all with text, every line selected.
function prepared(texts: string[]): PreparedLog {
  return {
    line_count: texts.length,
    budget: 48000,
    selected_lines: texts.length,
    redactions: {},
    lines: texts.map((text, i) => ({ n: i + 1, selected: true, text, cost: text.length + 20 })),
  };
}

test("normalization drops line-number prefixes and timestamps, and replaces run-specific values with placeholders", () => {
  const cases: [string, string][] = [
    ["12| 2026-10-01T10:00:01.1234567Z FAIL src/a.test.ts", "FAIL src/a.test.ts"],
    ["[10:00:01] done 2026-10-01 10:00:01+02:00 ok", "[] done ok"],
    ["open /tmp/pytest-of-runner/pytest-0/x.txt: no such file", "open <tmp>: no such file"],
    ["/private/var/folders/ab/cd/T/vite-1/a.mjs failed", "<tmp> failed"],
    ["bash /home/runner/work/_temp/3f2a.sh", "bash <tmp>"],
    ["read C:/Users/RUNNER~1/AppData/Local/Temp/cache-x/a.mjs, then D:\\a\\_temp\\s.ps1", "read <tmp>, then <tmp>"],
    ["at /home/runner/work/widgets/widgets/src/a.ts:10:3", "at <workdir>/src/a.ts:<num>:<num>"],
    ["cd /home/runner/work/widgets/checkout-dir/src", "cd <workdir>/checkout-dir/src"],
    ["D:\\a\\widgets\\widgets\\src\\a.ts", "<workdir>\\src\\a.ts"],
    ["/home/runner/work/_actions/actions/checkout/v4/dist/index.js", "/home/runner/work/_actions/actions/checkout/v4/dist/index.js"],
    ["id 123e4567-e89b-12d3-a456-426614174000 at 0x7ffd12", "id <uuid> at <hex>"],
    ["commit a1b2c3d4e5f6 and deadbeef and TS2345", "commit <hex> and deadbeef and TS2345"],
    ["took 3.21s, 450 ms, 1m23s (2 minutes) and 16m", "took <dur>, <dur>, <dur> (<dur>) and <dur>"],
    ["exit code 1 on node-26 with 1234567 rows, v1.2.3 and 1.2.3", "exit code <num> on node-<num> with <num> rows, v1.2.3 and <num>"],
  ];
  for (const [input, want] of cases) assert.equal(normalize(input), want, input);
});

test("words are lower-case runs of 2 to 64 letters or digits of the normalized text", () => {
  assert.deepEqual(words("Error: Cannot find module 'Foo' (x) in 3.2s"), ["error", "cannot", "find", "module", "foo", "in", "dur"]);
  assert.deepEqual(words(`ünïcode ok ${"a".repeat(65)} ${"b".repeat(64)}`), ["ünïcode", "ok", "b".repeat(64)]);
  assert.deepEqual(words("12| 2026-10-01T10:00:01Z ERR_PNPM_OUTDATED_LOCKFILE"), ["err", "pnpm", "outdated", "lockfile"]);
});

test("a record's document text is its symptom, error line quotes, root cause and tools", () => {
  const f = sampleRecord(1, { error_lines: [{ line: 3, quote: "q1" }, { line: 4, quote: "q2" }], tools: ["pnpm", "vitest"] }).fields!;
  assert.equal(documentText(f), "A unit test failed.\nq1\nq2\nsum() added one too many.\npnpm vitest");
  assert.equal(documentText({ ...f, error_lines: [], tools: [] }), "A unit test failed.\nsum() added one too many.");
});

const LOG = [
  "2026-10-01T10:00:00Z Current runner version: '2.300.0'",
  "2026-10-01T10:00:01Z ##[group]Run npm test",
  "2026-10-01T10:00:01Z echo 'Error: this is the script, not its output'",
  "2026-10-01T10:00:01Z ##[endgroup]",
  "2026-10-01T10:00:02Z FAIL src/a.test.ts",
  "2026-10-01T10:00:02Z Error: expected 2, got 3",
  "2026-10-01T10:00:02Z FAIL src/b.test.ts",
  "2026-10-01T10:00:03Z Tests: 2 failed, 9 passed",
  "2026-10-01T10:00:03Z ##[error]Process completed with exit code 1.",
  "2026-10-01T10:00:04Z Post job cleanup.",
];

test("the query takes the exit line, error annotations and each family's first and last line, in log order", () => {
  const p = prepared(LOG);
  assert.deepEqual(queryLineOrder(p.lines, new Set(p.lines.map((l) => l.n))), [8, 4, 5, 7]);
  assert.equal(queryText(p), ["FAIL src/a.test.ts", "Error: expected 2, got 3", "Tests: 2 failed, 9 passed", "##[error]Process completed with exit code 1."].join("\n"));
  assert.equal(queryLineOrder(p.lines, new Set([1, 2, 3, 4, 10])).length, 0, "only shown lines count, and the echoed script carries no signal");
});

test("the query fits its character limit by priority, skips repeats, and falls back to the last lines", () => {
  const many = prepared([...LOG.slice(0, 4), ...Array.from({ length: 30 }, (_, i) => `##[error]src/f${i}.ts: lint rule ${"x".repeat(60)} broken`), "##[error]Process completed with exit code 1."]);
  const q = queryText(many);
  assert.ok(q.length <= 1500, `${q.length}`);
  const lines = q.split("\n");
  assert.ok(lines.includes("##[error]Process completed with exit code 1."));
  assert.ok(lines[0].startsWith("##[error]src/f0.ts"), "the first annotation is kept");
  assert.ok(lines.includes(`##[error]src/f29.ts: lint rule ${"x".repeat(60)} broken`), "and the last");
  assert.equal(queryText(prepared(["Error: same", "Error: same", "Error: same"])), "Error: same");
  assert.equal(queryText(prepared(["setting up", "running", "done"]), 12000, 15), "running\ndone");
});
