// Scoring-time helpers for run-logdx: selection coverage against LogDx-CI's
// ground truth, means with their n, and the summary tables. Ground truth is
// read only here, after every diagnosis is made.


export type GroundTruth = {
  root_cause?: { category?: string };
  evidence_spans?: { start_line: number; end_line: number }[];
  required_signals?: { evidence_lines?: [number, number][] }[];
};

// The line numbers ground truth cites: evidence_spans and every required
// signal's evidence_lines.
export function evidenceLines(gt: GroundTruth): number[] {
  const lines = new Set<number>();
  const add = (a: number, b: number) => {
    if (!Number.isInteger(a) || !Number.isInteger(b)) return;
    for (let n = a; n <= b; n++) lines.add(n);
  };
  for (const s of gt.evidence_spans ?? []) add(s.start_line, s.end_line);
  for (const sig of gt.required_signals ?? []) for (const [a, b] of sig.evidence_lines ?? []) add(a, b);
  return [...lines].sort((x, y) => x - y);
}

// The fraction of ground-truth evidence lines that a context kept, given the
// line numbers it shows; null when ground truth cites no line.
export function selectionCoverage(gt: GroundTruth, shown: { has(n: number): boolean }): number | null {
  const lines = evidenceLines(gt);
  if (lines.length === 0) return null;
  return lines.filter((n) => shown.has(n)).length / lines.length;
}

export type Mean = { mean: number | null; n: number };

export function mean(values: (number | null | undefined)[]): Mean {
  const pool = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  return { mean: pool.length ? pool.reduce((a, b) => a + b, 0) / pool.length : null, n: pool.length };
}

// One case in a scorer output file (eval_diagnosis_<diagnoser>.json).
export type ScorerCase = {
  case_id: string;
  category_accuracy: number | null;
  critical_signal_mention_recall: number | null;
  must_mention_coverage: number | null;
  forbidden_claim_violations: string[];
  valid_evidence_quote_rate: number | null;
  abstained: boolean;
  confident_error: boolean;
  diagnosis_score_v1_1: number | null;
  [k: string]: unknown;
};

export const SCORER_METRICS: [string, (c: ScorerCase) => number | null][] = [
  ["category accuracy", (c) => c.category_accuracy],
  ["critical signal recall", (c) => c.critical_signal_mention_recall],
  ["must-mention coverage", (c) => c.must_mention_coverage],
  ["forbidden-claim violations", (c) => (c.forbidden_claim_violations.length > 0 ? 1 : 0)],
  ["valid evidence quote rate", (c) => c.valid_evidence_quote_rate],
  ["abstention rate", (c) => (c.abstained ? 1 : 0)],
  ["confident error rate", (c) => (c.confident_error ? 1 : 0)],
  ["diagnosis_score_v1_1", (c) => c.diagnosis_score_v1_1],
];

// What the pipeline itself measured for one case.
export type PipelineCase = {
  selection_coverage: number | null;
  parse_failure: boolean;
  provider_error: boolean;
  fallback_fired: boolean;
  evidence_given: number;
  evidence_dropped: number;
  wall_ms: number;
  prompt_tokens: number;
  output_tokens: number;
  thinking_chars: number;
  context_chars: number;
};

export type PipelineSummary = {
  cases: number;
  selection_coverage: Mean;
  parse_failures: number;
  provider_errors: number;
  fallbacks_fired: number;
  evidence_given: number;
  evidence_dropped: number;
  wall_ms: { mean: number | null; max: number | null };
  prompt_tokens: Mean;
  output_tokens: Mean;
  thinking_chars: Mean;
  context_chars: Mean;
};

export function summarizePipeline(cases: PipelineCase[]): PipelineSummary {
  const count = (f: (c: PipelineCase) => boolean) => cases.filter(f).length;
  const total = (f: (c: PipelineCase) => number) => cases.reduce((t, c) => t + f(c), 0);
  return {
    cases: cases.length,
    selection_coverage: mean(cases.map((c) => c.selection_coverage)),
    parse_failures: count((c) => c.parse_failure),
    provider_errors: count((c) => c.provider_error),
    fallbacks_fired: count((c) => c.fallback_fired),
    evidence_given: total((c) => c.evidence_given),
    evidence_dropped: total((c) => c.evidence_dropped),
    wall_ms: { mean: mean(cases.map((c) => c.wall_ms)).mean, max: cases.length ? Math.max(...cases.map((c) => c.wall_ms)) : null },
    prompt_tokens: mean(cases.map((c) => c.prompt_tokens)),
    output_tokens: mean(cases.map((c) => c.output_tokens)),
    thinking_chars: mean(cases.map((c) => c.thinking_chars)),
    context_chars: mean(cases.map((c) => c.context_chars)),
  };
}

export function summarizeScorer(cases: ScorerCase[]): Record<string, Mean> {
  return Object.fromEntries(SCORER_METRICS.map(([name, f]) => [name, mean(cases.map(f))]));
}

export const fmt = (v: number | null, digits = 3) => (v === null ? "n/a" : v.toFixed(digits));
export const cell = (m: Mean) => `${fmt(m.mean)} (${m.n})`;

export function scorerTable(groups: [string, ScorerCase[]][]): string {
  const head = ["split", "cases", ...SCORER_METRICS.map(([name]) => name)];
  const rows = groups.map(([label, cases]) => {
    const s = summarizeScorer(cases);
    return [label, String(cases.length), ...SCORER_METRICS.map(([name]) => cell(s[name]))];
  });
  return table(head, rows);
}

export function pipelineTable(groups: [string, PipelineCase[]][]): string {
  const head = ["split", "cases", "selection coverage", "mean context chars", "parse failures", "provider errors", "fallbacks fired", "evidence given", "evidence dropped", "mean wall s", "max wall s", "mean prompt tokens", "mean output tokens", "mean thinking chars"];
  const rows = groups.map(([label, cases]) => {
    const s = summarizePipeline(cases);
    const secs = (ms: number | null) => (ms === null ? "n/a" : (ms / 1000).toFixed(1));
    return [
      label,
      String(s.cases),
      cell(s.selection_coverage),
      fmt(s.context_chars.mean, 0),
      String(s.parse_failures),
      String(s.provider_errors),
      String(s.fallbacks_fired),
      String(s.evidence_given),
      String(s.evidence_dropped),
      secs(s.wall_ms.mean),
      secs(s.wall_ms.max),
      fmt(s.prompt_tokens.mean, 0),
      fmt(s.output_tokens.mean, 0),
      fmt(s.thinking_chars.mean, 0),
    ];
  });
  return table(head, rows);
}

export function table(head: string[], rows: string[][]): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|");
  return [head, head.map(() => "---"), ...rows].map((r) => `| ${r.map(esc).join(" | ")} |`).join("\n");
}
