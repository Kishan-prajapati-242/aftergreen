// A rough retrieval check on the memory split, not an evaluation.
//
//   node cli/memory-check.ts [--k 5]
//
// For each memory-split record, the query text is built from its own
// excerpt (the pair's aftergreen-select-v2 context at the excerpt budget,
// checked against excerpt.txt), and searches the other memory-split records,
// its duplicates excluded and with no time filter, in each mode. It counts
// how often the top 5 holds a record of the same category and how often the
// top 1 shares at least one tool, each next to the rate a random top 5 or
// top 1 of the same records would get, and each split into same-repository
// and cross-repository hits. A query counts as a same-repository hit when
// such a record from its repository is in the top 5 (or is the top 1), and
// as a cross-repository hit when one from another repository is; for the
// top 5 it can be both. Writes imports/memory/retrieval-check.json and .md.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { modelText } from "../src/context.ts";
import { candidates, embeddingInput, MODES, ollamaEmbedder, rank, type IndexedRecord, type Mode } from "../src/memory/search.ts";
import { EXCERPT_BUDGET, queryText } from "../src/memory/text.ts";
import { selectV2 } from "../src/select.ts";
import type { PreparedLog } from "../src/types.ts";
import { readJson, writeAtomic } from "./cases.ts";
import { httpPost } from "./http.ts";
import { embeddingModel, loadIndex } from "./memory-build.ts";
import { loadPairs, MEMORY } from "./memory-records.ts";
import { table } from "./score.ts";

const BASE_URL = "http://127.0.0.1:11434";
const BATCH = 16;

// The chance that k records drawn at random from n hold at least one of m.
export function anyOf(n: number, m: number, k: number): number {
  let none = 1;
  for (let i = 0; i < Math.min(k, n); i++) none *= Math.max(0, n - m - i) / (n - i);
  return 1 - none;
}

type Three = { any: number; same_repo: number; cross_repo: number };

// One query's outcome in one mode, and what random picks would get.
export type QueryCheck = { top: string[]; category: Three; tool: Three | null };

// imports/memory/retrieval-check.json.
export type RetrievalCheck = {
  generated_at: string;
  k: number;
  index_built_at: string;
  embedding: { model: string; digest: string; dimension: number };
  queries: number;
  queries_with_tools: number;
  excerpt_mismatches: string[]; // records whose rebuilt context differs from excerpt.txt
  candidates: { min: number; max: number };
  query_chars: { mean: number; max: number };
  exit_line_only: number; // queries whose only lines are the step's non-zero exit
  summary: Record<Mode | "random", { category: Three; tool: Three }>;
  per_query: { id: string; repo: string; category: string; tools: string[]; candidates: number; random: { category: Three; tool: Three | null }; modes: Record<Mode, QueryCheck> }[];
};

