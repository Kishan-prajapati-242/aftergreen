// Hybrid search over failure-memory records: BM25 over document text, cosine
// similarity over embeddings, and reciprocal rank fusion of the two. Filters
// are applied before ranking, and BM25's statistics are those of the
// records left, so that nothing filtered out shapes a score.

import type { Post } from "../model.ts";
import type { Category } from "../types.ts";
import type { FixRelation } from "./record.ts";
import { normalize, words } from "./text.ts";

// A record as the index holds it (imports/memory/index/index.json).
export type IndexedRecord = {
  id: string;
  repo: string;
  split: "memory" | "eval";
  kind: "fix" | "rerun";
  failed_run_id: number;
  failed_created_at: string;
  passing_created_at: string; // when the fix ran
  duplicates: number[]; // failed run IDs of its duplicate pairs
  category: Category;
  fix_relation: FixRelation;
  tools: string[];
  document: string; // documentText, before normalization
};

export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
export const LIST_DEPTH = 50; // each list's top, fused
export const RRF_K = 60;

export type Scored = { id: string; score: number };

const byScore = (a: Scored, b: Scored) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// BM25 of query over docs (k1 1.2, b 0.75), with document frequencies and
// lengths taken over docs alone. Each distinct query word counts once. Only
// documents that share a word with the query are returned, best first.
export function bm25Rank(query: string, docs: { id: string; text: string }[]): Scored[] {
  const counted = docs.map((d) => {
    const tf = new Map<string, number>();
    const ws = words(d.text);
    for (const w of ws) tf.set(w, (tf.get(w) ?? 0) + 1);
    return { id: d.id, tf, length: ws.length };
  });
  const n = counted.length;
  if (n === 0) return [];
  const avg = counted.reduce((t, d) => t + d.length, 0) / n || 1;
  const qWords = [...new Set(words(query))];
  const df = new Map(qWords.map((w) => [w, counted.filter((d) => d.tf.has(w)).length]));
  const out: Scored[] = [];
  for (const d of counted) {
    let score = 0;
    for (const w of qWords) {
      const f = d.tf.get(w);
      if (!f) continue;
      const idf = Math.log(1 + (n - df.get(w)! + 0.5) / (df.get(w)! + 0.5));
      score += (idf * f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * d.length) / avg));
    }
    if (score > 0) out.push({ id: d.id, score });
  }
  return out.sort(byScore);
}

// v scaled to length 1.
export function unit(v: ArrayLike<number>): Float32Array {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const norm = Math.sqrt(s);
  if (!(norm > 0)) throw new Error("a zero vector cannot be normalized");
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
  return out;
}

// Cosine similarity of unit vectors, best first.
export function denseRank(query: Float32Array, docs: { id: string; vector: Float32Array }[]): Scored[] {
  return docs
    .map((d) => {
      if (d.vector.length !== query.length) throw new Error(`${d.id}: vector dimension ${d.vector.length}, query ${query.length}`);
      let s = 0;
      for (let i = 0; i < query.length; i++) s += query[i] * d.vector[i];
      return { id: d.id, score: s };
    })
    .sort(byScore);
}

// Reciprocal rank fusion: each list adds 1 / (k + rank) for its records,
// rank counted from 1. Ties go to the better best rank, then the ID.
export function rrf(lists: string[][], k = RRF_K): Scored[] {
  const score = new Map<string, number>();
  const best = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, i) => {
      score.set(id, (score.get(id) ?? 0) + 1 / (k + i + 1));
      best.set(id, Math.min(best.get(id) ?? Infinity, i + 1));
    });
  }
  return [...score.entries()]
    .map(([id, s]) => ({ id, score: s }))
    .sort((a, b) => b.score - a.score || best.get(a.id)! - best.get(b.id)! || (a.id < b.id ? -1 : 1));
}

export type SplitOption = "memory" | "memory+repo";

// before: only records whose fix ran before this time (null: no time
// filter). exclude: failed run IDs of the query's own pair and its
// duplicates; a record is left out when it is one of them or lists one as
// its duplicate. split "memory+repo" adds the eval split's records of repo.
export type SearchFilter = { before: string | null; exclude: number[]; split: SplitOption; repo: string | null };

