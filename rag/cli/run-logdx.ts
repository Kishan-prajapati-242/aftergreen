// Runs every LogDx-CI case through the diagnosis pipeline and scores the
// results with LogDx-CI's own scorer, tools/evaluate_diagnosis.py.
//
//   node cli/run-logdx.ts [--run NAME] [--case CASE_ID] [--think true|false] [--budget BYTES] [--logdx DIR]
//
// Only a case's raw.log reaches the model, after collector/cmd/aftergreen-logprep
// has cleaned, redacted and selected its lines. case.json is read for its
// case_id and line_count only; ground_truth.json only when scoring, after every
// diagnosis is made. Case IDs, folder names and paths never enter a prompt.
//
// Prepared logs go to imports/prepared/<case_id>.json and are reused. A run
// lives in imports/runs/<NAME>/: results/<case_id>.json (the full result,
// written as each case finishes), contexts/<case_id>.txt (the scorer's
// context text), scores/, summary.md and summary.json. Rerunning with the same
// --run skips cases whose result has no provider error and redoes the rest;
// the scorer's input is rebuilt from results/ every time.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fromPrepared, scorerText } from "../src/context.ts";
import { diagnose, type DiagnoseResult } from "../src/diagnose.ts";
import { DIAGNOSER, logdxRows, METHODS, type LogdxRow, type Method } from "../src/logdx.ts";
import { OLLAMA_DEFAULTS, ollamaClient, type OllamaSettings } from "../src/model.ts";
import { promptSha256 } from "../src/prompt.ts";
import type { PreparedLog } from "../src/types.ts";
import { httpPost } from "./http.ts";
import { pipelineTable, scorerTable, selectionCoverage, summarizePipeline, summarizeScorer, table, type GroundTruth, type PipelineCase, type ScorerCase } from "./score.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const COLLECTOR = join(REPO, "collector");
const LOGPREP = join(COLLECTOR, "bin", "aftergreen-logprep");
const PREPARED = join(REPO, "imports", "prepared");
const RUNS = join(REPO, "imports", "runs");
const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;

type Split = { label: string; folder: string; root: "logdx" | "logdx-v2"; split: string; casesDir: string };

const SPLITS: Split[] = [
  { label: "dev", folder: "dev", root: "logdx", split: "dev", casesDir: "cases" },
  { label: "holdout", folder: "holdout", root: "logdx", split: "holdout", casesDir: "cases" },
  { label: "stress", folder: "stress", root: "logdx", split: "stress", casesDir: "cases" },
  { label: "v2/dev", folder: "v2/dev", root: "logdx-v2", split: "dev", casesDir: "cases/v2" },
  { label: "v2/holdout", folder: "v2/holdout", root: "logdx-v2", split: "holdout", casesDir: "cases/v2" },
  { label: "v2/stress", folder: "v2/stress", root: "logdx-v2", split: "stress", casesDir: "cases/v2" },
];

type Case = { id: string; split: Split; dir: string; lineCount: number };

type ResultFile = {
  case_id: string;
  split: string;
  finished_at: string;
  prepared: { line_count: number; selected_lines: number; budget: number; redactions: Record<string, number> };
  result: DiagnoseResult;
};

const readJson = (path: string): any => JSON.parse(readFileSync(path, "utf8"));

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

function discoverCases(logdx: string): Case[] {
  const cases: Case[] = [];
  for (const split of SPLITS) {
    const dir = join(logdx, "cases", split.folder);
    for (const name of readdirSync(dir).sort()) {
      const caseDir = join(dir, name);
      if (name.startsWith("_") || name.startsWith(".") || !statSync(caseDir).isDirectory()) continue;
      if (!NAME_RE.test(name)) throw new Error(`unexpected case folder name in ${split.label}`);
      for (const f of ["raw.log", "case.json", "ground_truth.json"]) {
        if (!existsSync(join(caseDir, f))) throw new Error(`${split.label}/${name}: ${f} is missing`);
      }
      const meta = readJson(join(caseDir, "case.json"));
      if (meta.case_id !== name || !Number.isInteger(meta.line_count)) throw new Error(`${split.label}/${name}: case.json does not match its folder`);
      cases.push({ id: name, split, dir: caseDir, lineCount: meta.line_count });
    }
  }
  const ids = new Set(cases.map((c) => c.id));
  if (ids.size !== cases.length) throw new Error("two splits hold cases with the same ID");
  return cases;
}

