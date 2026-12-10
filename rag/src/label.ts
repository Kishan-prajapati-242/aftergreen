// Checks a drafted ground_truth.json: LogDx-CI's schema
// (schemas/ground_truth.schema.json), and that what it cites is in the
// case's log. Messages name fields and line numbers, never a label's text.

export const GT_CATEGORIES = [
  "test_assertion",
  "snapshot_diff",
  "compile_error",
  "type_error",
  "lint_error",
  "dependency_install",
  "docker_build",
  "github_actions_config",
  "permission_or_secret",
  "timeout_or_oom",
  "network_or_flaky",
  "generic_error",
  "unknown",
] as const;

export const SIGNAL_TYPES = [
  "failed_test",
  "stack_location",
  "assertion",
  "exception",
  "panic",
  "compile_error",
  "exit_code",
  "command",
  "package",
  "version",
  "diff",
  "annotation",
  "step_name",
  "job_name",
  "workflow_name",
] as const;

export const IMPORTANCE = ["critical", "important", "optional"] as const;

// A ground_truth.json as LogDx-CI's schema defines it. expected_abstention
// marks a case whose cause cannot be told from the log and the fix
// (category unknown).
export type Signal = {
  type: (typeof SIGNAL_TYPES)[number];
  importance: (typeof IMPORTANCE)[number];
  evidence_lines: [number, number][];
  value?: string;
  file?: string;
  line?: number;
  aliases?: string[];
};

export type Label = {
  root_cause: { summary: string; category: (typeof GT_CATEGORIES)[number] };
  required_signals: Signal[];
  relevant_files?: string[];
  relevant_tests?: string[];
  evidence_spans: { start_line: number; end_line: number; reason: string }[];
  expected_diagnosis: { must_mention: string[]; must_not_claim: string[] };
  expected_abstention?: boolean;
};

