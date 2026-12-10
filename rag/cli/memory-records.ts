// Writes failure-memory records from the mined pairs with the local model.
//
//   node cli/memory-records.ts [--split memory|eval|all] [--pair ID ...] [--out DIR] [--stats-only]
//
// The mined pairs are read from imports/mining/<owner>__<repo>/<failed run ID>/.
// Pairs of one repository that share the passing run's commit, the workflow
// file and the failed job's name are duplicates (src/memory/duplicates.ts):
// the pair with the lowest failed run ID is kept and the others are listed
// in its record. <out>/duplicates.json holds the groups.
//
// Each kept pair's excerpt.txt, workflow and job names, fix (commit lines,
// files and patch, or the rerun) and the changes before the failure go to
// the model (src/memory/record.ts). The reply is validated like a diagnosis,
// with one retry, and a reply cut off at the output limit is sent once more
// with thinking off. Error lines whose quote is not in the excerpt line they
// name are dropped and counted. Every text field is redacted with the log
// rules (aftergreen-logprep -texts) before the record is written to
// <out>/records/<id>.json (MemoryRecord), as each pair finishes. Memory
// pairs go first, then eval pairs.
//
// <out>/settings.json holds the model, its digest, the prompt's hash and the
// settings. A rerun refuses other settings, skips pairs whose record
// validated, and redoes parse failures and provider errors. Three requests
// in a row that never reach the model stop the run. Progress lines show no
// record's content. <out>/record-stats.json and .md count the records per
// split; --stats-only rewrites them from what is on disk.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { groupDuplicates } from "../src/memory/duplicates.ts";
import {
  checkErrorLines,
  pairId,
  parseExcerpt,
  RECORD_SCHEMA,
  recordMessages,
  recordPromptSha256,
  recordReply,
  recordStats,
  type DuplicateRef,
  type MemoryRecord,
  type SplitRecordStats,
} from "../src/memory/record.ts";
import type { MinedPair } from "../src/mining.ts";
import { isTransportError, OLLAMA_DEFAULTS, ollamaClient, type OllamaSettings } from "../src/model.ts";
import { requestWithFallback } from "../src/parse.ts";
import { sha256Hex } from "../src/prompt.ts";
import { buildLogprep, readJson, redact, REPO, writeAtomic } from "./cases.ts";
import { httpPost } from "./http.ts";
import { MINING } from "./mine.ts";
import { table } from "./score.ts";

export const MEMORY = join(REPO, "imports", "memory");
const EXCERPT_BUDGET = 12000;
const SPLITS = ["memory", "eval"] as const;

export type Pair = { id: string; dir: string; meta: MinedPair };

