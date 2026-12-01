import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createImporter, type ImportRefusal, type Opened } from "./importer.ts";
import { sha256Hex } from "./digest.ts";

// Controlled interleavings of file reads and hashes. Each read and each
// digest is a promise the test settles by hand, in the order it chooses.
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
const flush = () => new Promise<void>((r) => setImmediate(r));
const bytesOf = (name: string) => new Uint8Array(readFileSync(new URL(`./demo/views/${name}`, import.meta.url)));
const A = bytesOf("case-a-1.json");
const B = bytesOf("case-b-2.json");
const questionOf = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b)).question.text as string;

function file(bytes: Uint8Array) {
  const read = deferred<ArrayBuffer>();
  return { size: bytes.byteLength, arrayBuffer: () => read.promise, read, buffer: bytes.slice().buffer };
}

function harness() {
  const opened: Opened[] = [];
  const refused: [ImportRefusal, string][] = [];
  const digests: ReturnType<typeof deferred<string | null>>[] = [];
  const importer = createImporter({
    opened: (r) => opened.push(r),
    refused: (code, pointer) => refused.push([code, pointer]),
    digest: () => {
      const d = deferred<string | null>();
      digests.push(d);
      return d.promise;
    },
  });
  return { importer, opened, refused, digests };
}

test("a later open wins when an earlier one finishes reading last", async () => {
  const h = harness();
  const a = file(A), b = file(B);
  h.importer.open(a);
  h.importer.open(b);
  b.read.resolve(b.buffer);
  await flush();
  h.digests[0].resolve("b-digest");
  await flush();
  assert.equal(h.opened.length, 1);
  assert.equal(h.opened[0].view.question.text, questionOf(B));
  a.read.resolve(a.buffer);
  await flush();
  h.digests[1]?.resolve("a-digest");
  await flush();
  assert.equal(h.opened.length, 1, "the earlier open must not replace the later one");
  assert.deepEqual(h.refused, []);
});

test("a later open wins when an earlier one finishes hashing last", async () => {
  const h = harness();
  const a = file(A), b = file(B);
  h.importer.open(a);
  a.read.resolve(a.buffer);
  await flush();
  h.importer.open(b);
  b.read.resolve(b.buffer);
  await flush();
  h.digests[1].resolve("b-digest");
  await flush();
  h.digests[0].resolve("a-digest");
  await flush();
  assert.deepEqual(
    h.opened.map((o) => o.sha256),
    ["b-digest"],
  );
});

test("closing invalidates an open that is still reading", async () => {
  const h = harness();
  const a = file(A);
  h.importer.open(a);
  h.importer.cancel();
  a.read.resolve(a.buffer);
  await flush();
  h.digests[0]?.resolve("a-digest");
  await flush();
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.refused, []);
});

test("closing invalidates an open that is still hashing", async () => {
  const h = harness();
  const a = file(A);
  h.importer.open(a);
  a.read.resolve(a.buffer);
  await flush();
  h.importer.cancel();
  h.digests[0].resolve("a-digest");
  await flush();
  assert.deepEqual(h.opened, []);
});

test("an earlier open's refusal does not replace the latest result", async () => {
  const h = harness();
  const bad = file(new TextEncoder().encode("not json"));
  const b = file(B);
  h.importer.open(bad);
  h.importer.open(b);
  b.read.resolve(b.buffer);
  await flush();
  h.digests[0].resolve("b-digest");
  await flush();
  bad.read.resolve(bad.buffer);
  await flush();
  assert.equal(h.opened.length, 1);
  assert.deepEqual(h.refused, [], "a superseded file must not raise a notice");
});

test("the latest open's refusal stands, and an earlier open that finishes after it is ignored", async () => {
  const h = harness();
  const a = file(A);
  h.importer.open(a);
  h.importer.open({ size: 5 * 1024 * 1024, arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) });
  assert.deepEqual(h.refused, [["too_large", ""]]);
  a.read.resolve(a.buffer);
  await flush();
  h.digests[0]?.resolve("a-digest");
  await flush();
  assert.deepEqual(h.opened, []);
  assert.equal(h.refused.length, 1);
});

test("a file that cannot be read is refused, not thrown, unless it was superseded", async () => {
  const h = harness();
  const a = file(A);
  h.importer.open(a);
  a.read.reject(new Error("gone"));
  await flush();
  assert.deepEqual(h.refused, [["unreadable", ""]]);

  const g = harness();
  const c = file(A), d = file(B);
  g.importer.open(c);
  g.importer.open(d);
  c.read.reject(new Error("gone"));
  await flush();
  assert.deepEqual(g.refused, []);
});

test("a digest that fails still opens the view, with no SHA-256", async () => {
  const opened: Opened[] = [];
  const importer = createImporter({ opened: (r) => opened.push(r), refused: () => assert.fail("refused"), digest: () => Promise.reject(new Error("no digest")) });
  await importer.open({ size: A.byteLength, arrayBuffer: async () => A.slice().buffer });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].sha256, null);
  assert.equal(opened[0].bytes, A.byteLength);
});

test("a file that is not UTF-8 is refused as not JSON", async () => {
  const refused: [ImportRefusal, string][] = [];
  const importer = createImporter({ opened: () => assert.fail("opened"), refused: (c, p) => refused.push([c, p]), digest: sha256Hex });
  // A quoted invalid byte: decoded leniently it would be a JSON string, and
  // so "not a view"; only the strict decoder makes it "not JSON".
  const bytes = new Uint8Array([0x22, 0xff, 0x22]);
  await importer.open({ size: bytes.byteLength, arrayBuffer: async () => bytes.buffer });
  assert.deepEqual(refused, [["not_json", ""]]);
});

test("one open, end to end, reports the file's own SHA-256 and size", async () => {
  const opened: Opened[] = [];
  const importer = createImporter({ opened: (r) => opened.push(r), refused: () => assert.fail("refused"), digest: sha256Hex });
  await importer.open({ size: A.byteLength, arrayBuffer: async () => A.slice().buffer });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].bytes, A.byteLength);
  assert.equal(opened[0].sha256, createHash("sha256").update(A).digest("hex"));
});
