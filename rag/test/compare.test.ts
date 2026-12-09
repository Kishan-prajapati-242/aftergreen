import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeFallback, methodSummary, noise, pairCounts, referenceSummary, type RunCase } from "../cli/compare.ts";
import type { ScorerCase } from "../cli/score.ts";

const sc = (over: Partial<ScorerCase>): ScorerCase => ({
  case_id: "c",
  category_accuracy: 1,
  critical_signal_mention_recall: 1,
  must_mention_coverage: 1,
  forbidden_claim_violations: [],
  valid_evidence_quote_rate: 1,
  abstained: false,
  confident_error: false,
  diagnosis_score_v1_1: 1,
  ...over,
});

const rc = (id: string, raw: Partial<ScorerCase>, verified: Partial<ScorerCase>, over: Partial<RunCase> = {}): RunCase => ({
  case_id: id,
  split: "holdout",
  selection_coverage: 0.5,
  parse_failure: false,
  provider_error: false,
  evidence_given: 2,
  evidence_dropped: 1,
  wall_ms: 2000,
  prompt_tokens: 100,
  output_tokens: 50,
  thinking_chars: 400,
  context_chars: 1000,
  scores: { "aftergreen-tail-raw": sc(raw), "aftergreen-tail": sc(verified) },
  ...over,
});

test("a method's summary takes scores from verified rows and the quote rate from raw rows", () => {
  const s = methodSummary("aftergreen-tail", [
    rc("a", { valid_evidence_quote_rate: 0.5, diagnosis_score_v1_1: 0.9 }, { valid_evidence_quote_rate: 1, diagnosis_score_v1_1: 0.6 }),
    rc("b", { valid_evidence_quote_rate: null }, { diagnosis_score_v1_1: 0.2, category_accuracy: 0, confident_error: true }, { provider_error: true, wall_ms: 6000, selection_coverage: null }),
  ]);
  assert.deepEqual(s.diagnosis_score_v1_1, { mean: 0.4, n: 2 });
  assert.deepEqual(s.valid_evidence_quote_rate, { mean: 0.5, n: 1 });
  assert.deepEqual(s.category_accuracy, { mean: 0.5, n: 2 });
  assert.deepEqual(s.confident_error_rate, { mean: 0.5, n: 2 });
  assert.deepEqual(s.selection_coverage, { mean: 0.5, n: 1 });
  assert.equal(s.provider_errors, 1);
  assert.equal(s.citations_given, 4);
  assert.equal(s.citations_dropped, 2);
  assert.deepEqual(s.wall_s, { mean: 4, max: 6 });
  assert.deepEqual(s.thinking_chars, { mean: 400, n: 2 });
  const ref = referenceSummary([sc({ valid_evidence_quote_rate: 0.25 })]);
  assert.deepEqual(ref.valid_evidence_quote_rate, { mean: 0.25, n: 1 });
  assert.equal(ref.selection_coverage, null);
});

test("per-case comparisons count higher, equal and lower scores", () => {
  const a = new Map<string, number | null>([["x", 0.5], ["y", 0.2], ["z", 0.3], ["w", null]]);
  const b = new Map<string, number | null>([["x", 0.4], ["y", 0.2], ["z", 0.6], ["w", 0.1]]);
  assert.deepEqual(pairCounts(a, b, ["x", "y", "z", "w", "missing"]), { higher: 1, equal: 1, lower: 1, no_score: 2 });
});

test("noise is the per-case difference between two runs", () => {
  const n = noise(new Map([["x", 0.5], ["y", 0.2], ["z", null]]), new Map([["x", 0.3], ["y", 0.2], ["z", 0.1]]), ["x", "y", "z"]);
  assert.equal(n.identical, 1);
  assert.equal(n.per_case[0].difference!.toFixed(3), "-0.200");
  assert.equal(n.per_case[2].difference, null);
  assert.equal(n.max_absolute_difference!.toFixed(3), "0.200");
  assert.equal(n.mean_absolute_difference.n, 2);
});

test("a fallback run replaces exactly the cases that ended with a provider error", () => {
  const base = [rc("a", {}, { diagnosis_score_v1_1: 0.7 }), rc("b", {}, { diagnosis_score_v1_1: 0 }, { provider_error: true }), rc("c", {}, { diagnosis_score_v1_1: 0 }, { provider_error: true })];
  const rerun = [rc("b", {}, { diagnosis_score_v1_1: 0.5 }, { fallback_fired: true }), rc("c", {}, { diagnosis_score_v1_1: 0 }, { provider_error: true, fallback_fired: true })];
  const merged = mergeFallback(base, rerun);
  assert.deepEqual(merged.map((c) => c.case_id), ["a", "b", "c"]);
  const s = methodSummary("aftergreen-tail", merged);
  assert.equal(s.diagnosis_score_v1_1.mean!.toFixed(3), "0.400");
  assert.equal(s.provider_errors, 1);
  assert.equal(s.fallbacks_fired, 2);
  assert.equal(methodSummary("aftergreen-tail", base).fallbacks_fired, 0, "runs from before the fallback count none");
  assert.throws(() => mergeFallback(base, rerun.slice(0, 1)), /exactly the 2 cases/);
  assert.throws(() => mergeFallback(base, [...rerun, rc("a", {}, {})]), /exactly the 2 cases/);
  assert.throws(() => mergeFallback(base, [rerun[0], rerun[0]]), /exactly the 2 cases/);
});