const shares = (a: IndexedRecord, b: IndexedRecord) => b.tools.some((t) => a.tools.includes(t));

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { k: { type: "string", default: "5" } } });
  const k = Number(values.k);
  if (!Number.isInteger(k) || k < 1) throw new Error("--k must be a positive integer");
  const { index, vectors } = await loadIndex();
  const now = await embeddingModel(index.embedding.model);
  if (now.digest !== index.embedding.digest) throw new Error("the embedding model in Ollama is not the one the index was built with");
  const pairs = new Map(loadPairs().map((p) => [p.id, p]));
  const memory = index.records.filter((r) => r.split === "memory");

  const mismatches: string[] = [];
  const texts = memory.map((r) => {
    const pair = pairs.get(r.id);
    if (!pair) throw new Error(`${r.id}: no mined pair`);
    const p: PreparedLog = readJson(join(pair.dir, "prepared.json"));
    if (modelText(selectV2(p, EXCERPT_BUDGET)) !== readFileSync(join(pair.dir, "excerpt.txt"), "utf8").replace(/\n$/, "")) mismatches.push(r.id);
    return queryText(p);
  });
  const embed = ollamaEmbedder(BASE_URL, now.model, httpPost);
  const qv: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += BATCH) qv.push(...(await embed(texts.slice(i, i + BATCH).map((t) => embeddingInput(t, "query")))));

  const perQuery: RetrievalCheck["per_query"] = memory.map((r, qi) => {
    const cands = candidates(index.records, { before: null, exclude: [r.failed_run_id, ...r.duplicates], split: "memory", repo: null });
    const n = cands.length;
    const sameCat = cands.filter((c) => c.category === r.category);
    const tooled = cands.filter((c) => shares(r, c));
    const random = {
      category: { any: anyOf(n, sameCat.length, k), same_repo: anyOf(n, sameCat.filter((c) => c.repo === r.repo).length, k), cross_repo: anyOf(n, sameCat.filter((c) => c.repo !== r.repo).length, k) },
      tool: r.tools.length === 0 ? null : { any: tooled.length / n, same_repo: tooled.filter((c) => c.repo === r.repo).length / n, cross_repo: tooled.filter((c) => c.repo !== r.repo).length / n },
    };
    const modes = Object.fromEntries(
      MODES.map((mode) => {
        const hits = rank(cands, vectors, { text: texts[qi], vector: qv[qi] }, mode, k).map((h) => h.record);
        const cat = hits.filter((h) => h.category === r.category);
        const top = hits[0];
        const tool = r.tools.length === 0 ? null : { any: top && shares(r, top) ? 1 : 0, same_repo: top && shares(r, top) && top.repo === r.repo ? 1 : 0, cross_repo: top && shares(r, top) && top.repo !== r.repo ? 1 : 0 };
        const check: QueryCheck = {
          top: hits.map((h) => h.id),
          category: { any: cat.length > 0 ? 1 : 0, same_repo: cat.some((h) => h.repo === r.repo) ? 1 : 0, cross_repo: cat.some((h) => h.repo !== r.repo) ? 1 : 0 },
          tool,
        };
        return [mode, check];
      }),
    ) as Record<Mode, QueryCheck>;
    return { id: r.id, repo: r.repo, category: r.category, tools: r.tools, candidates: n, random, modes };
  });

  const withTools = perQuery.filter((q) => q.tools.length > 0);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((t, x) => t + x, 0) / xs.length : 0);
  const avg3 = (rows: Three[]): Three => ({ any: mean(rows.map((x) => x.any)), same_repo: mean(rows.map((x) => x.same_repo)), cross_repo: mean(rows.map((x) => x.cross_repo)) });
  const summary = {
    random: { category: avg3(perQuery.map((q) => q.random.category)), tool: avg3(withTools.map((q) => q.random.tool!)) },
    ...Object.fromEntries(MODES.map((m) => [m, { category: avg3(perQuery.map((q) => q.modes[m].category)), tool: avg3(withTools.map((q) => q.modes[m].tool!)) }])),
  } as RetrievalCheck["summary"];
  const chars = texts.map((t) => [...t].length);
  const out: RetrievalCheck = {
    generated_at: new Date().toISOString(),
    k,
    index_built_at: index.built_at,
    embedding: { model: index.embedding.model, digest: index.embedding.digest, dimension: index.embedding.dimension },
    queries: perQuery.length,
    queries_with_tools: withTools.length,
    excerpt_mismatches: mismatches,
    candidates: { min: Math.min(...perQuery.map((q) => q.candidates)), max: Math.max(...perQuery.map((q) => q.candidates)) },
    query_chars: { mean: Math.round(mean(chars)), max: Math.max(...chars) },
    exit_line_only: texts.filter((t) => t.split("\n").every((l) => /Process completed with exit code [1-9]/.test(l))).length,
    summary,
    per_query: perQuery,
  };
  writeAtomic(join(MEMORY, "retrieval-check.json"), JSON.stringify(out, null, 2) + "\n");

  const f = (x: number) => x.toFixed(3);
  const count = (m: Mode, key: keyof Three, which: "category" | "tool") => (which === "category" ? perQuery : withTools).filter((q) => (which === "category" ? q.modes[m].category : q.modes[m].tool!)[key] === 1).length;
  const rows = (which: "category" | "tool", n: number) =>
    MODES.map((m) => [m, ...(["any", "same_repo", "cross_repo"] as const).flatMap((key) => [`${f(summary[m][which][key])} (${count(m, key, which)}/${n})`, f(summary.random[which][key])])]);
  const head = ["mode", "any repository", "random", "same repository", "random", "other repository", "random"];
  const md = [
    "# Retrieval check on the memory split",
    "",
    "A rough check, not an evaluation. Each memory-split record's query text, built from its own excerpt, searches the other memory-split records (its duplicates excluded, no time filter). Random is the rate a random top 5 or top 1 of the same records would get, averaged over queries. A top 5 can hold both a same-repository and an other-repository hit.",
    "",
    `- queries: ${out.queries}; candidates per query: ${out.candidates.min} to ${out.candidates.max}`,
    `- query text: mean ${out.query_chars.mean} characters, max ${out.query_chars.max}; ${out.exit_line_only} queries hold only the non-zero exit line`,
    `- rebuilt contexts that differ from excerpt.txt: ${mismatches.length}`,
    `- embedding: ${out.embedding.model} (${out.embedding.digest}), dimension ${out.embedding.dimension}; index built ${out.index_built_at}`,
    "",
    `## Top ${k} holds a record of the same category (${out.queries} queries)`,
    "",
    table(head, rows("category", out.queries)),
    "",
    `## Top 1 shares at least one tool (${out.queries_with_tools} queries whose record names a tool)`,
    "",
    table(head, rows("tool", out.queries_with_tools)),
    "",
  ];
  writeAtomic(join(MEMORY, "retrieval-check.md"), md.join("\n"));
  console.log(md.join("\n"));
}

if (process.argv[1] === import.meta.filename) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
