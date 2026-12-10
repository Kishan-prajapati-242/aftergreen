// Runs LogDx-CI cases through the diagnosis pipeline with one context method
// and scores the results with LogDx-CI's own scorer,
// tools/evaluate_diagnosis.py.
//
//   node cli/run-logdx.ts --method aftergreen-tail|aftergreen-select-v1|aftergreen-select-v2
//     [--run NAME] [--split tuning|test|all] [--case CASE_ID ...] [--think true|false] [--fallback true|false]
//     [--budget BYTES] [--logdx DIR]
//
// --case may be given more than once. --fallback (on by default, and only
// when thinking is on) sends a request whose reply was cut off at the output
// limit once more with thinking off (src/diagnose.ts).
//
// Only a case's raw.log reaches the model, after collector/cmd/aftergreen-logprep
// has cleaned and redacted its lines and the method has chosen some of them
// (src/select.ts). case.json is read for its case_id and line_count only;
// ground_truth.json only when scoring, after every diagnosis is made. Case
// IDs, folder names and paths never enter a prompt.
//
// Prepared logs go to imports/prepared/<case_id>.json and are reused. A run
// lives in imports/runs/<NAME>/: settings.json, results/<case_id>.json (the
// full result, written as each case finishes), contexts/<case_id>.txt (the
// scorer's context text), ollama-ps.txt (ollama ps after the run's first
// case), scores/, summary.md and summary.json. Rerunning with the same --run
// skips every case that has a result, and redoes those whose request never
// got a model reply (isTransportError) and those with no result; a run whose
// settings.json differs from the current settings is refused. The scorer's
// input is rebuilt from results/ every time. Progress lines show a tuning
// case's category and confidence, and nothing of a test case's diagnosis.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { scorerText, shownLines } from "../src/context.ts";
import { diagnose, type DiagnoseResult } from "../src/diagnose.ts";
import { DIAGNOSER, logdxRows, rowMethods, type LogdxRow } from "../src/logdx.ts";
import { isTransportError, OLLAMA_DEFAULTS, ollamaClient, type OllamaSettings } from "../src/model.ts";
import { promptSha256, sha256Hex } from "../src/prompt.ts";
import { isMethod, METHODS, methodContext, type MethodName } from "../src/select.ts";
import type { PreparedLog } from "../src/types.ts";
import { buildLogprep, discoverCases, inGroup, LOGPREP, NAME_RE, prepare, PREPARED, readJson, REPO, RUNS, SPLITS, writeAtomic, type Case, type Group } from "./cases.ts";
import { httpPost } from "./http.ts";
import { pipelineTable, scorerTable, selectionCoverage, summarizePipeline, summarizeScorer, table, type GroundTruth, type PipelineCase, type ScorerCase } from "./score.ts";

export type ResultFile = {
  case_id: string;
  split: string;
  method: MethodName;
  finished_at: string;
  prepared: { line_count: number; selected_lines: number; budget: number; redactions: Record<string, number> };
  result: DiagnoseResult;
};

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

function localStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      method: { type: "string" },
      run: { type: "string" },
      split: { type: "string", default: "all" },
      case: { type: "string", multiple: true },
      think: { type: "string", default: "true" },
      fallback: { type: "string", default: "true" },
      budget: { type: "string", default: "48000" },
      logdx: { type: "string", default: join(homedir(), "aftergreen-data", "LogDx") },
    },
  });
  if (values.method === undefined || !isMethod(values.method)) throw new Error(`--method must be one of: ${METHODS.join(", ")}`);
  const method: MethodName = values.method;
  const runName = values.run ?? `${method}-${localStamp(new Date())}`;
  const budget = Number(values.budget);
  if (!NAME_RE.test(runName)) throw new Error("--run: use letters, digits, dot, dash and underscore");
  if (!Number.isInteger(budget) || budget < 0) throw new Error("--budget must be a non-negative integer");
  if (values.think !== "true" && values.think !== "false") throw new Error("--think must be true or false");
  if (values.fallback !== "true" && values.fallback !== "false") throw new Error("--fallback must be true or false");
  const group = values.split as Group | "all";
  if (!["tuning", "test", "all"].includes(group)) throw new Error("--split must be tuning, test or all");
  const logdx = resolve(values.logdx);
  const settings: OllamaSettings = { ...OLLAMA_DEFAULTS, think: values.think === "true" };
  const fallback = settings.think && values.fallback === "true";

  console.log(`building ${LOGPREP}`);
  buildLogprep();

  const all = discoverCases(logdx);
  console.log(`${all.length} cases: ${SPLITS.map((s) => `${s.label} ${all.filter((c) => c.split === s).length}`).join(", ")}`);
  const named = values.case;
  const selected = all.filter((c) => inGroup(c, group) && (named === undefined || named.includes(c.id)));
  const missing = (named ?? []).filter((id) => !selected.some((c) => c.id === id));
  if (missing.length > 0) throw new Error(`no case ${missing.join(", ")} in ${group}`);
  if (selected.length === 0) throw new Error(`no case in ${group}`);

  mkdirSync(PREPARED, { recursive: true });
  const prepared = new Map<string, PreparedLog>();
  const mismatches: { case_id: string; logprep: number; case_json: number }[] = [];
  for (const c of selected) {
    const p = prepare(c, budget);
    prepared.set(c.id, p);
    if (p.line_count !== c.lineCount) mismatches.push({ case_id: c.id, logprep: p.line_count, case_json: c.lineCount });
  }
  console.log(mismatches.length === 0 ? `line_count matches case.json for all ${selected.length} cases` : `line_count mismatches: ${JSON.stringify(mismatches)}`);

  const version = (await getJson(`${settings.baseUrl}/api/version`)).version;
  const tags = await getJson(`${settings.baseUrl}/api/tags`);
  const digest = (tags.models ?? []).find((m: any) => m.name === settings.model || m.model === settings.model)?.digest ?? null;
  const config = {
    method,
    cases: named === undefined ? group : `${group}: ${selected.map((c) => c.id).join(", ")}`,
    ollama_version: version,
    model: settings.model,
    model_digest: digest,
    think: settings.think,
    fallback,
    temperature: settings.temperature,
    seed: settings.seed,
    num_ctx: settings.num_ctx,
    num_predict: settings.num_predict,
    timeout_ms: settings.timeout_ms,
    budget,
    logdx_commit: git(logdx, "rev-parse", "HEAD"),
    prompt_sha256: await promptSha256(),
    select_sha256: await sha256Hex(readFileSync(join(REPO, "rag", "src", "select.ts"), "utf8")),
  };

  const runDir = join(RUNS, runName);
  for (const d of ["results", "contexts", "scores"]) mkdirSync(join(runDir, d), { recursive: true });
  const settingsPath = join(runDir, "settings.json");
  if (existsSync(settingsPath)) {
    if (JSON.stringify(readJson(settingsPath)) !== JSON.stringify(config)) throw new Error(`run ${runName} was made with other settings; start a new run`);
  } else writeAtomic(settingsPath, JSON.stringify(config, null, 2) + "\n");
  console.log(`run ${runName}: ${JSON.stringify(config)}`);

  const client = ollamaClient(settings, httpPost);
  let diagnosed = 0;
  for (const [i, c] of selected.entries()) {
    const p = prepared.get(c.id)!;
    const ctx = methodContext(method, p, budget);
    writeAtomic(join(runDir, "contexts", `${c.id}.txt`), scorerText(ctx));
    const resultPath = join(runDir, "results", `${c.id}.json`);
    if (existsSync(resultPath) && !isTransportError(readJson(resultPath).result.provider_error)) {
      console.log(`[${i + 1}/${selected.length}] ${c.id}: done before, skipped`);
      continue;
    }
    const result = await diagnose(ctx, client, { fallback });
    if (diagnosed++ === 0) {
      const ps = ollamaPs();
      if (!existsSync(join(runDir, "ollama-ps.txt"))) writeAtomic(join(runDir, "ollama-ps.txt"), ps);
      console.log(`ollama ps after the first case:\n${ps}`);
    }
    const record: ResultFile = {
      case_id: c.id,
      split: c.split.label,
      method,
      finished_at: new Date().toISOString(),
      prepared: { line_count: p.line_count, selected_lines: p.selected_lines, budget: p.budget, redactions: p.redactions },
      result,
    };
    writeAtomic(resultPath, JSON.stringify(record, null, 2) + "\n");
    const d = result.diagnosis;
    // A test case's diagnosis is not shown while a run is watched.
    const shown = c.split.group === "tuning" && d ? `${d.category} ${d.confidence} | evidence ${result.verified_evidence.length}/${d.evidence.length} verified` : "diagnosed";
    const status = result.provider_error ?? (d ? shown : `parse failed: ${result.parse_error}`);
    console.log(
      `[${i + 1}/${selected.length}] ${c.id}: ${status} | fallback ${result.fallback_fired ? "fired" : "not fired"} | ` +
        `${(result.timings.total_ms / 1000).toFixed(1)} s | tokens ${result.usage.prompt_eval_count} in, ${result.usage.eval_count} out | ` +
        `thinking ${result.usage.thinking_chars} chars | attempts ${result.usage.attempts}`,
    );
  }

  score(logdx, method, runName, runDir, selected, prepared, budget, config, mismatches);
}

