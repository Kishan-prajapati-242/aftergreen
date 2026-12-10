// Searches the failure memory for records like a failure.
//
//   node cli/memory-search.ts (--pair ID | --log FILE) [--before TIME] [--no-time-filter]
//     [--k 5] [--mode bm25|dense|hybrid] [--split memory|memory+repo] [--repo OWNER/REPO]
//
// --pair takes a mined pair, "<owner>__<repo>__<failed run ID>": its query
// text comes from its prepared log, and the failure's time is its failed
// run's. --log takes a job log, prepared by aftergreen-logprep, and needs
// --before (the failure's time) unless --no-time-filter is given. The query
// text (src/memory/text.ts) is taken from the aftergreen-select-v2 context.
//
// Before ranking, records are kept only when their fix ran before the
// failure's time (--before overrides it), when they are not the query's own
// pair or one of its duplicates, and when they are in the memory split, or
// with --split memory+repo also in the query's repository. Ranked records
// are printed with their scores, labels and the model's sentences; no raw
// log text is printed.

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { groupDuplicates } from "../src/memory/duplicates.ts";
import type { MemoryRecord } from "../src/memory/record.ts";
import { candidates, embeddingInput, MODES, ollamaEmbedder, rank, type Mode, type SearchFilter, type SplitOption } from "../src/memory/search.ts";
import { queryText } from "../src/memory/text.ts";
import type { PreparedLog } from "../src/types.ts";
import { buildLogprep, LOGPREP, readJson } from "./cases.ts";
import { httpPost } from "./http.ts";
import { embeddingModel, loadIndex } from "./memory-build.ts";
import { loadPairs, MEMORY } from "./memory-records.ts";

const BASE_URL = "http://127.0.0.1:11434";

// A mined pair's query: its text, its failure's time, and the failed run
// IDs of its duplicate group (its own included).
export function pairQuery(id: string): { text: string; failedAt: string; group: number[]; repo: string } {
  const pairs = loadPairs();
  const pair = pairs.find((p) => p.id === id);
  if (!pair) throw new Error(`no mined pair ${id}`);
  const group = groupDuplicates(pairs.map((p) => p.meta)).find((g) => [g.kept, ...g.duplicates].some((p) => p.failed_run.id === pair.meta.failed_run.id))!;
  const prepared: PreparedLog = readJson(join(pair.dir, "prepared.json"));
  return { text: queryText(prepared), failedAt: pair.meta.failed_run.created_at, group: [group.kept, ...group.duplicates].map((p) => p.failed_run.id), repo: pair.meta.repo };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      pair: { type: "string" },
      log: { type: "string" },
      before: { type: "string" },
      "no-time-filter": { type: "boolean", default: false },
      k: { type: "string", default: "5" },
      mode: { type: "string", default: "hybrid" },
      split: { type: "string", default: "memory" },
      repo: { type: "string" },
    },
  });
  if ((values.pair === undefined) === (values.log === undefined)) throw new Error("give --pair or --log");
  const mode = values.mode as Mode;
  if (!MODES.includes(mode)) throw new Error(`--mode must be one of: ${MODES.join(", ")}`);
  const split = values.split as SplitOption;
  if (split !== "memory" && split !== "memory+repo") throw new Error("--split must be memory or memory+repo");
  const k = Number(values.k);
  if (!Number.isInteger(k) || k < 1) throw new Error("--k must be a positive integer");
  if (values.before !== undefined && Number.isNaN(Date.parse(values.before))) throw new Error("--before must be an ISO time");
  if (values.before !== undefined && values["no-time-filter"]) throw new Error("give --before or --no-time-filter, not both");

  let text: string;
  let before: string | null;
  let exclude: number[] = [];
  let repo = values.repo ?? null;
  let label: string;
  if (values.pair !== undefined) {
    const q = pairQuery(values.pair);
    text = q.text;
    before = values["no-time-filter"] ? null : (values.before ?? q.failedAt);
    exclude = q.group;
    repo ??= q.repo;
    label = `pair ${values.pair}, failed ${q.failedAt}`;
  } else {
    if (values.before === undefined && !values["no-time-filter"]) throw new Error("--log needs --before (the failure's time) or --no-time-filter");
    before = values.before ?? null;
    buildLogprep();
    const tmp = join(MEMORY, ".tmp");
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    const out = join(tmp, `query-${process.pid}.json`);
    try {
      execFileSync(LOGPREP, ["-out", out, resolve(values.log!)], { stdio: ["ignore", "ignore", "inherit"] });
      text = queryText(readJson(out));
    } finally {
      rmSync(out, { force: true });
    }
    label = `log ${values.log}`;
  }

  const { index, vectors } = await loadIndex();
  let vector: Float32Array | null = null;
  if (mode !== "bm25") {
    const now = await embeddingModel(index.embedding.model);
    if (now.digest !== index.embedding.digest) throw new Error(`${now.model} in Ollama is not the model the index was built with; build the index again`);
    [vector] = await ollamaEmbedder(BASE_URL, now.model, httpPost)([embeddingInput(text, "query")]);
  }
  const filter: SearchFilter = { before, exclude, split, repo };
  const cands = candidates(index.records, filter);
  const hits = rank(cands, vectors, { text, vector }, mode, k);

  console.log(`query: ${label}; ${[...text].length} characters of log lines`);
  console.log(`mode ${mode}, split ${split}${split === "memory+repo" ? ` (${repo})` : ""}, ${before === null ? "no time filter" : `fixes before ${before}`}: ${cands.length} of ${index.records.length} records searched`);
  for (const [i, h] of hits.entries()) {
    const r = h.record;
    const rec: MemoryRecord = readJson(join(MEMORY, "records", `${r.id}.json`));
    const part = (name: string, s: { rank: number; score: number } | null) => (s ? `${name} #${s.rank} ${s.score.toFixed(3)}` : `${name} -`);
    console.log(`\n${i + 1}. ${r.id} (${r.split}, ${r.kind}) score ${h.score.toFixed(4)} | ${part("bm25", h.bm25)} | ${part("dense", h.dense)}`);
    console.log(`   ${r.category}, fix ${r.fix_relation}, tools ${r.tools.join(" ") || "-"}, fixed ${r.passing_created_at}`);
    console.log(`   symptom: ${rec.fields!.symptom}`);
    console.log(`   root cause: ${rec.fields!.root_cause}`);
    console.log(`   fix: ${rec.fields!.fix_summary}`);
  }
  if (hits.length === 0) console.log("no records");
}

if (process.argv[1] === import.meta.filename) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
