// The local search index of the failure memory, under imports/memory/index/:
// index.json (MemoryIndex) and vectors.f32, one unit vector per record in
// the order of index.json's records, as little-endian float32.
//
// These vectors come from a local embedding model and serve local
// evaluation only; an index built with another model is never mixed in.

import type { MemoryRecord } from "./record.ts";
import type { IndexedRecord } from "./search.ts";
import { documentText } from "./text.ts";

export type MemoryIndex = {
  built_at: string;
  embedding: {
    model: string;
    digest: string;
    quantization: string;
    dimension: number;
    ollama_version: string;
    query_instruction: string; // queries only; documents get none
  };
  vectors: { file: "vectors.f32"; rows: number; sha256: string };
  records: IndexedRecord[];
  left_out: { id: string; reason: string }[]; // records with no validated fields
};

// A validated record as the index holds it.
export function indexedRecord(r: MemoryRecord): IndexedRecord {
  if (r.fields === null) throw new Error(`${r.id} has no validated fields`);
  return {
    id: r.id,
    repo: r.repo,
    split: r.split,
    kind: r.kind,
    failed_run_id: r.failed_run.id,
    failed_created_at: r.failed_run.created_at,
    passing_created_at: r.passing_run.created_at,
    duplicates: r.duplicates.map((d) => d.failed_run_id),
    category: r.fields.category,
    fix_relation: r.fields.fix_relation,
    tools: r.fields.tools,
    document: documentText(r.fields),
  };
}

export function encodeVectors(vectors: Float32Array[], dimension: number): Buffer {
  const buf = Buffer.alloc(vectors.length * dimension * 4);
  vectors.forEach((v, row) => {
    if (v.length !== dimension) throw new Error(`vector ${row} has dimension ${v.length}, not ${dimension}`);
    v.forEach((x, i) => buf.writeFloatLE(x, (row * dimension + i) * 4));
  });
  return buf;
}

export function decodeVectors(buf: Buffer, rows: number, dimension: number): Float32Array[] {
  if (buf.length !== rows * dimension * 4) throw new Error(`the vector file holds ${buf.length} bytes, not ${rows} x ${dimension} float32`);
  return Array.from({ length: rows }, (_, row) => {
    const v = new Float32Array(dimension);
    for (let i = 0; i < dimension; i++) v[i] = buf.readFloatLE((row * dimension + i) * 4);
    return v;
  });
}
