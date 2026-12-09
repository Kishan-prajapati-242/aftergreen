import { test } from "node:test";
import assert from "node:assert/strict";
import { fromPrepared } from "../src/context.ts";
import { diagnose } from "../src/diagnose.ts";
import { fakeClient } from "../src/model.ts";
import { samplePrepared, sampleDiagnosis } from "../testdata/fixtures.ts";

const ctx = fromPrepared(samplePrepared());
const good = JSON.stringify(sampleDiagnosis());
const cut = { provider_error: "output_truncated", done_reason: "length", content: '{"category"', thinking: "abc", eval_count: 16384 };

test("a reply cut off at the output limit is sent once more with thinking off", async () => {
  const client = fakeClient([cut, { content: good, eval_count: 300 }]);
  const r = await diagnose(ctx, client);
  assert.equal(r.fallback_fired, true);
  assert.deepEqual(client.options, [{}, { think: false }]);
  assert.deepEqual(client.calls[1], client.calls[0], "the fallback sends the original messages, not the cut-off reply");
  assert.equal(r.provider_error, null);
  assert.equal(r.diagnosis?.category, "test_assertion");
  assert.deepEqual(
    r.attempts.map((a) => [a.fallback, a.provider_error]),
    [
      [false, "output_truncated"],
      [true, null],
    ],
  );
  assert.deepEqual(r.usage, { prompt_eval_count: 0, eval_count: 16684, thinking_chars: 3, attempts: 2 });
});

test("the fallback's parse retry keeps thinking off", async () => {
  const client = fakeClient([cut, { content: "not json" }, { content: good }]);
  const r = await diagnose(ctx, client);
  assert.deepEqual(client.options, [{}, { think: false }, { think: false }]);
  assert.equal(r.diagnosis?.category, "test_assertion");
  assert.deepEqual(
    r.attempts.map((a) => a.fallback),
    [false, true, true],
  );
});

test("a fallback that is cut off too ends with output_truncated and no third request", async () => {
  const client = fakeClient([cut, cut]);
  const r = await diagnose(ctx, client);
  assert.equal(client.calls.length, 2);
  assert.equal(r.fallback_fired, true);
  assert.equal(r.provider_error, "output_truncated");
  assert.equal(r.diagnosis, null);
});

test("good replies and other provider errors get no fallback", async () => {
  for (const reply of [{ content: good }, { provider_error: "context_overflow" }, { provider_error: "timeout: no reply within 5 ms" }, { provider_error: "http_500" }]) {
    const client = fakeClient([reply]);
    const r = await diagnose(ctx, client);
    assert.equal(client.calls.length, 1, JSON.stringify(reply));
    assert.equal(r.fallback_fired, false);
    assert.equal(r.provider_error, reply.provider_error ?? null);
  }
});

test("fallback false keeps the cut-off outcome", async () => {
  const client = fakeClient([cut]);
  const r = await diagnose(ctx, client, { fallback: false });
  assert.equal(client.calls.length, 1);
  assert.equal(r.fallback_fired, false);
  assert.equal(r.provider_error, "output_truncated");
});
