// Compares the context methods' LogDx-CI runs, and LogDx-CI's own published
// runs, on the test split, the tuning split and all cases.
//
//   node cli/compare.ts --tail RUN --v1 RUN --v2 RUN --noise RUN
//     [--tail-fallback RUN] [--v1-fallback RUN] [--v2-fallback RUN] [--runs DIR] [--logdx DIR] [--note TEXT ...]
//
// RUN names a folder under DIR (imports/runs by default) written by
// run-logdx.ts; --noise is a second select-v2 run on the tuning split. A
// --<method>-fallback run reruns, with the fallback for cut-off replies, the
// cases that ended with a provider error in that method's run, and nothing
// else; it adds a "<method> + fallback" row: the method's run with those
// cases' results replaced. Writes
// DIR/compare/summary.md and summary.json. Per-case values are listed for
// tuning cases only; test cases appear in counts and means. Each --note is
// added to the Provenance section.

import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { rowMethods } from "../src/logdx.ts";
import type { MethodName } from "../src/select.ts";
import { discoverCases, GROUPS, readJson, RUNS, SPLITS, writeAtomic, type Group } from "./cases.ts";
import { cell, fmt, mean, SCORER_METRICS, table, type Mean, type ScorerCase } from "./score.ts";

type GroupName = Group | "all";
const GROUP_NAMES: GroupName[] = [...GROUPS, "all"];

// One case of one of our runs, from its summary.json.
export type RunCase = {
  case_id: string;
  split: string;
  selection_coverage: number | null;
  parse_failure: boolean;
  provider_error: boolean;
  provider_error_message?: string | null;
  fallback_fired?: boolean; // absent in runs made before the fallback
  evidence_given: number;
  evidence_dropped: number;
  wall_ms: number;
  prompt_tokens: number;
  output_tokens: number;
  thinking_chars: number;
  context_chars: number;
  scores: Record<string, ScorerCase>;
};

export type MethodSummary = {
  cases: number;
  diagnosis_score_v1_1: Mean;
  category_accuracy: Mean;
  critical_signal_recall: Mean;
  must_mention_coverage: Mean;
  valid_evidence_quote_rate: Mean; // raw rows
  confident_error_rate: Mean;
  abstention_rate: Mean;
  selection_coverage: Mean | null;
  context_chars: Mean | null;
  parse_failures: number | null;
  provider_errors: number | null;
  fallbacks_fired: number | null;
  citations_given: number | null;
  citations_dropped: number | null;
  wall_s: { mean: number | null; max: number | null } | null;
  prompt_tokens: Mean | null;
  output_tokens: Mean | null;
  thinking_chars: Mean | null;
};

const metric = (name: string) => SCORER_METRICS.find(([n]) => n === name)![1];

// Scorer metrics from verified rows, except the quote rate, from raw rows
// (for LogDx-CI's runs both are the same rows).
export function scorerSummary(verified: ScorerCase[], raw: ScorerCase[]) {
  const m = (cs: ScorerCase[], name: string) => mean(cs.map(metric(name)));
  return {
    cases: verified.length,
    diagnosis_score_v1_1: m(verified, "diagnosis_score_v1_1"),
    category_accuracy: m(verified, "category accuracy"),
    critical_signal_recall: m(verified, "critical signal recall"),
    must_mention_coverage: m(verified, "must-mention coverage"),
    valid_evidence_quote_rate: m(raw, "valid evidence quote rate"),
    confident_error_rate: m(verified, "confident error rate"),
    abstention_rate: m(verified, "abstention rate"),
  };
}

export function methodSummary(method: MethodName, cases: RunCase[]): MethodSummary {
  const names = rowMethods(method);
  const total = (f: (c: RunCase) => number) => cases.reduce((t, c) => t + f(c), 0);
  return {
    ...scorerSummary(
      cases.map((c) => c.scores[names.verified]),
      cases.map((c) => c.scores[names.raw]),
    ),
    selection_coverage: mean(cases.map((c) => c.selection_coverage)),
    context_chars: mean(cases.map((c) => c.context_chars)),
    parse_failures: cases.filter((c) => c.parse_failure).length,
    provider_errors: cases.filter((c) => c.provider_error).length,
    fallbacks_fired: cases.filter((c) => c.fallback_fired === true).length,
    citations_given: total((c) => c.evidence_given),
    citations_dropped: total((c) => c.evidence_dropped),
    wall_s: { mean: cases.length ? total((c) => c.wall_ms) / cases.length / 1000 : null, max: cases.length ? Math.max(...cases.map((c) => c.wall_ms)) / 1000 : null },
    prompt_tokens: mean(cases.map((c) => c.prompt_tokens)),
    output_tokens: mean(cases.map((c) => c.output_tokens)),
    thinking_chars: mean(cases.map((c) => c.thinking_chars)),
  };
}

