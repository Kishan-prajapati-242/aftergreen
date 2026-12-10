import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeVectors, encodeVectors, indexedRecord } from "../src/memory/index.ts";
import { bm25Rank, candidates, denseRank, embeddingInput, ollamaEmbedder, QUERY_INSTRUCTION, rank, rrf, unit, type IndexedRecord } from "../src/memory/search.ts";
import type { Post } from "../src/model.ts";
import { sampleRecord } from "../testdata/fixtures.ts";

test("BM25 uses k1 1.2 and b 0.75, with statistics over the documents given", () => {
  const docs = [
    { id: "a", text: "alpha beta" },
    { id: "b", text: "beta gamma" },
    { id: "c", text: "delta" },
  ];
  const r = bm25Rank("alpha", docs.slice(0, 2));
  assert.deepEqual(r.map((s) => s.id), ["a"], "only documents sharing a word are ranked");
  assert.ok(Math.abs(r[0].score - Math.log(2)) < 1e-12, `${r[0].score}`); // idf ln(1 + 1.5/1.5); tf part 2.2 / 2.2
  const withC = bm25Rank("alpha", docs)[0].score;
  assert.ok(withC > r[0].score, "a third document changes the statistics");
  const both = bm25Rank("beta alpha alpha", docs);
  assert.deepEqual(both.map((s) => s.id), ["a", "b"]);
  assert.ok(Math.abs(bm25Rank("alpha alpha", docs)[0].score - withC) < 1e-12, "a repeated query word counts once");
  assert.deepEqual(bm25Rank("x", []), []);
});

test("BM25 matches across run-specific values once they are normalized", () => {
  const docs = [
    { id: "a", text: "pytest failed after 3.2s in /tmp/pytest-of-runner/x commit a1b2c3d4" },
    { id: "b", text: "cargo build failed" },
  ];
  assert.equal(bm25Rank("pytest failed after 9.9s in /tmp/other commit ffff1234", docs)[0].id, "a");
});

test("dense ranking is the cosine of unit vectors", () => {
  const q = unit([1, 0]);
  const r = denseRank(q, [
    { id: "x", vector: unit([0, 1]) },
    { id: "y", vector: unit([1, 1]) },
    { id: "z", vector: unit([3, 0]) },
  ]);
  assert.deepEqual(r.map((s) => s.id), ["z", "y", "x"]);
  assert.ok(Math.abs(r[1].score - Math.SQRT1_2) < 1e-6);
  assert.throws(() => denseRank(q, [{ id: "w", vector: unit([1, 0, 0]) }]), /dimension/);
  assert.throws(() => unit([0, 0]), /zero vector/);
});

test("reciprocal rank fusion adds 1 / (60 + rank) per list", () => {
  const r = rrf([
    ["a", "b", "c"],
    ["c", "a"],
  ]);
  assert.deepEqual(r.map((s) => s.id), ["a", "c", "b"]);
  assert.ok(Math.abs(r[0].score - (1 / 61 + 1 / 62)) < 1e-15);
  assert.deepEqual(rrf([["b"], ["a"]]).map((s) => s.id), ["a", "b"], "ties go to the ID");
  assert.deepEqual(rrf([["b", "c"], ["x", "a"], ["c"]]).map((s) => s.id).slice(0, 1), ["c"]);
});

const rec = (id: number, over: Partial<IndexedRecord> = {}): IndexedRecord => ({ ...indexedRecord(sampleRecord(id)), ...over });

