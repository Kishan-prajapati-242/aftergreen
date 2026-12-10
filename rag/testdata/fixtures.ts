// Shared test data.

import type { MemoryRecord, RecordFields } from "../src/memory/record.ts";
import type { MinedPair } from "../src/mining.ts";
import type { PreparedLog } from "../src/types.ts";

// Lines 1-2 outside the selection, 3-4 selected, 5 withheld, 6 selected,
// 7 too long, 8 outside. Costs are made up.
export function samplePrepared(): PreparedLog {
  return {
    line_count: 8,
    budget: 48000,
    selected_lines: 3,
    redactions: { "github-token": 1 },
    lines: [
      { n: 1, selected: false, text: "setup", cost: 23, reason: "outside_selected_span" },
      { n: 2, selected: false, text: "", cost: 18, reason: "outside_selected_span" },
      { n: 3, selected: true, text: "Error: token [REDACTED:github-token] rejected", cost: 63 },
      { n: 4, selected: true, text: "  at step   two", cost: 33 },
      { n: 5, selected: false, reason: "redacted" },
      { n: 6, selected: true, text: "##[error]Process completed with exit code 1.", cost: 62 },
      { n: 7, selected: false, reason: "line_too_long" },
      { n: 8, selected: false, text: "cleanup", cost: 25, reason: "outside_selected_span" },
    ],
  };
}

export function sampleDiagnosis(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    category: "test_assertion",
    summary: "A test failed.",
    root_cause: "expected 2, got 3",
    confidence: 0.8,
    relevant_files: ["src/a.ts"],
    relevant_tests: ["adds numbers"],
    evidence: [{ start_line: 3, end_line: 4, quote: "token [REDACTED:github-token] rejected at step two", reason: "the failure" }],
    suggested_fix: "Fix the sum.",
    ...over,
  };
}

// A made-up mined pair of the fictional repository acme/widgets.
export function samplePair(over: Partial<MinedPair> = {}): MinedPair {
  return {
    split: "memory",
    repo: "acme/widgets",
    workflow: { path: ".github/workflows/ci.yml", name: "CI" },
    event: "push",
    head_repository_fork: false,
    branch: "main",
    kind: "fix",
    failed_run: { id: 100, attempt: 1, created_at: "2026-10-01T10:00:00Z", head_sha: "a".repeat(40) },
    failed_job: { id: 1000, name: "test (ubuntu-latest)" },
    passing_run: { id: 110, created_at: "2026-10-01T12:00:00Z", head_sha: "b".repeat(40) },
    failures_between: 0,
    fix: {
      base: "a".repeat(40),
      head: "b".repeat(40),
      status: "ahead",
      ahead_by: 1,
      behind_by: 0,
      commits: [{ sha: "b".repeat(40), message: "Fix the off-by-one in sum()" }],
      files: [{ filename: "src/sum.ts", status: "modified", additions: 1, deletions: 1 }],
      patch: "diff --git a/src/sum.ts b/src/sum.ts\n@@ -1 +1 @@\n-return a + b + 1;\n+return a + b;\n",
      patch_bytes: 70,
      patch_cut: false,
    },
    prior_pass: null,
    prior_pass_compare: null,
    prior_pass_compare_missing: "no_prior_pass",
    log: { bytes: 1000, line_count: 40, redactions: {} },
    excerpt: { method: "aftergreen-select-v2", budget: 12000, lines_shown: 3, gaps: 1 },
    mined_at: "2026-12-01T00:00:00Z",
    ...over,
  };
}

// A made-up record: fields over the defaults, and file-level overrides.
export function sampleRecord(id: number, fields: Partial<RecordFields> = {}, over: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: `acme__widgets__${id}`,
    repo: "acme/widgets",
    split: "memory",
    kind: "fix",
    workflow: { path: ".github/workflows/ci.yml", name: "CI" },
    failed_run: { id, created_at: "2026-10-01T10:00:00Z" },
    failed_job: { id: id * 10, name: "test" },
    passing_run: { id: id + 1, created_at: "2026-10-01T12:00:00Z" },
    duplicates: [],
    fields: {
      symptom: "A unit test failed.",
      error_lines: [{ line: 3, quote: "AssertionError: expected 2, got 3" }],
      root_cause: "sum() added one too many.",
      fix_summary: "The fix removed the extra one.",
      fix_relation: "explains",
      category: "test_assertion",
      tools: ["vitest"],
      confidence: 0.8,
      ...fields,
    },
    error_lines_given: 1,
    error_lines_dropped: [],
    redaction: { rules: "test", fields_changed: 0 },
    parse_error: null,
    provider_error: null,
    fallback_fired: false,
    model: "fake-model",
    prompt_sha256: "0".repeat(64),
    usage: { prompt_eval_count: 100, eval_count: 50, thinking_chars: 10, attempts: 1 },
    timings: { total_ms: 2000, model_ms: 1900 },
    attempts: [],
    earlier: [],
    finished_at: "2026-12-01T00:00:00Z",
    ...over,
  };
}
