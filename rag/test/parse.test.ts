import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeClient } from "../src/model.ts";
import { firstJsonObject, parseDiagnosis, requestDiagnosis } from "../src/parse.ts";
import type { ChatMessage } from "../src/prompt.ts";
import { sampleDiagnosis } from "../testdata/fixtures.ts";

test("a valid reply parses, without unknown fields", () => {
  const p = parseDiagnosis(JSON.stringify({ ...sampleDiagnosis(), extra: 1 }));
  assert.equal(p.ok, true);
  if (p.ok) {
    assert.equal(p.diagnosis.category, "test_assertion");
    assert.equal("extra" in p.diagnosis, false);
  }
});

test("code fences and text around the object are tolerated", () => {
  const json = JSON.stringify(sampleDiagnosis());
  assert.equal(parseDiagnosis("```json\n" + json + "\n```").ok, true);
  assert.equal(parseDiagnosis("Here it is:\n" + json + "\nDone.").ok, true);
  assert.equal(firstJsonObject('x {"a":"} \\" {"} y'), '{"a":"} \\" {"}');
  assert.equal(firstJsonObject("no object"), null);
});

test("invalid replies give a reason", () => {
  const cases: [unknown, RegExp][] = [
    ["not json", /no JSON object/],
    [[1], /not a JSON object/],
    [sampleDiagnosis({ category: "flaky" }), /category must be one of/],
    [sampleDiagnosis({ confidence: 1.5 }), /confidence/],
    [sampleDiagnosis({ confidence: "high" }), /confidence/],
    [sampleDiagnosis({ summary: undefined }), /summary is missing/],
    [sampleDiagnosis({ relevant_files: ["a", 2] }), /relevant_files/],
    [sampleDiagnosis({ evidence: [{ start_line: 2.5, end_line: 3, quote: "q", reason: "r" }] }), /evidence\[0\]: start_line and end_line must be positive integers/],
    [sampleDiagnosis({ evidence: [{ start_line: 0, end_line: 3, quote: "q", reason: "r" }] }), /positive integers/],
    [sampleDiagnosis({ evidence: [{ start_line: 5, end_line: 3, quote: "q", reason: "r" }] }), /start_line is after end_line/],
    [sampleDiagnosis({ evidence: [{ start_line: 1, end_line: 1, reason: "r" }] }), /quote and reason/],
  ];
  for (const [v, want] of cases) {
    const p = parseDiagnosis(typeof v === "string" ? v : JSON.stringify(v));
    assert.equal(p.ok, false);
    if (!p.ok) assert.match(p.error, want);
  }
});

const messages: ChatMessage[] = [
  { role: "system", content: "s" },
  { role: "user", content: "u" },
];

test("an invalid reply is retried once with the reason", async () => {
  const bad = JSON.stringify(sampleDiagnosis({ category: "flaky" }));
  const client = fakeClient([{ content: bad, eval_count: 5 }, { content: JSON.stringify(sampleDiagnosis()), eval_count: 7 }]);
  const out = await requestDiagnosis(client, messages);
  assert.equal(out.diagnosis?.category, "test_assertion");
  assert.equal(out.attempts.length, 2);
  assert.match(out.attempts[0].parse_error ?? "", /category/);
  assert.equal(out.attempts[1].parse_error, null);
  const retry = client.calls[1];
  assert.deepEqual(retry.slice(0, 3), [...messages, { role: "assistant", content: bad }]);
  assert.match(retry[3].content, /^Your reply could not be used: category must be one of/);
});

test("two invalid replies give a parse failure", async () => {
  const out = await requestDiagnosis(fakeClient([{ content: "nope" }, { content: "{}" }]), messages);
  assert.equal(out.diagnosis, null);
  assert.equal(out.provider_error, null);
  assert.match(out.parse_error ?? "", /summary is missing/);
});

test("a provider error is not retried", async () => {
  const client = fakeClient([{ provider_error: "output_truncated", content: "{" }]);
  const out = await requestDiagnosis(client, messages);
  assert.equal(client.calls.length, 1);
  assert.equal(out.provider_error, "output_truncated");
  assert.equal(out.diagnosis, null);
});
