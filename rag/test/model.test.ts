import { test } from "node:test";
import assert from "node:assert/strict";
import { OLLAMA_DEFAULTS, ollamaClient, ollamaRequest, readOllamaReply, type Post } from "../src/model.ts";
import { DIAGNOSIS_SCHEMA } from "../src/types.ts";

const msgs = [{ role: "user" as const, content: "hi" }];

test("the request asks for the diagnosis schema with the fixed options", () => {
  assert.deepEqual(ollamaRequest(OLLAMA_DEFAULTS, msgs), {
    model: "gemma4:26b",
    messages: msgs,
    stream: false,
    format: DIAGNOSIS_SCHEMA,
    think: true,
    options: { temperature: 0, seed: 42, num_ctx: 32768, num_predict: 8192 },
  });
  assert.equal((ollamaRequest({ ...OLLAMA_DEFAULTS, think: false }, msgs) as { think: boolean }).think, false);
});

test("replies are read, and a truncated one is a provider error", () => {
  const ok = JSON.stringify({ message: { role: "assistant", content: "{}", thinking: "hmm" }, done_reason: "stop", prompt_eval_count: 10, eval_count: 4 });
  assert.deepEqual(readOllamaReply(200, ok, 12), {
    content: "{}",
    thinking: "hmm",
    prompt_eval_count: 10,
    eval_count: 4,
    done_reason: "stop",
    wall_ms: 12,
    provider_error: null,
  });
  const cut = readOllamaReply(200, JSON.stringify({ message: { content: '{"a"' }, done_reason: "length", eval_count: 8192 }), 1);
  assert.equal(cut.provider_error, "output_truncated");
  assert.equal(cut.content, '{"a"');
  assert.equal(readOllamaReply(500, JSON.stringify({ error: "model not found" }), 1).provider_error, "http_500: model not found");
  assert.equal(readOllamaReply(502, "<html>", 1).provider_error, "http_502");
  assert.equal(readOllamaReply(200, "<html>", 1).provider_error, "invalid_response: the reply is not JSON");
  assert.equal(readOllamaReply(200, "{}", 1).provider_error, "invalid_response: no message content");
});

test("the client posts to /api/chat and reports failures", async () => {
  const sent: { url: string; body: string }[] = [];
  const post: Post = async (url, body) => {
    sent.push({ url, body });
    return { status: 200, text: JSON.stringify({ message: { content: "{}" }, done_reason: "stop" }) };
  };
  const r = await ollamaClient(OLLAMA_DEFAULTS, post).chat(msgs);
  assert.equal(r.provider_error, null);
  assert.equal(sent[0].url, "http://127.0.0.1:11434/api/chat");
  assert.deepEqual(JSON.parse(sent[0].body), JSON.parse(JSON.stringify(ollamaRequest(OLLAMA_DEFAULTS, msgs))));

  const refused: Post = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  assert.equal((await ollamaClient(OLLAMA_DEFAULTS, refused).chat(msgs)).provider_error, "request_failed: connect ECONNREFUSED");

  // AbortSignal.timeout's timer does not keep the process alive; a real
  // request's socket does, and this timer stands in for it.
  const slow: Post = (_url, _body, signal) =>
    new Promise((_, reject) => {
      const socket = setTimeout(() => {}, 10_000);
      signal.addEventListener("abort", () => {
        clearTimeout(socket);
        reject(signal.reason);
      });
    });
  assert.equal((await ollamaClient({ ...OLLAMA_DEFAULTS, timeout_ms: 5 }, slow).chat(msgs)).provider_error, "timeout: no reply within 5 ms");
});
