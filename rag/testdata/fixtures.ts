// Shared test data.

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
