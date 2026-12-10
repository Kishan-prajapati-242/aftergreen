import { test } from "node:test";
import assert from "node:assert/strict";
import { freshCase, memoryPool, numberedText, pickCases, spread, type CandidatePair } from "../src/fresh.ts";
import type { MinedPair } from "../src/mining.ts";

// A kept pair whose failed run was created on day `failed` of December and
// whose passing run on day `passed`.
function pair(repo: string, id: number, failed: number, passed: number, over: Partial<CandidatePair> = {}, split: "eval" | "memory" = "eval"): CandidatePair {
  const at = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();
  const meta = {
    split,
    repo,
    workflow: { path: ".github/workflows/ci.yml", name: "CI" },
    event: "push",
    kind: "fix",
    failed_run: { id, attempt: 1, created_at: at(failed), head_sha: `f${id}` },
    failed_job: { id: id * 10, name: "test" },
    passing_run: { id: id + 1000, created_at: at(passed), head_sha: `p${id}` },
  } as unknown as MinedPair;
  return { id: `${repo.replace("/", "__")}__${id}`, meta, group: "main", pr_branch: null, duplicates: [], ...over };
}

test("cases are the newest failures, at most two per group and one per pull request branch, up to the per-repository limit", () => {
  const pairs = [
    pair("o/a", 1, 1, 2, { group: "g1" }),
    pair("o/a", 2, 2, 3, { group: "g1" }),
    pair("o/a", 3, 3, 4, { group: "g1" }),
    pair("o/a", 4, 4, 5, { group: "pr1", pr_branch: "b1" }),
    pair("o/a", 5, 5, 6, { group: "pr2", pr_branch: "b1" }),
    pair("o/a", 6, 6, 7, { group: "pr3", pr_branch: "b2" }),
    pair("o/b", 7, 1, 2),
  ];
  const ids = (cs: CandidatePair[]) => cs.map((c) => c.meta.failed_run.id);
  // Newest first: 6 (b2), 5 (b1), 4 skipped (b1 again), 3 and 2 (g1), 1 skipped (g1 has two).
  assert.deepEqual(ids(pickCases(pairs)), [6, 5, 3, 2, 7]);
  assert.deepEqual(ids(pickCases(pairs, { perRepo: 2, perGroup: 2 })), [6, 5, 7]);
});

test("a memory pool holds the same repository's eval records fixed before the case failed, never the case or its duplicates", () => {
  const c = pair("o/a", 10, 10, 12, { duplicates: ["o__a__11"] });
  const records = [
    c,
    pair("o/a", 11, 11, 12),
    pair("o/a", 3, 3, 4),
    pair("o/a", 8, 8, 11), // fixed after the case failed
    pair("o/a", 9, 9, 10), // fixed the same instant the case failed: not before
    pair("o/b", 2, 2, 3), // another repository
    pair("o/a", 4, 4, 5, {}, "memory"),
  ];
  assert.deepEqual(memoryPool(c, records), ["o__a__3"]);
  const fc = freshCase(c, records);
  assert.equal(fc.case_id, "o__a__10");
  assert.deepEqual(fc.duplicates, ["o__a__11"]);
  assert.deepEqual(fc.memory_pool, ["o__a__3"]);
});

test("numbered.txt has every prepared line with its number, and a marker for a withheld line", () => {
  const p = { line_count: 3, budget: 0, selected_lines: 0, redactions: {}, lines: [
    { n: 1, selected: true, text: "a", cost: 1 },
    { n: 2, selected: false, reason: "line_too_long" as const },
    { n: 3, selected: false, text: "c", cost: 1, reason: "outside_selected_span" as const },
  ] };
  assert.equal(numberedText(p), "1| a\n2| [line withheld: line_too_long]\n3| c\n");
});

test("spread gives the smallest, median and largest", () => {
  assert.deepEqual(spread([5, 1, 3]), { min: 1, median: 3, max: 5 });
  assert.deepEqual(spread([4, 1, 2, 3]), { min: 1, median: 2.5, max: 4 });
  assert.equal(spread([]), null);
});
