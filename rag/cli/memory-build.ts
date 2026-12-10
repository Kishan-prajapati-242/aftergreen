// Builds the failure memory's local search index from its records.
//
//   node cli/memory-build.ts [--memory DIR] [--model NAME]
//
// Every record of <memory>/records whose fields validated is indexed, from
// both splits; searches filter by split. Each record's document text
// (src/memory/text.ts), normalized, is embedded by Ollama's /api/embed with
// no instruction (qwen3-embedding:0.6b unless --model). The model's digest,
// quantization and dimension are recorded with the vectors in
// <memory>/index/index.json (MemoryIndex) and <memory>/index/vectors.f32.
// These vectors are for local evaluation only.

import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { decodeVectors, encodeVectors, indexedRecord, type MemoryIndex } from "../src/memory/index.ts";
import type { MemoryRecord } from "../src/memory/record.ts";
import { embeddingInput, ollamaEmbedder, QUERY_INSTRUCTION, type IndexedRecord } from "../src/memory/search.ts";
import { sha256Hex } from "../src/prompt.ts";
import { readJson, REPO, writeAtomic } from "./cases.ts";
import { httpPost } from "./http.ts";
import { MEMORY } from "./memory-records.ts";

export const EMBEDDING_MODEL = "qwen3-embedding:0.6b";
const BASE_URL = "http://127.0.0.1:11434";
const BATCH = 16;

// The local embedding model as Ollama reports it.
export async function embeddingModel(model: string): Promise<MemoryIndex["embedding"]> {
  const get = async (path: string, body?: object) => {
    const res = await fetch(`${BASE_URL}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) } : { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json() as Promise<any>;
  };
  const tags = await get("/api/tags");
  const tag = (tags.models ?? []).find((m: any) => m.name === model || m.model === model);
  if (!tag) throw new Error(`${model} is not in Ollama; pull it first`);
  const show = await get("/api/show", { model });
  const arch = show.model_info?.["general.architecture"];
  const dimension = show.model_info?.[`${arch}.embedding_length`];
  if (!Number.isInteger(dimension)) throw new Error(`${model}: Ollama reports no embedding length`);
  return {
    model,
    digest: tag.digest,
    quantization: show.details?.quantization_level ?? "unknown",
    dimension,
    ollama_version: (await get("/api/version")).version,
    query_instruction: QUERY_INSTRUCTION,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { memory: { type: "string", default: MEMORY }, model: { type: "string", default: EMBEDDING_MODEL } } });
  const memory = resolve(values.memory);
  if (!memory.startsWith(join(REPO, "imports") + "/")) throw new Error("--memory must be under imports/");
  const recordsDir = join(memory, "records");
  const records: MemoryRecord[] = readdirSync(recordsDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => readJson(join(recordsDir, f)));
  const indexed: IndexedRecord[] = records.filter((r) => r.fields !== null).map(indexedRecord);
  const leftOut = records.filter((r) => r.fields === null).map((r) => ({ id: r.id, reason: r.provider_error ?? `parse failed: ${r.parse_error}` }));

  const embedding = await embeddingModel(values.model);
  console.log(`${values.model}: digest ${embedding.digest}, ${embedding.quantization}, dimension ${embedding.dimension}, Ollama ${embedding.ollama_version}`);
  const embed = ollamaEmbedder(BASE_URL, values.model, httpPost);
  const vectors: Float32Array[] = [];
  for (let i = 0; i < indexed.length; i += BATCH) {
    const batch = indexed.slice(i, i + BATCH);
    const vs = await embed(batch.map((r) => embeddingInput(r.document, "document")));
    vs.forEach((v, j) => {
      if (v.length !== embedding.dimension) throw new Error(`${batch[j].id}: vector dimension ${v.length}, not ${embedding.dimension}`);
    });
    vectors.push(...vs);
    console.log(`embedded ${vectors.length}/${indexed.length}`);
  }

  const dir = join(memory, "index");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const buf = encodeVectors(vectors, embedding.dimension);
  writeAtomic(join(dir, "vectors.f32"), buf);
  const index: MemoryIndex = {
    built_at: new Date().toISOString(),
    embedding,
    vectors: { file: "vectors.f32", rows: vectors.length, sha256: await sha256Bytes(buf) },
    records: indexed,
    left_out: leftOut,
  };
  writeAtomic(join(dir, "index.json"), JSON.stringify(index, null, 2) + "\n");
  const count = (split: string) => indexed.filter((r) => r.split === split).length;
  console.log(`indexed ${indexed.length} records (memory ${count("memory")}, eval ${count("eval")}); left out ${leftOut.length}`);
}

export async function sha256Bytes(buf: Buffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(buf));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// The index and its vectors, checked against each other.
export async function loadIndex(memory = MEMORY): Promise<{ index: MemoryIndex; vectors: Map<string, Float32Array> }> {
  const dir = join(memory, "index");
  const index: MemoryIndex = readJson(join(dir, "index.json"));
  const buf = readFileSync(join(dir, index.vectors.file));
  if ((await sha256Bytes(buf)) !== index.vectors.sha256) throw new Error("vectors.f32 does not match index.json; build the index again");
  const vs = decodeVectors(buf, index.vectors.rows, index.embedding.dimension);
  if (vs.length !== index.records.length) throw new Error("index.json and vectors.f32 hold different numbers of records");
  return { index, vectors: new Map(index.records.map((r, i) => [r.id, vs[i]])) };
}

if (process.argv[1] === import.meta.filename) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