test("filters: fixes before the failure only, never the query's pair or its duplicates, and the split", () => {
  const records = [
    rec(1, { passing_created_at: "2026-10-01T09:00:00Z" }),
    rec(2, { passing_created_at: "2026-10-01T10:00:00Z" }),
    rec(3, { passing_created_at: "2026-10-01T08:00:00Z", duplicates: [50] }),
    rec(4, { passing_created_at: "2026-10-01T08:00:00Z", split: "eval", repo: "acme/widgets" }),
    rec(5, { passing_created_at: "2026-10-01T08:00:00Z", split: "eval", repo: "acme/gadgets" }),
    rec(6, { passing_created_at: "2026-10-01T08:00:00Z" }),
  ];
  const ids = (f: Parameters<typeof candidates>[1]) => candidates(records, f).map((r) => r.failed_run_id);
  assert.deepEqual(ids({ before: "2026-10-01T10:00:00Z", exclude: [], split: "memory", repo: null }), [1, 3, 6], "a fix at the failure's time is not before it");
  assert.deepEqual(ids({ before: "2026-10-01T10:00:00Z", exclude: [6, 50], split: "memory", repo: null }), [1], "the pair itself, and a record holding a pair of its group as a duplicate");
  assert.deepEqual(ids({ before: null, exclude: [], split: "memory+repo", repo: "acme/widgets" }), [1, 2, 3, 4, 6]);
  assert.throws(() => candidates(records, { before: null, exclude: [], split: "memory+repo", repo: null }), /needs the query's repository/);
  assert.throws(() => candidates(records, { before: "yesterday", exclude: [], split: "memory", repo: null }), /not a time/);
});

test("rank: BM25, dense, and the fusion of both lists' top 50", () => {
  const records = [rec(1, { document: "pnpm lockfile outdated" }), rec(2, { document: "pytest assertion failed" }), rec(3, { document: "tsc type error" })];
  const vectors = new Map([
    ["acme__widgets__1", unit([1, 0, 0])],
    ["acme__widgets__2", unit([0, 1, 0])],
    ["acme__widgets__3", unit([0.6, 0, 0.8])],
  ]);
  const query = { text: "ERR_PNPM_OUTDATED_LOCKFILE in pnpm install", vector: unit([0, 0.2, 1]) };
  assert.deepEqual(rank(records, vectors, { ...query, vector: null }, "bm25", 5).map((h) => h.record.failed_run_id), [1]);
  assert.deepEqual(rank(records, vectors, query, "dense", 2).map((h) => h.record.failed_run_id), [3, 2]);
  const hybrid = rank(records, vectors, query, "hybrid", 3);
  assert.deepEqual(hybrid.map((h) => h.record.failed_run_id), [1, 3, 2], "first in BM25 and third in dense beats first in dense alone");
  assert.equal(hybrid[0].bm25!.rank, 1);
  assert.equal(hybrid[0].dense!.rank, 3);
  assert.ok(Math.abs(hybrid[0].score - (1 / 61 + 1 / 63)) < 1e-15);
  assert.equal(hybrid[1].bm25, null);
  assert.throws(() => rank(records, vectors, { ...query, vector: null }, "dense", 1), /needs the query's embedding/);
});

test("queries get the instruction, documents none, and both are normalized", () => {
  assert.equal(QUERY_INSTRUCTION, "Instruct: Given the error lines of a failed CI job, retrieve past failures with the same cause\nQuery:");
  assert.equal(embeddingInput("exit code 2", "query"), QUERY_INSTRUCTION + "exit code <num>");
  assert.equal(embeddingInput("exit code 2", "document"), "exit code <num>");
});

test("the Ollama embedder sends the inputs and returns unit vectors", async () => {
  const sent: { url: string; body: string }[] = [];
  const post: Post = async (url, body) => {
    sent.push({ url, body });
    return { status: 200, text: JSON.stringify({ embeddings: [[3, 4], [0, 2]] }) };
  };
  const vs = await ollamaEmbedder("http://x", "m", post)(["a", "b"]);
  assert.deepEqual(sent, [{ url: "http://x/api/embed", body: JSON.stringify({ model: "m", input: ["a", "b"] }) }]);
  assert.deepEqual(vs.map((v) => [...v]), [[0.6000000238418579, 0.800000011920929], [0, 1]]);
  await assert.rejects(ollamaEmbedder("http://x", "m", async () => ({ status: 200, text: '{"embeddings":[[1]]}' }))(["a", "b"]), /another number of vectors/);
  await assert.rejects(ollamaEmbedder("http://x", "m", async () => ({ status: 500, text: "" }))(["a"]), /HTTP 500/);
});

test("the index keeps a record's filter fields and document, and its vectors round-trip", () => {
  const r = indexedRecord(sampleRecord(7, {}, { duplicates: [{ id: "acme__widgets__5", failed_run_id: 5, failed_job_id: 50, passing_run_id: 8, failed_created_at: "t" }] }));
  assert.deepEqual(
    { ...r, document: undefined },
    { id: "acme__widgets__7", repo: "acme/widgets", split: "memory", kind: "fix", failed_run_id: 7, failed_created_at: "2026-10-01T10:00:00Z", passing_created_at: "2026-10-01T12:00:00Z", duplicates: [5], category: "test_assertion", fix_relation: "explains", tools: ["vitest"], document: undefined },
  );
  assert.throws(() => indexedRecord(sampleRecord(1, {}, { fields: null })), /no validated fields/);
  const vs = [unit([1, 2, 3]), unit([3, 2, 1])];
  const back = decodeVectors(encodeVectors(vs, 3), 2, 3);
  assert.deepEqual(back.map((v) => [...v]), vs.map((v) => [...v]));
  assert.throws(() => decodeVectors(encodeVectors(vs, 3), 3, 3), /not 3 x 3/);
  assert.throws(() => encodeVectors(vs, 2), /dimension 3, not 2/);
});