function prepare(c: Case, budget: number): PreparedLog {
  const path = join(PREPARED, `${c.id}.json`);
  if (!existsSync(path)) {
    execFileSync(LOGPREP, ["-budget", String(budget), "-out", path, join(c.dir, "raw.log")], { stdio: ["ignore", "ignore", "inherit"] });
  }
  const p: PreparedLog = readJson(path);
  if (p.budget !== budget) throw new Error(`imports/prepared/${c.id}.json was made with budget ${p.budget}, not ${budget}; remove it to prepare again`);
  return p;
}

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
      run: { type: "string" },
      case: { type: "string" },
      think: { type: "string", default: "true" },
      budget: { type: "string", default: "48000" },
      logdx: { type: "string", default: join(homedir(), "aftergreen-data", "LogDx") },
    },
  });
  const runName = values.run ?? `phase1-${localStamp(new Date())}`;
  const budget = Number(values.budget);
  if (!NAME_RE.test(runName)) throw new Error("--run: use letters, digits, dot, dash and underscore");
  if (!Number.isInteger(budget) || budget < 0) throw new Error("--budget must be a non-negative integer");
  if (values.think !== "true" && values.think !== "false") throw new Error("--think must be true or false");
  const logdx = resolve(values.logdx);
  const settings: OllamaSettings = { ...OLLAMA_DEFAULTS, think: values.think === "true" };

  console.log(`building ${LOGPREP}`);
  execFileSync("go", ["build", "-o", LOGPREP, "./cmd/aftergreen-logprep"], { cwd: COLLECTOR, env: { ...process.env, GOTOOLCHAIN: "local" }, stdio: "inherit" });

  const all = discoverCases(logdx);
  console.log(`${all.length} cases: ${SPLITS.map((s) => `${s.label} ${all.filter((c) => c.split === s).length}`).join(", ")}`);
  const selected = values.case === undefined ? all : all.filter((c) => c.id === values.case);
  if (selected.length === 0) throw new Error(`no case ${values.case}`);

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
    ollama_version: version,
    model: settings.model,
    model_digest: digest,
    think: settings.think,
    temperature: settings.temperature,
    seed: settings.seed,
    num_ctx: settings.num_ctx,
    num_predict: settings.num_predict,
    timeout_ms: settings.timeout_ms,
    budget,
    logdx_commit: git(logdx, "rev-parse", "HEAD"),
    prompt_sha256: await promptSha256(),
  };

  const runDir = join(RUNS, runName);
  for (const d of ["results", "contexts", "scores"]) mkdirSync(join(runDir, d), { recursive: true });
  const settingsPath = join(runDir, "settings.json");
  if (existsSync(settingsPath)) {
    if (JSON.stringify(readJson(settingsPath)) !== JSON.stringify(config)) throw new Error(`run ${runName} was made with other settings; start a new run`);
  } else writeAtomic(settingsPath, JSON.stringify(config, null, 2) + "\n");
  console.log(`run ${runName}: ${JSON.stringify(config)}`);

  const client = ollamaClient(settings, httpPost);
  for (const [i, c] of selected.entries()) {
    const p = prepared.get(c.id)!;
    const ctx = fromPrepared(p);
    writeAtomic(join(runDir, "contexts", `${c.id}.txt`), scorerText(ctx));
    const resultPath = join(runDir, "results", `${c.id}.json`);
    if (existsSync(resultPath) && readJson(resultPath).result.provider_error === null) {
      console.log(`[${i + 1}/${selected.length}] ${c.id}: done before, skipped`);
      continue;
    }
    const result = await diagnose(ctx, client);
    const record: ResultFile = {
      case_id: c.id,
      split: c.split.label,
      finished_at: new Date().toISOString(),
      prepared: { line_count: p.line_count, selected_lines: p.selected_lines, budget: p.budget, redactions: p.redactions },
      result,
    };
    writeAtomic(resultPath, JSON.stringify(record, null, 2) + "\n");
    const d = result.diagnosis;
    const status = result.provider_error ?? (d ? `${d.category} ${d.confidence}` : `parse failed: ${result.parse_error}`);
    console.log(
      `[${i + 1}/${selected.length}] ${c.id}: ${status} | evidence ${result.verified_evidence.length}/${d?.evidence.length ?? 0} verified | ` +
        `${(result.timings.total_ms / 1000).toFixed(1)} s | tokens ${result.usage.prompt_eval_count} in, ${result.usage.eval_count} out | attempts ${result.usage.attempts}`,
    );
  }

  score(logdx, runName, runDir, selected, prepared, config, mismatches);
}

