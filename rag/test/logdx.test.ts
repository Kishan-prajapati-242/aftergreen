import { test } from "node:test";
import assert from "node:assert/strict";
import { fromPrepared, scorerText } from "../src/context.ts";
import { diagnose } from "../src/diagnose.ts";
import { logdxRows, rowMethods } from "../src/logdx.ts";
import { fakeClient } from "../src/model.ts";
import { promptSha256 } from "../src/prompt.ts";
import { sampleDiagnosis, samplePrepared } from "../testdata/fixtures.ts";

// schemas/diagnosis.schema.json's required members.
const REQUIRED = ["case_id", "context_method", "diagnoser", "mode", "summary", "root_cause_category", "root_cause", "confidence", "relevant_files", "relevant_tests", "evidence", "input", "usage", "metadata"];

const ctx = fromPrepared(samplePrepared());
const good = { start_line: 6, end_line: 6, quote: "Process completed with exit code 1.", reason: "exit" };
const omitted = { start_line: 5, end_line: 5, quote: "secret line", reason: "made up" };

test("diagnose checks citations and sums usage over attempts", async () => {
  let t = 0;
  const client = fakeClient([
    { content: "not json", prompt_eval_count: 100, eval_count: 10, wall_ms: 3 },
    { content: JSON.stringify(sampleDiagnosis({ evidence: [good, omitted] })), prompt_eval_count: 120, eval_count: 20, wall_ms: 4, thinking: "considering" },
  ]);
  const r = await diagnose(ctx, client, { now: () => (t += 50) });
  assert.equal(r.diagnosis?.evidence.length, 2);
  assert.deepEqual(r.verified_evidence, [good]);
  assert.deepEqual(r.dropped_evidence, [{ ...omitted, drop_reason: "line_not_shown" }]);
  assert.deepEqual(r.usage, { prompt_eval_count: 220, eval_count: 30, thinking_chars: "considering".length, attempts: 2 });
  assert.deepEqual(r.timings, { total_ms: 50, model_ms: 7 });
  assert.equal(r.attempts[1].thinking, "considering");
  assert.equal(r.prompt_sha256, await promptSha256());
  assert.equal(r.context.lines_shown, 3);
});

test("two rows per case: evidence as given, and verified evidence only", async () => {
  const r = await diagnose(ctx, fakeClient([{ content: JSON.stringify(sampleDiagnosis({ evidence: [good, omitted] })), prompt_eval_count: 120, eval_count: 20 }]));
  const text = scorerText(ctx);
  const [raw, verified] = logdxRows("aftergreen-select-v2", "case-1", r, { contextPath: "/abs/contexts/case-1.txt", contextText: text });
  for (const row of [raw, verified]) {
    for (const k of REQUIRED) assert.ok(k in row, k);
    assert.equal(row.diagnoser, "aftergreen-gemma4-26b");
    assert.equal(row.mode, "root_cause_diagnosis");
    assert.equal(row.root_cause_category, "test_assertion");
    assert.deepEqual(row.input, { context_path: "/abs/contexts/case-1.txt", context_tokens_estimate: Math.ceil(text.length / 4) });
    assert.deepEqual(row.usage, { processing_tokens_estimate: 120, output_tokens_estimate: 20 });
    assert.equal(row.metadata.provider_error, null);
    assert.equal(row.metadata.cache_hit, false);
    assert.equal(row.metadata.dropped_citations.length, 1);
  }
  assert.equal(raw.context_method, "aftergreen-select-v2-raw");
  assert.equal(verified.context_method, "aftergreen-select-v2");
  assert.deepEqual(rowMethods("aftergreen-tail"), { raw: "aftergreen-tail-raw", verified: "aftergreen-tail" });
  assert.deepEqual(raw.evidence, [
    { quote: good.quote, reason: good.reason },
    { quote: omitted.quote, reason: omitted.reason },
  ]);
  assert.deepEqual(verified.evidence, [{ quote: good.quote, reason: good.reason }]);
});

test("a failed diagnosis gives unknown rows with the error", async () => {
  const parse = await diagnose(ctx, fakeClient([{ content: "x" }, { content: "y" }]));
  const [row] = logdxRows("aftergreen-select-v1", "case-2", parse, { contextPath: "/p", contextText: "" });
  assert.equal(row.root_cause_category, "unknown");
  assert.equal(row.confidence, 0);
  assert.deepEqual(row.evidence, []);
  assert.equal(row.metadata.provider_error, "parse_failed: the reply holds no JSON object");

  // Cut off, and cut off again with thinking off.
  const cut = await diagnose(ctx, fakeClient([{ provider_error: "output_truncated" }, { provider_error: "output_truncated" }]));
  assert.equal(logdxRows("aftergreen-select-v1", "case-3", cut, { contextPath: "/p", contextText: "" })[1].metadata.provider_error, "output_truncated");
});
