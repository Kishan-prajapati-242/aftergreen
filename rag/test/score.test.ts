import { test } from "node:test";
import assert from "node:assert/strict";
import { evidenceLines, mean, pipelineTable, scorerTable, selectionCoverage, summarizePipeline, summarizeScorer, type ScorerCase } from "../cli/score.ts";
import { fromPrepared, shownLines } from "../src/context.ts";
import { samplePrepared } from "../testdata/fixtures.ts";

test("ground-truth evidence lines come from spans and required signals, once each", () => {
  const gt = {
    evidence_spans: [{ start_line: 3, end_line: 5 }],
    required_signals: [{ evidence_lines: [[5, 6]] as [number, number][] }, { evidence_lines: [[1, 1]] as [number, number][] }, {}],
  };
  assert.deepEqual(evidenceLines(gt), [1, 3, 4, 5, 6]);
  // Selected in the sample: 3, 4 and 6.
  const shown = shownLines(fromPrepared(samplePrepared()));
  assert.equal(selectionCoverage(gt, shown), 3 / 5);
  assert.equal(selectionCoverage({ evidence_spans: [{ start_line: 6, end_line: 9 }] }, shown), 1 / 4); // 9 is past the end
  assert.equal(selectionCoverage({}, shown), null);
});

test("means skip missing values and report their n", () => {
  assert.deepEqual(mean([1, null, 0, undefined, 0.5]), { mean: 0.5, n: 3 });
  assert.deepEqual(mean([null]), { mean: null, n: 0 });
});

const sc = (over: Partial<ScorerCase>): ScorerCase => ({
  case_id: "c",
  category_accuracy: 1,
  critical_signal_mention_recall: 0.5,
  must_mention_coverage: null,
  forbidden_claim_violations: [],
  valid_evidence_quote_rate: 1,
  abstained: false,
  confident_error: false,
  diagnosis_score_v1_1: 0.6,
  ...over,
});

test("scorer metrics become per-split means; flags become fractions of cases", () => {
  const cases = [sc({}), sc({ category_accuracy: 0, forbidden_claim_violations: ["network failure"], abstained: true, confident_error: true, diagnosis_score_v1_1: 0, valid_evidence_quote_rate: null })];
  const s = summarizeScorer(cases);
  assert.deepEqual(s["category accuracy"], { mean: 0.5, n: 2 });
  assert.deepEqual(s["must-mention coverage"], { mean: null, n: 0 });
  assert.deepEqual(s["forbidden-claim violations"], { mean: 0.5, n: 2 });
  assert.deepEqual(s["valid evidence quote rate"], { mean: 1, n: 1 });
  assert.deepEqual(s["abstention rate"], { mean: 0.5, n: 2 });
  assert.deepEqual(s["confident error rate"], { mean: 0.5, n: 2 });
  assert.deepEqual(s["diagnosis_score_v1_1"], { mean: 0.3, n: 2 });
  const md = scorerTable([["dev", cases]]);
  assert.match(md, /^\| split \| cases \| category accuracy \|/);
  assert.match(md, /\| dev \| 2 \| 0\.500 \(2\) \| 0\.500 \(2\) \| n\/a \(0\) \|/);
});

test("pipeline numbers are counted and averaged", () => {
  const base = { selection_coverage: 1, parse_failure: false, provider_error: false, fallback_fired: false, evidence_given: 3, evidence_dropped: 1, wall_ms: 1000, prompt_tokens: 100, output_tokens: 10, thinking_chars: 40, context_chars: 500 };
  const s = summarizePipeline([
    base,
    { ...base, selection_coverage: null, parse_failure: true, fallback_fired: true, evidence_given: 0, evidence_dropped: 0, wall_ms: 3000, prompt_tokens: 300, output_tokens: 30, thinking_chars: 0, context_chars: 700 },
  ]);
  assert.deepEqual(s, {
    cases: 2,
    selection_coverage: { mean: 1, n: 1 },
    parse_failures: 1,
    provider_errors: 0,
    fallbacks_fired: 1,
    evidence_given: 3,
    evidence_dropped: 1,
    wall_ms: { mean: 2000, max: 3000 },
    prompt_tokens: { mean: 200, n: 2 },
    output_tokens: { mean: 20, n: 2 },
    thinking_chars: { mean: 20, n: 2 },
    context_chars: { mean: 600, n: 2 },
  });
  assert.match(pipelineTable([["all", [base]]]), /\| all \| 1 \| 1\.000 \(1\) \| 500 \| 0 \| 0 \| 0 \| 3 \| 1 \| 1\.0 \| 1\.0 \| 100 \| 10 \| 40 \|/);
});