export function referenceSummary(cases: ScorerCase[]): MethodSummary {
  return {
    ...scorerSummary(cases, cases),
    selection_coverage: null,
    context_chars: null,
    parse_failures: null,
    provider_errors: null,
    fallbacks_fired: null,
    citations_given: null,
    citations_dropped: null,
    wall_s: null,
    prompt_tokens: null,
    output_tokens: null,
    thinking_chars: null,
  };
}

// A method's cases with the fallback run's results in place of the cases
// that ended with a provider error. The fallback run must hold exactly those
// cases.
export function mergeFallback(base: RunCase[], fallback: RunCase[]): RunCase[] {
  const redo = new Set(base.filter((c) => c.provider_error).map((c) => c.case_id));
  const got = new Map(fallback.map((c) => [c.case_id, c]));
  if (got.size !== fallback.length || got.size !== redo.size || [...redo].some((id) => !got.has(id))) {
    throw new Error(`the fallback run must hold exactly the ${redo.size} cases that ended with a provider error`);
  }
  return base.map((c) => got.get(c.case_id) ?? c);
}

// How many cases A scores higher than, equal to and lower than B; cases
// either lacks a score for are counted apart.
export function pairCounts(a: Map<string, number | null>, b: Map<string, number | null>, ids: string[]) {
  const out = { higher: 0, equal: 0, lower: 0, no_score: 0 };
  for (const id of ids) {
    const x = a.get(id);
    const y = b.get(id);
    if (typeof x !== "number" || typeof y !== "number") out.no_score++;
    else if (x > y) out.higher++;
    else if (x < y) out.lower++;
    else out.equal++;
  }
  return out;
}

// Per-case differences between two runs of one method (second minus first).
export function noise(first: Map<string, number | null>, second: Map<string, number | null>, ids: string[]) {
  const per_case = ids.map((id) => {
    const a = first.get(id) ?? null;
    const b = second.get(id) ?? null;
    return { case_id: id, first: a, second: b, difference: a === null || b === null ? null : b - a };
  });
  const diffs = per_case.map((c) => c.difference).filter((d): d is number => d !== null);
  const abs = diffs.map(Math.abs);
  return {
    per_case,
    cases: ids.length,
    identical: diffs.filter((d) => d === 0).length,
    mean_difference: mean(diffs),
    mean_absolute_difference: mean(abs),
    max_absolute_difference: abs.length ? Math.max(...abs) : null,
  };
}

const MODELS: { diagnoser: string; label: string; methods: string[] }[] = [
  { diagnoser: "real-debugger-v1", label: "real-debugger-v1 (Claude Haiku 4.5)", methods: ["tail", "grep"] },
  { diagnoser: "real-debugger-v2", label: "real-debugger-v2 (Claude Sonnet 4.6)", methods: ["tail", "grep"] },
  { diagnoser: "real-debugger-v3", label: "real-debugger-v3 (gpt-5-mini)", methods: ["tail", "grep"] },
  { diagnoser: "real-agent-v1", label: "real-agent-v1 (a Claude Sonnet 4.6 agent)", methods: ["tail"] },
];

const OURS: { flag: "tail" | "v1" | "v2"; method: MethodName }[] = [
  { flag: "tail", method: "aftergreen-tail" },
  { flag: "v1", method: "aftergreen-select-v1" },
  { flag: "v2", method: "aftergreen-select-v2" },
];

// Settings that must be the same in every run compared.
const SHARED = ["ollama_version", "model", "model_digest", "think", "temperature", "seed", "num_ctx", "num_predict", "timeout_ms", "budget", "logdx_commit", "prompt_sha256", "select_sha256"];

function loadRun(runs: string, name: string): { settings: Record<string, unknown>; cases: RunCase[] } {
  const dir = join(runs, name);
  const summary = readJson(join(dir, "summary.json"));
  return { settings: readJson(join(dir, "settings.json")), cases: summary.per_case };
}

