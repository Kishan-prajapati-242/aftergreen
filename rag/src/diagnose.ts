// One diagnosis: context in, the model's diagnosis, its checked citations,
// usage and timings out.

import { checkCitations, type DroppedEvidence } from "./citations.ts";
import { contextStats, shownLines, type ContextStats, type LogContext } from "./context.ts";
import type { ModelClient } from "./model.ts";
import { requestDiagnosis, type Attempt } from "./parse.ts";
import { buildMessages, promptSha256 } from "./prompt.ts";
import type { Diagnosis, Evidence } from "./types.ts";

// An attempt, and whether it was sent by the fallback.
export type DiagnoseAttempt = Attempt & { fallback: boolean };

export type DiagnoseResult = {
  diagnosis: Diagnosis | null; // as the model gave it
  verified_evidence: Evidence[];
  dropped_evidence: DroppedEvidence[];
  parse_error: string | null;
  provider_error: string | null;
  fallback_fired: boolean; // the first reply was cut off, and the request was sent again with thinking off
  provider: string;
  model: string;
  usage: { prompt_eval_count: number; eval_count: number; thinking_chars: number; attempts: number }; // summed over attempts
  timings: { total_ms: number; model_ms: number };
  prompt_sha256: string;
  context: ContextStats;
  attempts: DiagnoseAttempt[]; // each reply's raw text and thinking
};

// fallback: when a reply is cut off at the output limit (provider error
// output_truncated), send the request once more with thinking off, and keep
// that outcome. On unless false.
export type DiagnoseOptions = { now?: () => number; fallback?: boolean };

export async function diagnose(ctx: LogContext, client: ModelClient, opts: DiagnoseOptions = {}): Promise<DiagnoseResult> {
  const now = opts.now ?? (() => performance.now());
  const start = now();
  const messages = buildMessages(ctx);
  const first = await requestDiagnosis(client, messages);
  const fallbackFired = first.provider_error === "output_truncated" && opts.fallback !== false;
  const outcome = fallbackFired ? await requestDiagnosis(client, messages, { think: false }) : first;
  const attempts: DiagnoseAttempt[] = [
    ...first.attempts.map((a) => ({ ...a, fallback: false })),
    ...(fallbackFired ? outcome.attempts.map((a) => ({ ...a, fallback: true })) : []),
  ];
  const check = outcome.diagnosis ? checkCitations(outcome.diagnosis.evidence, shownLines(ctx)) : { verified: [], dropped: [] };
  const sum = (f: (a: Attempt) => number) => attempts.reduce((t, a) => t + f(a), 0);
  return {
    diagnosis: outcome.diagnosis,
    verified_evidence: check.verified,
    dropped_evidence: check.dropped,
    parse_error: outcome.parse_error,
    provider_error: outcome.provider_error,
    fallback_fired: fallbackFired,
    provider: client.provider,
    model: client.model,
    usage: {
      prompt_eval_count: sum((a) => a.prompt_eval_count),
      eval_count: sum((a) => a.eval_count),
      thinking_chars: sum((a) => a.thinking.length),
      attempts: attempts.length,
    },
    timings: { total_ms: Math.round(now() - start), model_ms: sum((a) => a.wall_ms) },
    prompt_sha256: await promptSha256(),
    context: contextStats(ctx),
    attempts,
  };
}