export function candidates(records: IndexedRecord[], f: SearchFilter): IndexedRecord[] {
  if (f.split === "memory+repo" && f.repo === null) throw new Error('split "memory+repo" needs the query\'s repository');
  const before = f.before === null ? null : Date.parse(f.before);
  if (before !== null && Number.isNaN(before)) throw new Error(`not a time: ${f.before}`);
  const exclude = new Set(f.exclude);
  return records.filter(
    (r) =>
      (r.split === "memory" || (f.split === "memory+repo" && r.repo === f.repo)) &&
      (before === null || Date.parse(r.passing_created_at) < before) &&
      !exclude.has(r.failed_run_id) &&
      !r.duplicates.some((d) => exclude.has(d)),
  );
}

export type Mode = "bm25" | "dense" | "hybrid";
export const MODES: Mode[] = ["bm25", "dense", "hybrid"];

export type Hit = {
  record: IndexedRecord;
  score: number; // the mode's own score: BM25, cosine or fused
  bm25: { rank: number; score: number } | null; // within the BM25 list (hybrid: its top 50)
  dense: { rank: number; score: number } | null;
};

// The top k of the candidates for one mode. query.vector is a unit vector
// of the query's embedding; it is needed for dense and hybrid.
export function rank(cands: IndexedRecord[], vectors: Map<string, Float32Array>, query: { text: string; vector: Float32Array | null }, mode: Mode, k: number): Hit[] {
  const byId = new Map(cands.map((r) => [r.id, r]));
  const lex = mode === "dense" ? [] : bm25Rank(query.text, cands.map((r) => ({ id: r.id, text: r.document })));
  let sem: Scored[] = [];
  if (mode !== "bm25") {
    if (query.vector === null) throw new Error(`mode ${mode} needs the query's embedding`);
    sem = denseRank(
      query.vector,
      cands.map((r) => {
        const v = vectors.get(r.id);
        if (!v) throw new Error(`${r.id} has no vector`);
        return { id: r.id, vector: v };
      }),
    );
  }
  const depth = mode === "hybrid" ? LIST_DEPTH : Infinity;
  const lexTop = lex.slice(0, depth);
  const semTop = sem.slice(0, depth);
  const at = (list: Scored[], id: string) => {
    const i = list.findIndex((s) => s.id === id);
    return i < 0 ? null : { rank: i + 1, score: list[i].score };
  };
  const ranked = mode === "bm25" ? lexTop : mode === "dense" ? semTop : rrf([lexTop.map((s) => s.id), semTop.map((s) => s.id)]);
  return ranked.slice(0, k).map((s) => ({ record: byId.get(s.id)!, score: s.score, bm25: at(lexTop, s.id), dense: at(semTop, s.id) }));
}

// The query instruction of qwen3-embedding; documents get none.
export const QUERY_INSTRUCTION = "Instruct: Given the error lines of a failed CI job, retrieve past failures with the same cause\nQuery:";

// What is embedded: the normalized text, and for a query the instruction
// before it.
export const embeddingInput = (text: string, kind: "query" | "document"): string => (kind === "query" ? QUERY_INSTRUCTION : "") + normalize(text);

export type Embedder = (inputs: string[]) => Promise<Float32Array[]>;

// Ollama's /api/embed for model, each vector scaled to length 1.
export function ollamaEmbedder(baseUrl: string, model: string, post: Post, timeoutMs = 300_000): Embedder {
  return async (inputs) => {
    const res = await post(`${baseUrl}/api/embed`, JSON.stringify({ model, input: inputs }), AbortSignal.timeout(timeoutMs));
    if (res.status !== 200) throw new Error(`/api/embed: HTTP ${res.status}`);
    const body = JSON.parse(res.text);
    if (!Array.isArray(body.embeddings) || body.embeddings.length !== inputs.length) throw new Error("/api/embed returned another number of vectors");
    return body.embeddings.map((v: number[]) => unit(v));
  };
}