// Every mined pair with a meta.json, ordered by ID.
export function loadPairs(mining = MINING): Pair[] {
  const pairs: Pair[] = [];
  for (const repoDir of readdirSync(mining).sort()) {
    const rd = join(mining, repoDir);
    if (!/^[^_.][^/]*__[^/]+$/.test(repoDir) || !statSync(rd).isDirectory()) continue;
    for (const name of readdirSync(rd).sort()) {
      const dir = join(rd, name);
      if (!/^\d+$/.test(name) || !existsSync(join(dir, "meta.json"))) continue;
      const meta: MinedPair = readJson(join(dir, "meta.json"));
      const id = pairId(meta.repo, meta.failed_run.id);
      if (`${repoDir}__${name}` !== id) throw new Error(`${repoDir}/${name}: meta.json names another pair`);
      pairs.push({ id, dir, meta });
    }
  }
  return pairs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const dupRef = (p: MinedPair): DuplicateRef => ({
  id: pairId(p.repo, p.failed_run.id),
  failed_run_id: p.failed_run.id,
  failed_job_id: p.failed_job.id,
  passing_run_id: p.passing_run.id,
  failed_created_at: p.failed_run.created_at,
});

// <out>/duplicates.json.
export type DuplicatesFile = {
  rule: string;
  pairs: Record<string, number>; // by split
  kept: Record<string, number>;
  groups_with_duplicates: Record<string, number>;
  pairs_removed: Record<string, number>;
  groups: { kept: string; duplicates: string[] }[]; // groups with duplicates only
};

// <out>/record-stats.json.
export type RecordStatsFile = {
  generated_at: string;
  settings: unknown;
  duplicates: Omit<DuplicatesFile, "groups" | "rule">;
  splits: Record<string, SplitRecordStats & { kept_pairs: number; records_missing: number }>;
};

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

function ollamaPs(): string {
  try {
    return execFileSync("ollama", ["ps"], { encoding: "utf8", timeout: 30_000 });
  } catch (e) {
    return `ollama ps failed: ${e instanceof Error ? e.message : String(e)}\n`;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      split: { type: "string", default: "all" },
      pair: { type: "string", multiple: true },
      out: { type: "string", default: MEMORY },
      "stats-only": { type: "boolean", default: false },
    },
  });
  const out = resolve(values.out);
  if (!out.startsWith(join(REPO, "imports") + "/")) throw new Error("--out must be under imports/");
  const split = values.split;
  if (split !== "all" && !(SPLITS as readonly string[]).includes(split)) throw new Error("--split must be memory, eval or all");
  const recordsDir = join(out, "records");
  const tmpDir = join(out, ".tmp");
  mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  const pairs = loadPairs();
  const groups = groupDuplicates(pairs.map((p) => p.meta));
  const bySplit = (f: (s: string) => number) => Object.fromEntries(SPLITS.map((s) => [s, f(s)]));
  const dups: DuplicatesFile = {
    rule: "pairs of one repository with the same passing run commit, workflow file and failed job name; the lowest failed run ID is kept",
    pairs: bySplit((s) => pairs.filter((p) => p.meta.split === s).length),
    kept: bySplit((s) => groups.filter((g) => g.kept.split === s).length),
    groups_with_duplicates: bySplit((s) => groups.filter((g) => g.kept.split === s && g.duplicates.length > 0).length),
    pairs_removed: bySplit((s) => groups.filter((g) => g.kept.split === s).reduce((t, g) => t + g.duplicates.length, 0)),
    groups: groups.filter((g) => g.duplicates.length > 0).map((g) => ({ kept: pairId(g.kept.repo, g.kept.failed_run.id), duplicates: g.duplicates.map((d) => pairId(d.repo, d.failed_run.id)) })),
  };
  writeAtomic(join(out, "duplicates.json"), JSON.stringify(dups, null, 2) + "\n");
  console.log(`${pairs.length} pairs; duplicate groups ${JSON.stringify(dups.groups_with_duplicates)}, pairs removed ${JSON.stringify(dups.pairs_removed)}, kept ${JSON.stringify(dups.kept)}`);

  const byId = new Map(pairs.map((p) => [p.id, p]));
  const kept = groups
    .map((g) => ({ pair: byId.get(pairId(g.kept.repo, g.kept.failed_run.id))!, duplicates: g.duplicates.map(dupRef) }))
    .sort((a, b) => SPLITS.indexOf(a.pair.meta.split) - SPLITS.indexOf(b.pair.meta.split) || (a.pair.id < b.pair.id ? -1 : 1));

  const settingsPath = join(out, "settings.json");
  if (!values["stats-only"]) {
    const named = values.pair;
    const missing = (named ?? []).filter((id) => !kept.some((k) => k.pair.id === id));
    if (missing.length > 0) throw new Error(`not a kept pair: ${missing.join(", ")}`);
    const todo = kept.filter((k) => (split === "all" || k.pair.meta.split === split) && (named === undefined || named.includes(k.pair.id)));

    const settings: OllamaSettings = { ...OLLAMA_DEFAULTS, format: RECORD_SCHEMA };
    const tags = await getJson(`${settings.baseUrl}/api/tags`);
    const config = {
      ollama_version: (await getJson(`${settings.baseUrl}/api/version`)).version,
      model: settings.model,
      model_digest: (tags.models ?? []).find((m: any) => m.name === settings.model || m.model === settings.model)?.digest ?? null,
      think: settings.think,
      fallback: true,
      temperature: settings.temperature,
      seed: settings.seed,
      num_ctx: settings.num_ctx,
      num_predict: settings.num_predict,
      timeout_ms: settings.timeout_ms,
      prompt_sha256: await recordPromptSha256(),
      schema_sha256: await sha256Hex(JSON.stringify(RECORD_SCHEMA)),
      excerpt: { method: "aftergreen-select-v2", budget: EXCERPT_BUDGET },
    };
    if (config.model_digest === null) throw new Error(`${settings.model} is not in Ollama`);
    if (existsSync(settingsPath)) {
      if (JSON.stringify(readJson(settingsPath)) !== JSON.stringify(config)) throw new Error(`${settingsPath} holds other settings; refusing to resume`);
    } else writeAtomic(settingsPath, JSON.stringify(config, null, 2) + "\n");
    console.log(`settings: ${JSON.stringify(config)}`);
    console.log(`building aftergreen-logprep`);
    buildLogprep();

    const client = ollamaClient(settings, httpPost);
    let sent = 0;
    let transportInRow = 0;
    for (const [i, { pair, duplicates }] of todo.entries()) {
      const tag = `[${i + 1}/${todo.length}] ${pair.id} (${pair.meta.split}, ${pair.meta.kind})`;
      const path = join(recordsDir, `${pair.id}.json`);
      const before: MemoryRecord | null = existsSync(path) ? readJson(path) : null;
      if (before?.fields) {
        console.log(`${tag}: recorded before, skipped`);
        continue;
      }
      const rec = await writeRecord(pair, duplicates, client, tmpDir, before);
      writeAtomic(path, JSON.stringify(rec, null, 2) + "\n");
      if (sent++ === 0) {
        const ps = ollamaPs();
        writeAtomic(join(out, "ollama-ps.txt"), ps);
        console.log(`ollama ps after the first request:\n${ps}`);
      }
      const status = rec.provider_error ?? (rec.fields ? "recorded" : `parse failed: ${rec.parse_error}`);
      console.log(
        `${tag}: ${status} | error lines ${rec.fields?.error_lines.length ?? 0}/${rec.error_lines_given} verified | ` +
          `fallback ${rec.fallback_fired ? "fired" : "not fired"} | ${(rec.timings.total_ms / 1000).toFixed(1)} s | ` +
          `tokens ${rec.usage.prompt_eval_count} in, ${rec.usage.eval_count} out | thinking ${rec.usage.thinking_chars} chars | attempts ${rec.usage.attempts}`,
      );
      transportInRow = isTransportError(rec.provider_error) ? transportInRow + 1 : 0;
      if (transportInRow === 3) throw new Error("three requests in a row did not reach the model; stopping");
    }
  }
  writeStats(out, kept, dups, existsSync(settingsPath) ? readJson(settingsPath) : null);
}