// ollama ps, which shows the loaded model's context size and where it runs.
function ollamaPs(): string {
  try {
    return execFileSync("ollama", ["ps"], { encoding: "utf8", timeout: 30_000 });
  } catch (e) {
    return `ollama ps failed: ${e instanceof Error ? e.message : String(e)}\n`;
  }
}

function score(
  logdx: string,
  method: MethodName,
  runName: string,
  runDir: string,
  cases: Case[],
  prepared: Map<string, PreparedLog>,
  budget: number,
  config: Record<string, unknown>,
  mismatches: { case_id: string; logprep: number; case_json: number }[],
): void {
  const names = rowMethods(method);
  const rowNames = [names.raw, names.verified];
  const done = cases.filter((c) => existsSync(join(runDir, "results", `${c.id}.json`)));
  // The scorer scores a case with no ground_truth.json against an empty
  // one, so no row is written for such a case.
  const unlabeled = done.filter((c) => !existsSync(join(c.dir, "ground_truth.json")));
  if (unlabeled.length > 0) throw new Error(`no ground_truth.json for ${unlabeled.map((c) => c.id).join(", ")}; refusing to write diagnosis rows`);
  const results = new Map<string, ResultFile>(done.map((c) => [c.id, readJson(join(runDir, "results", `${c.id}.json`))]));

  // The scorer's input, rebuilt from results/.
  const runsRoot = join(logdx, "aftergreen-runs");
  const base = join(runsRoot, runName);
  if (!base.startsWith(runsRoot + sep)) throw new Error("unexpected run path");
  rmSync(base, { recursive: true, force: true });
  const files = new Map<string, LogdxRow[]>();
  for (const c of done) {
    const contextPath = join(runDir, "contexts", `${c.id}.txt`);
    const rows = logdxRows(method, c.id, results.get(c.id)!.result, { contextPath, contextText: readFileSync(contextPath, "utf8") });
    for (const row of rows) {
      const path = join(base, c.split.root, c.split.split, "diagnoses", DIAGNOSER, `${row.context_method}.jsonl`);
      files.set(path, [...(files.get(path) ?? []), row]);
    }
  }
  for (const [path, rows] of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  }

  const scorer = join(logdx, "tools", "evaluate_diagnosis.py");
  const scored = new Map<string, Map<string, ScorerCase>>(rowNames.map((m) => [m, new Map()]));
  for (const split of SPLITS) {
    if (!done.some((c) => c.split === split)) continue;
    const resultsDir = join(base, split.root);
    const out = execFileSync("python3", ["-I", scorer, "--split", split.split, "--diagnoser", DIAGNOSER, "--cases-dir", join(logdx, split.casesDir), "--results-dir", resultsDir], { encoding: "utf8" });
    process.stdout.write(out);
    const evalPath = join(resultsDir, split.split, `eval_diagnosis_${DIAGNOSER}.json`);
    copyFileSync(evalPath, join(runDir, "scores", `${split.root}-${split.split}.eval_diagnosis_${DIAGNOSER}.json`));
    for (const block of readJson(evalPath).methods) {
      const m = scored.get(block.context_method);
      if (!m) throw new Error(`the scorer reported an unknown method ${block.context_method}`);
      for (const sc of block.cases) m.set(sc.case_id, sc);
    }
  }

  // Ground truth, for selection coverage and the per-case table.
  const pipeline = new Map<string, PipelineCase>();
  const perCase = done.map((c) => {
    const gt: GroundTruth = readJson(join(c.dir, "ground_truth.json"));
    const r = results.get(c.id)!.result;
    const ctx = methodContext(method, prepared.get(c.id)!, budget);
    const pc: PipelineCase = {
      selection_coverage: selectionCoverage(gt, shownLines(ctx)),
      parse_failure: r.diagnosis === null && r.provider_error === null,
      provider_error: r.provider_error !== null,
      fallback_fired: r.fallback_fired === true,
      evidence_given: r.diagnosis?.evidence.length ?? 0,
      evidence_dropped: r.dropped_evidence.length,
      wall_ms: r.timings.total_ms,
      prompt_tokens: r.usage.prompt_eval_count,
      output_tokens: r.usage.eval_count,
      thinking_chars: r.usage.thinking_chars,
      context_chars: r.context.model_chars,
    };
    pipeline.set(c.id, pc);
    const sc = (m: string) => {
      const s = scored.get(m)!.get(c.id);
      if (!s) throw new Error(`the scorer did not score ${c.id} for ${m}`);
      return s;
    };
    return {
      case_id: c.id,
      split: c.split.label,
      expected_category: gt.root_cause?.category ?? null,
      category: r.diagnosis?.category ?? null,
      confidence: r.diagnosis?.confidence ?? null,
      ...pc,
      evidence_verified: r.verified_evidence.length,
      drop_reasons: r.dropped_evidence.map((d) => d.drop_reason),
      parse_error: r.parse_error,
      provider_error_message: r.provider_error,
      attempts: r.usage.attempts,
      scores: Object.fromEntries(rowNames.map((m) => [m, pick(sc(m))])),
    };
  });

  const groups = <T>(get: (c: Case) => T): [string, T[]][] => {
    const out: [string, T[]][] = SPLITS.filter((s) => done.some((c) => c.split === s)).map((s) => [s.label, done.filter((c) => c.split === s).map(get)]);
    for (const g of ["test", "tuning"] as Group[]) {
      const inG = done.filter((c) => c.split.group === g);
      if (inG.length > 0) out.push([g, inG.map(get)]);
    }
    out.push(["all", done.map(get)]);
    return out;
  };
  const scorerGroups = (m: string) => groups((c) => scored.get(m)!.get(c.id)!);
  const pipelineGroups = groups((c) => pipeline.get(c.id)!);

  const summary = {
    run: runName,
    method,
    written_at: new Date().toISOString(),
    diagnoser: DIAGNOSER,
    settings: { ...config, python: execFileSync("python3", ["-I", "--version"], { encoding: "utf8" }).trim() },
    cases: done.length,
    notes: notes(method),
    line_count_mismatches: mismatches,
    methods: Object.fromEntries(rowNames.map((m) => [m, Object.fromEntries(scorerGroups(m).map(([label, cs]) => [label, { cases: cs.length, ...summarizeScorer(cs) }]))])),
    pipeline: Object.fromEntries(pipelineGroups.map(([label, cs]) => [label, summarizePipeline(cs)])),
    per_case: perCase,
  };
  writeAtomic(join(runDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");

  const s = config as { [k: string]: unknown };
  const md = [
    `# LogDx-CI run ${runName}`,
    "",
    `Context method ${method}. Diagnoser ${DIAGNOSER}: ${s.model} (digest ${s.model_digest}) on Ollama ${s.ollama_version}; think ${s.think}, fallback ${s.fallback}, temperature ${s.temperature}, seed ${s.seed}, num_ctx ${s.num_ctx}, num_predict ${s.num_predict}, timeout ${s.timeout_ms} ms. Context budget ${s.budget}. LogDx-CI commit ${s.logdx_commit}. prompt_sha256 ${s.prompt_sha256}, select_sha256 ${s.select_sha256}. ${done.length} cases scored (${s.cases}).`,
    "",
    ...notes(method).map((n) => `- ${n}`),
    "",
    ...rowNames.flatMap((m) => [`## ${m}`, "", scorerTable(scorerGroups(m)), ""]),
    "## Pipeline",
    "",
    pipelineTable(pipelineGroups),
    "",
    "## line_count check",
    "",
    mismatches.length === 0 ? `logprep's line_count equals case.json's line_count for all ${cases.length} cases.` : table(["case", "logprep", "case.json"], mismatches.map((x) => [x.case_id, String(x.logprep), String(x.case_json)])),
    "",
    "## Per case",
    "",
    table(
      ["case", "split", "expected", "category", "confidence", "selection coverage", "score raw", "score verified", "evidence verified/given", "wall s", "thinking chars", "fallback", "error"],
      perCase.map((c) => [
        c.case_id,
        c.split,
        String(c.expected_category),
        String(c.category),
        c.confidence === null ? "n/a" : String(c.confidence),
        c.selection_coverage === null ? "n/a" : c.selection_coverage.toFixed(3),
        String(c.scores[names.raw].diagnosis_score_v1_1),
        String(c.scores[names.verified].diagnosis_score_v1_1),
        `${c.evidence_verified}/${c.evidence_given}`,
        (c.wall_ms / 1000).toFixed(1),
        String(c.thinking_chars),
        c.fallback_fired ? "fired" : "",
        c.provider_error_message ?? (c.parse_error ? `parse failed: ${c.parse_error}` : ""),
      ]),
    ),
    "",
  ].join("\n");
  writeAtomic(join(runDir, "summary.md"), md);
  console.log(`wrote ${join(runDir, "summary.md")}`);
}

function pick(c: ScorerCase) {
  return {
    category_accuracy: c.category_accuracy,
    critical_signal_mention_recall: c.critical_signal_mention_recall,
    must_mention_coverage: c.must_mention_coverage,
    forbidden_claim_violations: c.forbidden_claim_violations,
    valid_evidence_quote_rate: c.valid_evidence_quote_rate,
    abstained: c.abstained,
    confident_error: c.confident_error,
    confident_error_v1_1: c.confident_error_v1_1,
    diagnosis_score_v1_1: c.diagnosis_score_v1_1,
  };
}

function notes(method: MethodName): string[] {
  const names = rowMethods(method);
  return [
    "The diagnoser sees raw.log only: its lines after cleaning and redaction, as the context method chose them, with their original numbers. case.json, ground_truth.json, tags.json, case IDs and paths never reach the model.",
    "Tuning cases are cases/dev and cases/v2/dev; every other case is a test case.",
    `Quote validity is judged on the raw method, ${names.raw}, whose evidence is exactly what the model gave. ${names.verified} keeps only citations that passed the citation check, so its quote rate is not an independent measure.`,
    "Each scorer cell is the mean of the scorer's per-case values, with the number of cases that had a value in parentheses. Forbidden-claim violations, abstention rate and confident error rate are fractions of cases; confident error uses the scorer's v1 rule.",
    "Selection coverage is the fraction of ground-truth evidence lines (evidence_spans and required_signals' evidence_lines) that the context kept. It is computed when scoring and never shown to the model.",
    "Wall time is per case and includes a retry when the first reply did not parse. Tokens are Ollama's prompt_eval_count and eval_count summed over attempts; output tokens include thinking. Thinking chars is the length of the thinking text, summed over attempts. Context chars is the length of the log text the model was given, line numbers included.",
    "Provider error context_overflow: prompt and output tokens reached num_ctx - 64. output_truncated: the output reached num_predict.",
    "Fallback: with fallback true, a reply cut off at num_predict (output_truncated) is followed by the same request with thinking off, and the case keeps that second outcome; its wall time, tokens and thinking chars include both. A run with fallback false keeps the cut-off reply.",
    "A reply that never parsed is scored as a failed diagnosis: its rows carry provider_error \"parse_failed: ...\".",
  ];
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
