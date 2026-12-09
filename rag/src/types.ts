// Shared types: the diagnosis a model returns, and the prepared log that
// collector/cmd/aftergreen-logprep writes.

// LogDx-CI's thirteen root-cause categories.
export const CATEGORIES = [
  "test_assertion",
  "compile_error",
  "type_error",
  "lint_failure",
  "formatting_failure",
  "dependency_install",
  "docker_build",
  "github_actions_config",
  "permission_or_secret",
  "network_or_flaky",
  "timeout_or_oom",
  "unknown",
  "other",
] as const;

export type Category = (typeof CATEGORIES)[number];

export type Evidence = {
  start_line: number;
  end_line: number;
  quote: string;
  reason: string;
};

export type Diagnosis = {
  category: Category;
  summary: string;
  root_cause: string;
  confidence: number; // 0 to 1
  relevant_files: string[];
  relevant_tests: string[];
  evidence: Evidence[];
  suggested_fix: string;
};

// The JSON schema of Diagnosis, given to the model as its output format.
export const DIAGNOSIS_SCHEMA = {
  type: "object",
  properties: {
    category: { type: "string", enum: [...CATEGORIES] },
    summary: { type: "string" },
    root_cause: { type: "string" },
    confidence: { type: "number", minimum: 0, maximum: 1 },
    relevant_files: { type: "array", items: { type: "string" } },
    relevant_tests: { type: "array", items: { type: "string" } },
    evidence: {
      type: "array",
      items: {
        type: "object",
        properties: {
          start_line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
          quote: { type: "string" },
          reason: { type: "string" },
        },
        required: ["start_line", "end_line", "quote", "reason"],
        additionalProperties: false,
      },
    },
    suggested_fix: { type: "string" },
  },
  required: ["category", "summary", "root_cause", "confidence", "relevant_files", "relevant_tests", "evidence", "suggested_fix"],
  additionalProperties: false,
} as const;

// One original line of a prepared log (Go: logbundle.PreparedLine). text is
// absent for a line withheld by redaction or too long; cost, the line's share
// of the budget in Go's unit (bytes of its encoded line object), is present
// exactly when text is; reason is set for a line not selected.
export type PreparedLine = {
  n: number;
  selected: boolean;
  text?: string;
  cost?: number;
  reason?: "outside_selected_span" | "line_too_long" | "line_limit" | "redacted";
};

// A prepared log (Go: logbundle.Prepared).
export type PreparedLog = {
  line_count: number;
  budget: number;
  selected_lines: number;
  redactions: Record<string, number>;
  lines: PreparedLine[];
};