async function writeRecord(pair: Pair, duplicates: DuplicateRef[], client: ReturnType<typeof ollamaClient>, tmpDir: string, before: MemoryRecord | null): Promise<MemoryRecord> {
  const m = pair.meta;
  if (m.excerpt.budget !== EXCERPT_BUDGET) throw new Error(`${pair.id}: the excerpt was made with budget ${m.excerpt.budget}`);
  const excerpt = readFileSync(join(pair.dir, "excerpt.txt"), "utf8");
  const shown = parseExcerpt(excerpt);
  const start = performance.now();
  const outcome = await requestWithFallback(client, recordMessages(m, excerpt), recordReply(m.kind), true);
  let fields: MemoryRecord["fields"] = null;
  let dropped: MemoryRecord["error_lines_dropped"] = [];
  let redaction: MemoryRecord["redaction"] = null;
  const v = outcome.value;
  if (v) {
    const check = checkErrorLines(v.error_lines, shown);
    const texts = [v.symptom, v.root_cause, v.fix_summary, ...check.verified.map((e) => e.quote), ...check.dropped.map((e) => e.quote), ...v.tools];
    const red = redact(tmpDir, texts);
    let at = 3;
    const take = (n: number) => red.texts.slice(at, (at += n));
    const quotes = take(check.verified.length);
    const droppedQuotes = take(check.dropped.length);
    const tools = take(v.tools.length);
    fields = {
      ...v,
      symptom: red.texts[0],
      root_cause: red.texts[1],
      fix_summary: red.texts[2],
      error_lines: check.verified.map((e, i) => ({ line: e.line, quote: quotes[i] })),
      tools,
    };
    dropped = check.dropped.map((e, i) => ({ ...e, quote: droppedQuotes[i] }));
    redaction = { rules: red.rules, fields_changed: red.texts.filter((t, i) => t !== texts[i]).length };
  }
  const sum = (f: (a: (typeof outcome.attempts)[number]) => number) => outcome.attempts.reduce((t, a) => t + f(a), 0);
  return {
    id: pair.id,
    repo: m.repo,
    split: m.split,
    kind: m.kind,
    workflow: m.workflow,
    failed_run: { id: m.failed_run.id, created_at: m.failed_run.created_at },
    failed_job: m.failed_job,
    passing_run: { id: m.passing_run.id, created_at: m.passing_run.created_at },
    duplicates,
    fields,
    error_lines_given: v?.error_lines.length ?? 0,
    error_lines_dropped: dropped,
    redaction,
    parse_error: outcome.parse_error,
    provider_error: outcome.provider_error,
    fallback_fired: outcome.fallback_fired,
    model: client.model,
    prompt_sha256: await recordPromptSha256(),
    usage: {
      prompt_eval_count: sum((a) => a.prompt_eval_count),
      eval_count: sum((a) => a.eval_count),
      thinking_chars: sum((a) => a.thinking.length),
      attempts: outcome.attempts.length,
    },
    timings: { total_ms: Math.round(performance.now() - start), model_ms: sum((a) => a.wall_ms) },
    attempts: outcome.attempts.map((a) => ({
      fallback: a.fallback,
      done_reason: a.done_reason,
      prompt_eval_count: a.prompt_eval_count,
      eval_count: a.eval_count,
      thinking_chars: a.thinking.length,
      wall_ms: a.wall_ms,
      parse_error: a.parse_error,
      provider_error: a.provider_error,
    })),
    earlier: before ? [...before.earlier, { finished_at: before.finished_at, parse_error: before.parse_error, provider_error: before.provider_error }] : [],
    finished_at: new Date().toISOString(),
  };
}