export type LabelCheck = { errors: string[]; warnings: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1;
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

// log: the case's lines by number, null for a withheld line; lineCount: the
// log's line count.
export function checkLabel(gt: unknown, log: Map<number, string | null>, lineCount: number): LabelCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObj(gt)) return { errors: ["not a JSON object"], warnings };
  const text = [...log.values()].filter((t): t is string => t !== null).join("\n");

  const lines = (where: string, a: unknown, b: unknown): number[] => {
    if (!isPosInt(a) || !isPosInt(b)) {
      errors.push(`${where}: line numbers must be integers of at least 1`);
      return [];
    }
    if (a > b) {
      errors.push(`${where}: starts after it ends`);
      return [];
    }
    if (b > lineCount) {
      errors.push(`${where}: line ${b} is past the log's ${lineCount} lines`);
      return [];
    }
    const out: number[] = [];
    for (let n = a; n <= b; n++) {
      if (log.get(n) === null) errors.push(`${where}: line ${n} is withheld in the log`);
      out.push(n);
    }
    return out;
  };

  const rc = gt.root_cause;
  if (!isObj(rc)) errors.push("root_cause: missing");
  else {
    if (!nonEmpty(rc.summary)) errors.push("root_cause.summary: must be a non-empty string");
    if (!(GT_CATEGORIES as readonly unknown[]).includes(rc.category)) errors.push("root_cause.category: not one of the schema's categories");
    if (rc.category === "unknown" && gt.expected_abstention !== true) warnings.push("root_cause.category is unknown but expected_abstention is not true");
  }
  if (gt.expected_abstention !== undefined && typeof gt.expected_abstention !== "boolean") errors.push("expected_abstention: must be a boolean");

  const sigs = gt.required_signals;
  if (!Array.isArray(sigs) || sigs.length === 0) errors.push("required_signals: needs at least one item");
  else
    sigs.forEach((s, i) => {
      const w = `required_signals[${i}]`;
      if (!isObj(s)) return errors.push(`${w}: not an object`);
      if (!(SIGNAL_TYPES as readonly unknown[]).includes(s.type)) errors.push(`${w}.type: not one of the schema's signal types`);
      if (!(IMPORTANCE as readonly unknown[]).includes(s.importance)) errors.push(`${w}.importance: must be critical, important or optional`);
      if (s.value !== undefined && !nonEmpty(s.value)) errors.push(`${w}.value: must be a non-empty string`);
      if (s.file !== undefined && !nonEmpty(s.file)) errors.push(`${w}.file: must be a non-empty string`);
      if (s.line !== undefined && !isPosInt(s.line)) errors.push(`${w}.line: must be an integer of at least 1`);
      if (!nonEmpty(s.value) && !nonEmpty(s.file)) errors.push(`${w}: has neither value nor file, so no diagnosis can mention it`);
      if (s.aliases !== undefined) {
        if (!Array.isArray(s.aliases)) errors.push(`${w}.aliases: must be an array`);
        else
          s.aliases.forEach((a, j) => {
            if (!nonEmpty(a)) errors.push(`${w}.aliases[${j}]: must be a non-empty string`);
            else if (!text.includes(a.trim())) errors.push(`${w}.aliases[${j}]: not in the log`);
          });
      }
      const ev = s.evidence_lines;
      const cited: number[] = [];
      if (!Array.isArray(ev) || ev.length === 0) errors.push(`${w}.evidence_lines: needs at least one range`);
      else
        ev.forEach((r, j) => {
          if (!Array.isArray(r) || r.length !== 2) return errors.push(`${w}.evidence_lines[${j}]: must be [start, end]`);
          cited.push(...lines(`${w}.evidence_lines[${j}]`, r[0], r[1]));
        });
      const needle = nonEmpty(s.value) ? s.value.trim() : nonEmpty(s.file) ? s.file.trim() : null;
      const field = nonEmpty(s.value) ? "value" : "file";
      if (needle !== null) {
        if (!text.includes(needle)) errors.push(`${w}.${field}: not in the log`);
        else if (cited.length > 0 && !cited.some((n) => (log.get(n) ?? "").includes(needle))) errors.push(`${w}.${field}: not on its evidence lines`);
      }
    });

  for (const k of ["relevant_files", "relevant_tests"]) {
    const v = gt[k];
    if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== "string"))) errors.push(`${k}: must be an array of strings`);
  }

  const spans = gt.evidence_spans;
  if (!Array.isArray(spans) || spans.length === 0) errors.push("evidence_spans: needs at least one item");
  else
    spans.forEach((s, i) => {
      const w = `evidence_spans[${i}]`;
      if (!isObj(s)) return errors.push(`${w}: not an object`);
      if (!nonEmpty(s.reason)) errors.push(`${w}.reason: must be a non-empty string`);
      lines(w, s.start_line, s.end_line);
    });

  const ed = gt.expected_diagnosis;
  if (!isObj(ed)) errors.push("expected_diagnosis: missing");
  else
    for (const k of ["must_mention", "must_not_claim"]) {
      const v = ed[k];
      if (!Array.isArray(v) || v.length === 0) {
        errors.push(`expected_diagnosis.${k}: needs at least one item`);
        continue;
      }
      v.forEach((x, j) => {
        if (!nonEmpty(x)) errors.push(`expected_diagnosis.${k}[${j}]: must be a non-empty string`);
        else if (k === "must_mention" && !text.includes(x.trim())) warnings.push(`expected_diagnosis.must_mention[${j}]: not in the log`);
      });
    }
  return { errors, warnings };
}

// The lines of numbered.txt ("<number>| <text>") by number; a withheld line
// ("[line withheld: ...]") is null.
export function parseNumbered(text: string): Map<number, string | null> {
  const out = new Map<number, string | null>();
  for (const line of text.split("\n")) {
    const m = /^(\d+)\| (.*)$/.exec(line);
    if (!m) continue;
    out.set(Number(m[1]), /^\[line withheld: [^\]]*\]$/.test(m[2]) ? null : m[2]);
  }
  return out;
}
