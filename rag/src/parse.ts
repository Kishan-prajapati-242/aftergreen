// Parsing and validating a model's JSON reply, with one retry that tells the
// model what was wrong, and the fallback for a reply cut off at the output
// limit.

import type { ChatOptions, ModelClient, ModelResponse } from "./model.ts";
import { retryMessage, type ChatMessage } from "./prompt.ts";
import { CATEGORIES, type Category, type Diagnosis, type Evidence } from "./types.ts";

export type Parsed = { ok: true; diagnosis: Diagnosis } | { ok: false; error: string };

// The first balanced {...} in text, reading strings so that braces inside
// them do not count; null when there is none.
export function firstJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

function stripFences(text: string): string {
  const m = /^\s*```[a-zA-Z]*\s*\n([\s\S]*?)\n?```\s*$/.exec(text);
  return m ? m[1] : text;
}

// A reply checked into a value of type T, or the reason it could not be.
export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

// The JSON value of a reply: the whole reply, the inside of one code fence,
// or else the first {...} in it.
export function parseJsonReply(text: string): Validated<unknown> {
  const body = stripFences(text).trim();
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    const obj = firstJsonObject(body);
    if (obj === null) return { ok: false, error: "the reply holds no JSON object" };
    try {
      return { ok: true, value: JSON.parse(obj) };
    } catch {
      return { ok: false, error: "the reply's JSON object does not parse" };
    }
  }
}

export function parseDiagnosis(text: string): Parsed {
  const j = parseJsonReply(text);
  return j.ok ? validateDiagnosis(j.value) : j;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isLine = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;

// Checks every field and returns a Diagnosis holding only the known fields.
export function validateDiagnosis(v: unknown): Parsed {
  const fail = (error: string): Parsed => ({ ok: false, error });
  if (!isObject(v)) return fail("the reply is not a JSON object");
  for (const k of ["summary", "root_cause", "suggested_fix"] as const) {
    if (typeof v[k] !== "string") return fail(`${k} is missing or not a string`);
  }
  if (typeof v.category !== "string" || !(CATEGORIES as readonly string[]).includes(v.category)) {
    return fail(`category must be one of: ${CATEGORIES.join(", ")}`);
  }
  if (typeof v.confidence !== "number" || !Number.isFinite(v.confidence) || v.confidence < 0 || v.confidence > 1) {
    return fail("confidence must be a number from 0 to 1");
  }
  for (const k of ["relevant_files", "relevant_tests"] as const) {
    if (!isStringArray(v[k])) return fail(`${k} must be an array of strings`);
  }
  if (!Array.isArray(v.evidence)) return fail("evidence must be an array");
  const evidence: Evidence[] = [];
  for (const [i, e] of v.evidence.entries()) {
    if (!isObject(e)) return fail(`evidence[${i}] is not an object`);
    if (!isLine(e.start_line) || !isLine(e.end_line)) return fail(`evidence[${i}]: start_line and end_line must be positive integers`);
    if (e.start_line > e.end_line) return fail(`evidence[${i}]: start_line is after end_line`);
    if (typeof e.quote !== "string" || typeof e.reason !== "string") return fail(`evidence[${i}]: quote and reason must be strings`);
    evidence.push({ start_line: e.start_line, end_line: e.end_line, quote: e.quote, reason: e.reason });
  }
  return {
    ok: true,
    diagnosis: {
      category: v.category as Category,
      summary: v.summary as string,
      root_cause: v.root_cause as string,
      confidence: v.confidence,
      relevant_files: [...(v.relevant_files as string[])],
      relevant_tests: [...(v.relevant_tests as string[])],
      evidence,
      suggested_fix: v.suggested_fix as string,
    },
  };
}

export type Attempt = ModelResponse & { parse_error: string | null };

export type JsonOutcome<T> = {
  value: T | null;
  attempts: Attempt[];
  parse_error: string | null; // set when both attempts gave no usable value
  provider_error: string | null; // set when the provider failed; no retry follows
};

// Asks for a reply that parse accepts; when it does not, asks once more with
// the reason. Both requests are sent with the same options.
export async function requestJson<T>(client: ModelClient, messages: ChatMessage[], parse: (text: string) => Validated<T>, options: ChatOptions = {}): Promise<JsonOutcome<T>> {
  const attempts: Attempt[] = [];
  let sent = messages;
  for (let i = 0; i < 2; i++) {
    const r = await client.chat(sent, options);
    if (r.provider_error !== null) {
      attempts.push({ ...r, parse_error: null });
      return { value: null, attempts, parse_error: null, provider_error: r.provider_error };
    }
    const p = parse(r.content);
    attempts.push({ ...r, parse_error: p.ok ? null : p.error });
    if (p.ok) return { value: p.value, attempts, parse_error: null, provider_error: null };
    sent = [...messages, { role: "assistant", content: r.content }, retryMessage(p.error)];
  }
  return { value: null, attempts, parse_error: attempts[attempts.length - 1].parse_error, provider_error: null };
}

// An attempt, and whether it was sent by the fallback.
export type FallbackAttempt = Attempt & { fallback: boolean };

export type FallbackOutcome<T> = Omit<JsonOutcome<T>, "attempts"> & { fallback_fired: boolean; attempts: FallbackAttempt[] };

// requestJson, and when fallback is on and its reply was cut off at the
// output limit (provider error output_truncated), the same request once more
// with thinking off, whose outcome is kept.
export async function requestWithFallback<T>(client: ModelClient, messages: ChatMessage[], parse: (text: string) => Validated<T>, fallback: boolean): Promise<FallbackOutcome<T>> {
  const first = await requestJson(client, messages, parse);
  const fired = fallback && first.provider_error === "output_truncated";
  const outcome = fired ? await requestJson(client, messages, parse, { think: false }) : first;
  return {
    value: outcome.value,
    parse_error: outcome.parse_error,
    provider_error: outcome.provider_error,
    fallback_fired: fired,
    attempts: [...first.attempts.map((a) => ({ ...a, fallback: false })), ...(fired ? outcome.attempts.map((a) => ({ ...a, fallback: true })) : [])],
  };
}

// parseDiagnosis as requestJson takes it.
export function diagnosisReply(text: string): Validated<Diagnosis> {
  const p = parseDiagnosis(text);
  return p.ok ? { ok: true, value: p.diagnosis } : p;
}

export type DiagnosisOutcome = {
  diagnosis: Diagnosis | null;
  attempts: Attempt[];
  parse_error: string | null; // set when both attempts gave no usable diagnosis
  provider_error: string | null; // set when the provider failed; no retry follows
};

// Asks for a diagnosis; when the reply does not parse or validate, asks once
// more with the reason. Both requests are sent with the same options.
export async function requestDiagnosis(client: ModelClient, messages: ChatMessage[], options: ChatOptions = {}): Promise<DiagnosisOutcome> {
  const o = await requestJson(client, messages, diagnosisReply, options);
  return { diagnosis: o.value, attempts: o.attempts, parse_error: o.parse_error, provider_error: o.provider_error };
}