function writeStats(out: string, kept: { pair: Pair }[], dups: DuplicatesFile, settings: unknown): void {
  const recordsDir = join(out, "records");
  const splits: RecordStatsFile["splits"] = {};
  for (const s of SPLITS) {
    const ids = kept.filter((k) => k.pair.meta.split === s).map((k) => k.pair.id);
    const recs: MemoryRecord[] = ids.filter((id) => existsSync(join(recordsDir, `${id}.json`))).map((id) => readJson(join(recordsDir, `${id}.json`)));
    splits[s] = { kept_pairs: ids.length, records_missing: ids.length - recs.length, ...recordStats(recs) };
  }
  const { groups: _g, rule: _r, ...dupCounts } = dups;
  const file: RecordStatsFile = { generated_at: new Date().toISOString(), settings, duplicates: dupCounts, splits };
  writeAtomic(join(out, "record-stats.json"), JSON.stringify(file, null, 2) + "\n");

  const kv = (o: Record<string, number>, n = Infinity) => {
    const e = Object.entries(o);
    return e.length === 0 ? "none" : e.slice(0, n).map(([k, c]) => `${k} ${c}`).join(", ") + (e.length > n ? `, and ${e.length - n} more` : "");
  };
  const md = ["# Failure-memory records", "", `Generated ${file.generated_at}.`, ""];
  md.push(
    "## Duplicates",
    "",
    table(
      ["split", "mined pairs", "groups with duplicates", "pairs removed", "pairs kept"],
      SPLITS.map((s) => [s, String(dups.pairs[s]), String(dups.groups_with_duplicates[s]), String(dups.pairs_removed[s]), String(dups.kept[s])]),
    ),
    "",
    "## Records",
    "",
  );
  const rows: [string, (x: RecordStatsFile["splits"][string]) => string][] = [
    ["kept pairs", (x) => String(x.kept_pairs)],
    ["records written", (x) => String(x.records)],
    ["validated", (x) => String(x.validated)],
    ["parse failures", (x) => String(x.parse_failures)],
    ["provider errors", (x) => kv(x.provider_errors)],
    ["fallbacks fired", (x) => String(x.fallbacks_fired)],
    ["records that failed on an earlier run", (x) => String(x.failed_before)],
    ["error lines given", (x) => String(x.error_lines.given)],
    ["error lines verified", (x) => String(x.error_lines.verified)],
    ["error lines dropped", (x) => `${x.error_lines.given - x.error_lines.verified} (${kv(x.error_lines.dropped)})`],
    ["records with no verified error line", (x) => String(x.error_lines.records_with_none_verified)],
    ["text fields changed by redaction", (x) => String(x.redaction_fields_changed)],
    ["kind", (x) => kv(x.kind)],
    ["fix_relation", (x) => kv(x.fix_relation)],
    ["category", (x) => kv(x.category)],
    ["mean confidence", (x) => (x.mean_confidence === null ? "-" : String(x.mean_confidence))],
    ["wall time s (mean, max, total)", (x) => (x.wall_s ? `${x.wall_s.mean}, ${x.wall_s.max}, ${x.wall_s.total}` : "-")],
  ];
  md.push(table(["", ...SPLITS], rows.map(([label, f]) => [label, ...SPLITS.map((s) => f(splits[s]))])), "");
  md.push("## Tools", "");
  for (const s of SPLITS) md.push(`- ${s}: ${kv(splits[s].tools)}`);
  md.push("");
  writeAtomic(join(out, "record-stats.md"), md.join("\n"));
  console.log(md.join("\n"));
}

if (process.argv[1] === import.meta.filename) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
