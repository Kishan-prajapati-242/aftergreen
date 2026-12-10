// Model clients. A client sends the chat messages and returns the reply's
// text, its thinking text, token counts and wall time. A provider failure is
// returned as provider_error, never thrown.

import type { ChatMessage } from "./prompt.ts";
import { DIAGNOSIS_SCHEMA } from "./types.ts";

export type ModelResponse = {
  content: string;
  thinking: string;
  prompt_eval_count: number;
  eval_count: number;
  done_reason: string;
  wall_ms: number;
  provider_error: string | null;
};

// Per-request options. think, when given, overrides the client's own
// thinking setting for this request.
export type ChatOptions = { think?: boolean };

export interface ModelClient {
  readonly provider: string;
  readonly model: string;
  chat(messages: ChatMessage[], options?: ChatOptions): Promise<ModelResponse>;
}

// An HTTP POST of a JSON body. The default uses fetch; a caller that needs
// replies slower than fetch's own header timeout passes another.
export type Post = (url: string, body: string, signal: AbortSignal) => Promise<{ status: number; text: string }>;

export const fetchPost: Post = async (url, body, signal) => {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal });
  return { status: res.status, text: await res.text() };
};

export type OllamaSettings = {
  baseUrl: string;
  model: string;
  think: boolean;
  temperature: number;
  seed: number;
  num_ctx: number;
  num_predict: number;
  timeout_ms: number;
  format?: object; // the reply's JSON schema; DIAGNOSIS_SCHEMA when absent
};

export const OLLAMA_DEFAULTS: OllamaSettings = {
  baseUrl: "http://127.0.0.1:11434",
  model: "gemma4:26b",
  think: true,
  temperature: 0,
  seed: 42,
  num_ctx: 49152,
  num_predict: 16384,
  timeout_ms: 20 * 60 * 1000,
};

// The /api/chat request body for these settings.
export function ollamaRequest(s: OllamaSettings, messages: ChatMessage[]): object {
  return {
    model: s.model,
    messages,
    stream: false,
    format: s.format ?? DIAGNOSIS_SCHEMA,
    think: s.think,
    options: { temperature: s.temperature, seed: s.seed, num_ctx: s.num_ctx, num_predict: s.num_predict },
  };
}

// A provider error from a request that never got a model reply: the
// connection failed, the server answered with an HTTP error, or the reply
// was not a chat response. Truncated output, a full context window and a
// timeout are outcomes of the settings, not of the transport.
export function isTransportError(error: string | null): boolean {
  return error !== null && /^(?:request_failed|http_\d|invalid_response)/.test(error);
}

function failed(error: string, wall_ms: number): ModelResponse {
  return { content: "", thinking: "", prompt_eval_count: 0, eval_count: 0, done_reason: "", wall_ms, provider_error: error };
}

// Prompt and output tokens within this many of num_ctx mean the context
// window was full.
export const CONTEXT_MARGIN = 64;

// Reads an /api/chat reply. done_reason "length" means the output hit
// num_predict: the reply is kept, as provider error output_truncated. Given
// num_ctx, a reply whose prompt and output tokens reach num_ctx -
// CONTEXT_MARGIN is kept as provider error context_overflow instead.
export function readOllamaReply(status: number, text: string, wall_ms: number, num_ctx?: number): ModelResponse {
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    return failed(status === 200 ? "invalid_response: the reply is not JSON" : `http_${status}`, wall_ms);
  }
  if (status !== 200) {
    const detail = typeof body?.error === "string" ? `: ${body.error.slice(0, 300)}` : "";
    return failed(`http_${status}${detail}`, wall_ms);
  }
  const m = body?.message;
  if (typeof m?.content !== "string") return failed("invalid_response: no message content", wall_ms);
  const r: ModelResponse = {
    content: m.content,
    thinking: typeof m.thinking === "string" ? m.thinking : "",
    prompt_eval_count: Number.isInteger(body.prompt_eval_count) ? body.prompt_eval_count : 0,
    eval_count: Number.isInteger(body.eval_count) ? body.eval_count : 0,
    done_reason: typeof body.done_reason === "string" ? body.done_reason : "",
    wall_ms,
    provider_error: null,
  };
  if (num_ctx !== undefined && r.prompt_eval_count + r.eval_count >= num_ctx - CONTEXT_MARGIN) r.provider_error = "context_overflow";
  else if (r.done_reason === "length") r.provider_error = "output_truncated";
  return r;
}

export function ollamaClient(settings: OllamaSettings, post: Post = fetchPost, now: () => number = () => performance.now()): ModelClient {
  return {
    provider: "ollama",
    model: settings.model,
    async chat(messages, options = {}) {
      const start = now();
      const signal = AbortSignal.timeout(settings.timeout_ms);
      const s = options.think === undefined ? settings : { ...settings, think: options.think };
      let res: { status: number; text: string };
      try {
        res = await post(`${settings.baseUrl}/api/chat`, JSON.stringify(ollamaRequest(s, messages)), signal);
      } catch (e) {
        const wall = Math.round(now() - start);
        if (signal.aborted) return failed(`timeout: no reply within ${settings.timeout_ms} ms`, wall);
        return failed(`request_failed: ${e instanceof Error ? e.message : String(e)}`, wall);
      }
      return readOllamaReply(res.status, res.text, Math.round(now() - start), settings.num_ctx);
    },
  };
}

// A client that returns the given replies in order and records each
// request's messages and options, for tests.
export function fakeClient(replies: Partial<ModelResponse>[]): ModelClient & { calls: ChatMessage[][]; options: ChatOptions[] } {
  const calls: ChatMessage[][] = [];
  const options: ChatOptions[] = [];
  return {
    provider: "fake",
    model: "fake-model",
    calls,
    options,
    async chat(messages, opts = {}) {
      calls.push(messages.map((m) => ({ ...m })));
      options.push({ ...opts });
      const r = replies[calls.length - 1];
      if (!r) throw new Error(`fake client: no reply ${calls.length}`);
      return { content: "", thinking: "", prompt_eval_count: 0, eval_count: 0, done_reason: "stop", wall_ms: 0, provider_error: null, ...r };
    },
  };
}