function score(
  logdx: string,
  runName: string,
  runDir: string,
  cases: Case[],
  prepared: Map<string, PreparedLog>,
  config: Record<string, unknown>,
  mismatches: { case_id: string; logprep: number; case_json: number }[],
): void {
  const done = cases.filter((c) => existsSync(join(runDir, "results", `${c.id}.json`)));
  const results = new Map<string, ResultFile>(done.map((c) => [c.id, readJson(join(runDir, "results", `${c.id}.json`))]));

  // The scorer's input, rebuilt from results/.
  const runsRoot = join(logdx, "aftergreen-runs");
  const base = join(runsRoot, runName);
  if (!base.startsWith(runsRoot + sep)) throw new Error("unexpected run path");
  rmSync(base, { recursive: true, force: true });
  const files = new Map<string, LogdxRow[]>();
  for (const c of done) {
    const contextPath = join(runDir, "contexts", `${c.id}.txt`);
    const rows = logdxRows(c.id, results.get(c.id)!.result, { contextPath, contextText: readFileSync(contextPath, "utf8") });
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
  const scored = new Map<Method, Map<string, ScorerCase>>(METHODS.map((m) => [m, new Map()]));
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
    const pc: PipelineCase = {
      selection_coverage: selectionCoverage(gt, prepared.get(c.id)!),
      parse_failure: r.diagnosis === null && r.provider_error === null,
      provider_error: r.provider_error !== null,
      evidence_given: r.diagnosis?.evidence.length ?? 0,
      evidence_dropped: r.dropped_evidence.length,
      wall_ms: r.timings.total_ms,
      prompt_tokens: r.usage.prompt_eval_count,
      output_tokens: r.usage.eval_count,
    };
    pipeline.set(c.id, pc);
    const sc = (m: Method) => {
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
      scores: Object.fromEntries(METHODS.map((m) => [m, pick(sc(m))])),
    };
  });

  const groups = <T>(get: (c: Case) => T): [string, T[]][] => {
    const out: [string, T[]][] = SPLITS.filter((s) => done.some((c) => c.split === s)).map((s) => [s.label, done.filter((c) => c.split === s).map(get)]);
    out.push(["all", done.map(get)]);
    return out;
  };
  const scorerGroups = (m: Method) => groups((c) => scored.get(m)!.get(c.id)!);
  const pipelineGroups = groups((c) => pipeline.get(c.id)!);

  const summary = {
    run: runName,
    written_at: new Date().toISOString(),
    diagnoser: DIAGNOSER,
    settings: { ...config, python: execFileSync("python3", ["-I", "--version"], { encoding: "utf8" }).trim() },
    cases: done.length,
    notes: NOTES,
    line_count_mismatches: mismatches,
    methods: Object.fromEntries(METHODS.map((m) => [m, Object.fromEntries(scorerGroups(m).map(([label, cs]) => [label, { cases: cs.length, ...summarizeScorer(cs) }]))])),
    pipeline: Object.fromEntries(pipelineGroups.map(([label, cs]) => [label, summarizePipeline(cs)])),
    per_case: perCase,
  };
  writeAtomic(join(runDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");

  const s = config as { [k: string]: unknown };
  const md = [
    `# LogDx-CI run ${runName}`,
    "",
    `Diagnoser ${DIAGNOSER}: ${s.model} (digest ${s.model_digest}) on Ollama ${s.ollama_version}; think ${s.think}, temperature ${s.temperature}, seed ${s.seed}, num_ctx ${s.num_ctx}, num_predict ${s.num_predict}. Selection budget ${s.budget}. LogDx-CI commit ${s.logdx_commit}. prompt_sha256 ${s.prompt_sha256}. ${done.length} cases scored.`,
    "",
    ...NOTES.map((n) => `- ${n}`),
    "",
    ...METHODS.flatMap((m) => [`## ${m}`, "", scorerTable(scorerGroups(m)), ""]),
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
      ["case", "split", "expected", "category", "confidence", "selection coverage", "score raw", "score verified", "evidence verified/given", "wall s", "error"],
      perCase.map((c) => [
        c.case_id,
        c.split,
        String(c.expected_category),
        String(c.category),
        c.confidence === null ? "n/a" : String(c.confidence),
        c.selection_coverage === null ? "n/a" : c.selection_coverage.toFixed(3),
        String(c.scores[METHODS[0]].diagnosis_score_v1_1),
        String(c.scores[METHODS[1]].diagnosis_score_v1_1),
        `${c.evidence_verified}/${c.evidence_given}`,
        (c.wall_ms / 1000).toFixed(1),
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

const NOTES = [
  "The diagnoser sees raw.log only: its lines after cleaning, redaction and selection, with their original numbers. case.json, ground_truth.json, tags.json, case IDs and paths never reach the model.",
  "Quote validity is judged on the raw method, aftergreen-select-v1-raw, whose evidence is exactly what the model gave. aftergreen-select-v1 keeps only citations that passed the citation check, so its quote rate is not an independent measure.",
  "Each scorer cell is the mean of the scorer's per-case values, with the number of cases that had a value in parentheses. Forbidden-claim violations, abstention rate and confident error rate are fractions of cases; confident error uses the scorer's v1 rule.",
  "Selection coverage is the fraction of ground-truth evidence lines (evidence_spans and required_signals' evidence_lines) that the selection kept. It is computed when scoring and never shown to the model.",
  "Wall time is per case and includes a retry when the first reply did not parse. Tokens are Ollama's prompt_eval_count and eval_count summed over attempts; output tokens include thinking.",
  "A reply that never parsed is scored as a failed diagnosis: its rows carry provider_error \"parse_failed: ...\".",
];

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