const sec = (v: number | null) => (v === null ? "n/a" : v.toFixed(1));
const opt = (m: Mean | null, digits = 3) => (m === null ? "n/a" : digits === 3 ? cell(m) : `${fmt(m.mean, digits)} (${m.n})`);
const num = (v: number | null) => (v === null ? "n/a" : String(v));

function scoreTable(rows: [string, MethodSummary][]): string {
  return table(
    ["method", "cases", "diagnosis_score_v1_1", "category accuracy", "critical signal recall", "must-mention coverage", "valid evidence quote rate (raw rows)", "confident error rate", "abstention rate", "selection coverage"],
    rows.map(([name, s]) => [
      name,
      String(s.cases),
      cell(s.diagnosis_score_v1_1),
      cell(s.category_accuracy),
      cell(s.critical_signal_recall),
      cell(s.must_mention_coverage),
      cell(s.valid_evidence_quote_rate),
      cell(s.confident_error_rate),
      cell(s.abstention_rate),
      opt(s.selection_coverage),
    ]),
  );
}

function pipelineTable(rows: [string, MethodSummary][]): string {
  return table(
    ["method", "cases", "mean context chars", "parse failures", "provider errors", "fallbacks fired", "citations given", "citations dropped", "mean wall s", "max wall s", "mean prompt tokens", "mean output tokens", "mean thinking chars"],
    rows.map(([name, s]) => [
      name,
      String(s.cases),
      opt(s.context_chars, 0),
      num(s.parse_failures),
      num(s.provider_errors),
      num(s.fallbacks_fired),
      num(s.citations_given),
      num(s.citations_dropped),
      sec(s.wall_s?.mean ?? null),
      sec(s.wall_s?.max ?? null),
      opt(s.prompt_tokens, 0),
      opt(s.output_tokens, 0),
      opt(s.thinking_chars, 0),
    ]),
  );
}

