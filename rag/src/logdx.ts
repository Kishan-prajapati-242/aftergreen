// Rows of LogDx-CI's schemas/diagnosis.schema.json from a diagnosis result:
// one with the evidence as the model gave it, one with verified evidence only.

import type { DroppedEvidence } from "./citations.ts";
import type { DiagnoseResult } from "./diagnose.ts";
import type { MethodName } from "./select.ts";
import type { Category, Evidence } from "./types.ts";

export const DIAGNOSER = "aftergreen-gemma4-26b";

// The two LogDx-CI context_method names of a method's rows: "<method>-raw"
// (evidence as the model gave it) and "<method>" (verified evidence only).
export function rowMethods(method: MethodName): { raw: string; verified: string } {
  return { raw: `${method}-raw`, verified: method };
}

export type LogdxRow = {
  case_id: string;
  context_method: string;
  diagnoser: string;
  mode: "root_cause_diagnosis";
  summary: string;
  root_cause_category: Category;
  root_cause: string;
  confidence: number;
  relevant_files: string[];
  relevant_tests: string[];
  evidence: { quote: string; reason: string }[];
  suggested_fix: string;
  input: { context_path: string; context_tokens_estimate: number };
  usage: { processing_tokens_estimate: number; output_tokens_estimate: number };
  metadata: {
    provider: string;
    model: string;
    prompt_sha256: string;
    runtime_ms: number;
    provider_error: string | null;
    cache_hit: false;
    dropped_citations: DroppedEvidence[];
  };
};

// LogDx-CI's estimate: characters / 4, rounded up.
export function estimateTokens(text: string): number {
  return Math.ceil([...text].length / 4);
}

// The provider_error a row carries: the provider's, or for a reply that
// never parsed, "parse_failed: <reason>", so that the scorer counts the case
// as a failed diagnosis.
export function rowError(r: DiagnoseResult): string | null {
  if (r.provider_error !== null) return r.provider_error;
  if (r.diagnosis === null) return `parse_failed: ${r.parse_error ?? "no diagnosis"}`;
  return null;
}

export function logdxRows(method: MethodName, caseId: string, r: DiagnoseResult, ctx: { contextPath: string; contextText: string }): [LogdxRow, LogdxRow] {
  const d = r.diagnosis;
  const names = rowMethods(method);
  const row = (contextMethod: string, evidence: Evidence[]): LogdxRow => ({
    case_id: caseId,
    context_method: contextMethod,
    diagnoser: DIAGNOSER,
    mode: "root_cause_diagnosis",
    summary: d?.summary ?? "",
    root_cause_category: d?.category ?? "unknown",
    root_cause: d?.root_cause ?? "",
    confidence: d?.confidence ?? 0,
    relevant_files: d?.relevant_files ?? [],
    relevant_tests: d?.relevant_tests ?? [],
    evidence: evidence.map((e) => ({ quote: e.quote, reason: e.reason })),
    suggested_fix: d?.suggested_fix ?? "",
    input: { context_path: ctx.contextPath, context_tokens_estimate: estimateTokens(ctx.contextText) },
    usage: { processing_tokens_estimate: r.usage.prompt_eval_count, output_tokens_estimate: r.usage.eval_count },
    metadata: {
      provider: r.provider,
      model: r.model,
      prompt_sha256: r.prompt_sha256,
      runtime_ms: r.timings.total_ms,
      provider_error: rowError(r),
      cache_hit: false,
      dropped_citations: r.dropped_evidence,
    },
  });
  return [row(names.raw, d?.evidence ?? []), row(names.verified, r.verified_evidence)];
}