function main(): void {
  const { values } = parseArgs({
    options: {
      tail: { type: "string" },
      v1: { type: "string" },
      v2: { type: "string" },
      noise: { type: "string" },
      "tail-fallback": { type: "string" },
      "v1-fallback": { type: "string" },
      "v2-fallback": { type: "string" },
      runs: { type: "string", default: RUNS },
      note: { type: "string", multiple: true, default: [] },
      logdx: { type: "string", default: join(homedir(), "aftergreen-data", "LogDx") },
    },
  });
  for (const k of ["tail", "v1", "v2", "noise"] as const) if (!values[k]) throw new Error(`--${k} is required`);
  const logdx = resolve(values.logdx);
  const runsDir = resolve(values.runs);
  const all = discoverCases(logdx);
  const groupOf = new Map(all.map((c) => [c.id, c.split.group]));
  const ids = (g: GroupName) => all.filter((c) => g === "all" || c.split.group === g).map((c) => c.id);

  // Our runs: every case once, with the same settings apart from the method.
  const runs = OURS.map((o) => ({ ...o, name: values[o.flag]!, ...loadRun(runsDir, values[o.flag]!) }));
  const noiseRun = { name: values.noise!, ...loadRun(runsDir, values.noise!) };
  for (const r of [...runs, noiseRun]) {
    const expected = r === noiseRun ? "aftergreen-select-v2" : (r as (typeof runs)[number]).method;
    if (r.settings.method !== expected) throw new Error(`run ${r.name} used method ${r.settings.method}, not ${expected}`);
    for (const k of SHARED) {
      if (JSON.stringify(r.settings[k]) !== JSON.stringify(runs[0].settings[k])) throw new Error(`run ${r.name} differs from ${runs[0].name} in ${k}`);
    }
  }
  for (const r of runs) {
    const got = new Set(r.cases.map((c) => c.case_id));
    if (got.size !== all.length || all.some((c) => !got.has(c.id))) throw new Error(`run ${r.name} does not hold every case once`);
  }
  if (noiseRun.settings.cases !== "tuning" || noiseRun.cases.length !== ids("tuning").length) throw new Error(`run ${noiseRun.name} is not a run of the tuning split`);

  // Fallback runs: the same settings as the method's run, with the fallback on.
  const fallbacks = runs.flatMap((r) => {
    const name = values[`${r.flag}-fallback`];
    if (!name) return [];
    const f = { ...loadRun(runsDir, name), name };
    if (f.settings.method !== r.method) throw new Error(`run ${name} used method ${f.settings.method}, not ${r.method}`);
    if (f.settings.fallback !== true) throw new Error(`run ${name} was not made with the fallback`);
    for (const k of SHARED) {
      if (JSON.stringify(f.settings[k]) !== JSON.stringify(r.settings[k])) throw new Error(`run ${name} differs from ${r.name} in ${k}`);
    }
    return [{ method: r.method, label: `${r.method} + fallback`, name, cases: mergeFallback(r.cases, f.cases), rerun: f.cases }];
  });

  const byGroup = (cases: RunCase[], g: GroupName) => cases.filter((c) => g === "all" || groupOf.get(c.case_id) === g);
  const rowsOf = (g: GroupName): [string, MethodSummary][] =>
    runs.flatMap((r) => [
      [r.method, methodSummary(r.method, byGroup(r.cases, g))] as [string, MethodSummary],
      ...fallbacks.filter((f) => f.method === r.method).map((f) => [f.label, methodSummary(f.method, byGroup(f.cases, g))] as [string, MethodSummary]),
    ]);
  const ours = Object.fromEntries(GROUP_NAMES.map((g) => [g, Object.fromEntries(rowsOf(g))]));

  const scoreOf = (r: { cases: RunCase[] }, method: MethodName) =>
    new Map(r.cases.map((c) => [c.case_id, c.scores[rowMethods(method).verified].diagnosis_score_v1_1]));
  const pairs = [];
  for (let i = 0; i < runs.length; i++) {
    for (let j = i + 1; j < runs.length; j++) {
      pairs.push({ a: runs[i].method, b: runs[j].method, test: pairCounts(scoreOf(runs[i], runs[i].method), scoreOf(runs[j], runs[j].method), ids("test")) });
    }
  }
  const v2 = runs.find((r) => r.method === "aftergreen-select-v2")!;
  const noiseResult = noise(scoreOf(v2, v2.method), scoreOf(noiseRun, "aftergreen-select-v2"), ids("tuning"));

  // LogDx-CI's published runs, read per case from their eval files.
  const reference: { label: string; context: string; groups: Record<GroupName, MethodSummary> }[] = [];
  for (const model of MODELS) {
    const perMethod = new Map<string, Map<string, ScorerCase>>(model.methods.map((m) => [m, new Map()]));
    for (const split of SPLITS) {
      const evalFile = readJson(join(logdx, "results", split.label, `eval_diagnosis_${model.diagnoser}.json`));
      for (const block of evalFile.methods) {
        const into = perMethod.get(block.context_method);
        if (into) for (const c of block.cases) into.set(c.case_id, c);
      }
    }
    for (const m of model.methods) {
      const cs = perMethod.get(m)!;
      const missing = all.filter((c) => !cs.has(c.id));
      if (missing.length > 0) throw new Error(`${model.diagnoser} ${m} has no result for ${missing.length} cases`);
      reference.push({
        label: model.label,
        context: m,
        groups: Object.fromEntries(GROUP_NAMES.map((g) => [g, referenceSummary(ids(g).map((id) => cs.get(id)!))])) as Record<GroupName, MethodSummary>,
      });
    }
  }

  const s = runs[0].settings as Record<string, unknown>;
  const notes = [
    `Every method uses the same model, prompt and settings: ${s.model} (digest ${s.model_digest}) on Ollama ${s.ollama_version}, think ${s.think}, temperature ${s.temperature}, seed ${s.seed}, num_ctx ${s.num_ctx}, num_predict ${s.num_predict}, timeout ${s.timeout_ms} ms, prompt_sha256 ${s.prompt_sha256}, context budget ${s.budget} in Go's line cost. Only the context differs.`,
    "Test split: every case outside cases/dev and cases/v2/dev. Tuning split: cases/dev and cases/v2/dev.",
    "Scores are from LogDx-CI's scorer, tools/evaluate_diagnosis.py, on the verified rows (<method>: evidence that passed the citation check), except the valid evidence quote rate, which is from the raw rows (<method>-raw: evidence as the model gave it). Confident error uses the scorer's v1 rule. Each cell is a mean over the cases that had a value, with that number in parentheses.",
    "Selection coverage: the share of ground-truth evidence lines the context kept. Context chars: the log text the model was given, line numbers included. Tokens are Ollama's counts summed over attempts; output tokens include thinking. Thinking chars: the length of the thinking text.",
    "aftergreen-select-v1 is Go's selection, which also caps a context at 500 lines; aftergreen-tail and aftergreen-select-v2 are bounded by the budget alone.",
    ...(fallbacks.length > 0
      ? [
          `<method> + fallback: the method's run with each case that ended with a provider error run again with the fallback (a reply cut off at num_predict is followed by the same request with thinking off), all other cases as they were. Reruns: ${fallbacks.map((f) => `${f.name} (${f.rerun.length} cases, fallback fired in ${f.rerun.filter((c) => c.fallback_fired).length})`).join("; ")}. A rerun starts again from the first request, which can differ from the first run's.`,
        ]
      : []),
  ];
  const provenance = [
    "aftergreen-select-v2's signal list was written after the test cases' names and an earlier per-case selection coverage (which covered test cases too) had been seen, so its test-split selection coverage may be optimistic.",
    "Its windows, ranking and added formats were tuned on the eight tuning cases by selection coverage alone, with no model run, and frozen before its test-split coverage was computed. Test-split coverage was computed once, for all three methods, after that.",
    "No test case's ground truth, per-case score or model output was opened to make a decision.",
    ...values.note,
  ];

  const summary = {
    written_at: new Date().toISOString(),
    runs: Object.fromEntries([...runs.map((r) => [r.method, r.name]), ...fallbacks.map((f) => [f.label, f.name]), ["aftergreen-select-v2 noise", noiseRun.name]]),
    settings: Object.fromEntries(SHARED.map((k) => [k, s[k]])),
    notes,
    groups: ours,
    fallback: fallbacks.map((f) => ({
      method: f.method,
      run: f.name,
      cases: f.rerun.map((c) => c.case_id),
      fallback_fired: f.rerun.filter((c) => c.fallback_fired).length,
      provider_errors_after: f.rerun.filter((c) => c.provider_error).length,
    })),
    pairs_on_test: pairs,
    noise_on_tuning: noiseResult,
    reference: {
      label: "Published runs with paid models and LogDx's own contexts. These runs also received case metadata, including case IDs that often name the failure; ours sees the log only.",
      runs: reference,
    },
    provenance,
  };
  const outDir = join(runsDir, "compare");
  mkdirSync(outDir, { recursive: true });
  writeAtomic(join(outDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");

  const groupTitle: Record<GroupName, string> = { test: "Test split", tuning: "Tuning split", all: "All cases" };
  const md: string[] = ["# Context methods compared on LogDx-CI", "", ...notes.map((n) => `- ${n}`), ""];
  for (const g of GROUP_NAMES) {
    const rows = rowsOf(g);
    md.push(`## ${groupTitle[g]} (${ids(g).length} cases)`, "", scoreTable(rows), "", pipelineTable(rows), "");
  }
  md.push(
    "## Per-case comparison on the test split",
    "",
    "diagnosis_score_v1_1 of the verified rows, case by case.",
    "",
    table(
      ["A", "B", "A higher", "equal", "A lower", "no score"],
      pairs.map((p) => [p.a, p.b, String(p.test.higher), String(p.test.equal), String(p.test.lower), String(p.test.no_score)]),
    ),
    "",
    "## Noise: aftergreen-select-v2 run twice on the tuning split",
    "",
    `Runs ${v2.name} and ${noiseRun.name}, same settings. ${noiseResult.identical} of ${noiseResult.cases} cases scored the same; mean absolute difference ${fmt(noiseResult.mean_absolute_difference.mean)}, largest ${fmt(noiseResult.max_absolute_difference)}, mean difference (second minus first) ${fmt(noiseResult.mean_difference.mean)}.`,
    "",
    table(
      ["case", "first", "second", "difference"],
      noiseResult.per_case.map((c) => [c.case_id, fmt(c.first), fmt(c.second), fmt(c.difference)]),
    ),
    "",
    "## Reference: LogDx-CI's published runs",
    "",
    summary.reference.label,
    "",
    "Computed the same way from the per-case values in LogDx-CI's results/<split>/eval_diagnosis_<diagnoser>.json, over the same splits. The quote rate is from their rows as given. Selection coverage and pipeline numbers are n/a.",
    "",
  );
  for (const g of GROUP_NAMES) {
    md.push(`### ${groupTitle[g]} (${ids(g).length} cases)`, "", scoreTable(reference.map((r) => [`${r.label}, ${r.context}`, r.groups[g]])), "");
  }
  md.push("## Provenance", "", ...provenance.map((p) => `- ${p}`), "");
  writeAtomic(join(outDir, "summary.md"), md.join("\n"));
  console.log(md.join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
