import { before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { LIMITS, rank, type Retrieve, type Role } from "./ask.ts";
import { SCHEMA, SCHEMA_V1 } from "./view.ts";

// The Go retriever compiled to WebAssembly (web/wasm, which
// scripts/build-wasm.mjs builds before the tests), run in Node, whose
// WebAssembly engine is Chrome's, against the Go retriever run natively: the
// demo views it stored, and the agreement set that
// collector/retrieve/demo_test.go wrote. retriever.ts, the browser's loader,
// is not run here.

const wasmDir = new URL("../../wasm/", import.meta.url);
const examples = new URL("./examples/", import.meta.url);
let retrieve: Retrieve;
let memory: WebAssembly.Memory;

// Every network API the module could reach through syscall/js (its Go code
// links net/http, whose browser transport calls fetch) records the call.
const network: string[] = [];
const scope = globalThis as Record<string, unknown>;
for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "importScripts"]) {
  scope[name] = function () {
    network.push(name);
    throw new Error("no network in this test");
  };
}
Object.defineProperty(scope, "navigator", { configurable: true, value: { sendBeacon: () => (network.push("sendBeacon"), false) } });

before(async () => {
  await import(new URL("wasm_exec.js", wasmDir).href);
  const g = globalThis as unknown as {
    Go: new () => { importObject: WebAssembly.Imports; exit: (c: number) => void; run: (i: WebAssembly.Instance) => Promise<void> };
    fs: { writeSync: (fd: number, b: Uint8Array) => number };
    aftergreenRetrieve: Retrieve;
  };
  g.fs.writeSync = (_fd, b) => b.length;
  const go = new g.Go();
  go.exit = () => {};
  const { instance } = await WebAssembly.instantiate(readFileSync(new URL("retrieve.wasm", wasmDir)), go.importObject);
  memory = instance.exports.mem as WebAssembly.Memory;
  void go.run(instance);
  retrieve = g.aftergreenRetrieve;
});

const file = (name: string) => new Uint8Array(readFileSync(new URL(name, examples)));
const utf8 = (q: string) => new TextEncoder().encode(q);
const caseFiles = (c: string): Record<Role, Uint8Array> => ({ failed: file(`${c}-failed.json`), baseline: file(`${c}-baseline.json`), supplement: file(`${c}-supplement.json`) });
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("the WebAssembly build reproduces every stored demo view, byte for byte", () => {
  const dir = new URL("./demo/views/", import.meta.url);
  const names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  assert.equal(names.length, 9);
  for (const n of names) {
    const stored = readFileSync(new URL(n, dir));
    const f = caseFiles(n.slice(0, 6));
    const out = retrieve(f.failed, f.baseline, f.supplement, utf8(JSON.parse(stored.toString("utf8")).question.text));
    assert.ok(out.view, `${n}: refused ${out.refusal}`);
    assert.equal(Buffer.compare(Buffer.from(out.view), stored), 0, n);
  }
});

test("the WebAssembly build agrees with native Go on every question of the agreement set", () => {
  const set = JSON.parse(readFileSync(new URL("agreement.json", examples), "utf8")) as { questions: { case: string; question: string; view_sha256: string; matched: number; listed: number }[] };
  assert.ok(set.questions.length >= 150);
  const differ: string[] = [];
  for (const q of set.questions) {
    const f = caseFiles(q.case);
    const r = rank(retrieve, f, q.question, SCHEMA);
    if (!r.ok || sha(r.bytes) !== q.view_sha256 || r.view.ranking.matched !== q.matched || r.view.ranking.listed !== q.listed) differ.push(`${q.case} ${JSON.stringify(q.question)}`);
  }
  assert.deepEqual(differ, [], `${differ.length} of ${set.questions.length} differ`);
});

// The page's own path: rank asks for contract v1, whose views native Go wrote
// to agreement-v1.json for the same questions.
test("the WebAssembly build agrees with native Go on every question of the agreement set, in v1", () => {
  const set = JSON.parse(readFileSync(new URL("agreement-v1.json", examples), "utf8")) as { questions: { case: string; question: string; view_sha256: string; content_matched: number }[] };
  assert.ok(set.questions.length >= 150);
  const differ: string[] = [];
  for (const q of set.questions) {
    const r = rank(retrieve, caseFiles(q.case), q.question);
    if (!r.ok || r.view.schema !== SCHEMA_V1 || sha(r.bytes) !== q.view_sha256 || r.view.ranking.content_matched !== q.content_matched) differ.push(`${q.case} ${JSON.stringify(q.question)}`);
  }
  assert.deepEqual(differ, [], `${differ.length} of ${set.questions.length} differ`);
});

// Four arguments mean v0, as before the version argument existed; a fifth
// that is not one of the two versions, a fifth of the wrong type and a huge
// fifth are refused, and the huge one is not copied into the module.
test("the version argument is bounded and must name v0 or v1", () => {
  const a = caseFiles("case-a");
  const four = retrieve(a.failed, a.baseline, a.supplement, utf8("npm error"));
  assert.ok(four.view && JSON.parse(new TextDecoder().decode(four.view)).schema === SCHEMA);
  const five = retrieve(a.failed, a.baseline, a.supplement, utf8("npm error"), utf8(SCHEMA_V1));
  assert.ok(five.view && JSON.parse(new TextDecoder().decode(five.view)).schema === SCHEMA_V1);
  const huge = new Uint8Array(48 << 20);
  huge.set(utf8(SCHEMA_V1));
  for (const [name, schema] of [
    ["another version", utf8("aftergreen.retrieval.v2")],
    ["an empty version", new Uint8Array(0)],
    ["a string", SCHEMA_V1 as unknown as Uint8Array],
    ["a 48 MiB version", huge],
  ] as const) {
    const before = memory.buffer.byteLength;
    const out = retrieve(a.failed, a.baseline, a.supplement, utf8("npm error"), schema);
    assert.equal(JSON.parse(out.refusal ?? "{}").code, "build_failed", name);
    assert.ok(!out.view, name);
    const grown = memory.buffer.byteLength - before;
    assert.ok(grown < 4 << 20, `${name}: the module's memory grew by ${grown} bytes`);
  }
});

test("files that do not belong together, and bad questions, are refused with fixed codes", () => {
  const a = caseFiles("case-a"), b = caseFiles("case-b");
  const cases: [Record<Role, Uint8Array>, string, string][] = [
    [{ failed: a.baseline, baseline: a.failed, supplement: a.supplement }, "npm", "inputs_swapped"],
    [{ ...a, baseline: b.baseline }, "npm", "reference_mismatch"],
    [{ ...a, supplement: b.supplement }, "npm", "supplement_rejected"],
    [{ ...a, failed: new TextEncoder().encode("{}") }, "npm", "failed_invalid"],
    [a, "?!", "question_invalid"],
    [a, "npm\terror", "question_invalid"],
    [a, Array.from({ length: 65 }, (_, i) => String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))).join(" "), "question_invalid"],
  ];
  for (const [files, q, code] of cases) {
    const r = rank(retrieve, files, q);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, code, `${code}: ${JSON.stringify(r)}`);
  }
  // The module refuses what the page's precheck refuses, by itself too.
  for (const q of ["", "n".repeat(513)]) assert.equal(JSON.parse(retrieve(a.failed, a.baseline, a.supplement, utf8(q)).refusal ?? "{}").code, "question_invalid");
  // Bytes that are not UTF-8 are refused, as the command refuses them.
  assert.equal(JSON.parse(retrieve(a.failed, a.baseline, a.supplement, new Uint8Array([0x6e, 0x70, 0x6d, 0x20, 0xff])).refusal ?? "{}").code, "question_invalid");
  const mismatch = rank(retrieve, { ...a, baseline: b.baseline }, "npm");
  assert.ok(!mismatch.ok && mismatch.details.length > 0, "a mismatch names its contract fields");
});

test("an input past its limit is refused by its validator, as the command refuses it", () => {
  const a = caseFiles("case-a");
  const big = new Uint8Array(LIMITS.failed + 1);
  big.set(a.failed);
  big.fill(0x20, a.failed.length);
  const r = rank(retrieve, { ...a, failed: big }, "npm");
  assert.ok(!r.ok && r.code === "failed_invalid");
});

// The bridge copies at most a limit and one byte of each input into the
// module's memory, and no question longer than the command takes; so a huge
// input or question does not grow that memory.
test("a huge input or question is refused without being copied into the module", () => {
  const a = caseFiles("case-a");
  const huge = new Uint8Array(48 << 20);
  huge.set(a.failed);
  huge.fill(0x20, a.failed.length);
  for (const [name, call, code] of [
    ["a 48 MiB failed bundle", () => retrieve(huge, a.baseline, a.supplement, utf8("npm")), "failed_invalid"],
    ["an 8 MiB question", () => retrieve(a.failed, a.baseline, a.supplement, utf8("npm ".repeat(2 << 20))), "question_invalid"],
  ] as const) {
    const before = memory.buffer.byteLength;
    assert.equal(JSON.parse(call().refusal ?? "{}").code, code, name);
    const grown = memory.buffer.byteLength - before;
    assert.ok(grown < 4 << 20, `${name}: the module's memory grew by ${grown} bytes`);
  }
});

test("a question that shares no word gives a view with no card, not a refusal", () => {
  const r = rank(retrieve, caseFiles("case-b"), "zebra quokka");
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.view.ranking.matched, 0);
    assert.equal(r.view.cards.length, 0);
    assert.ok(r.view.index.passages > 0);
  }
});

test("the page's buffers are not changed, and no refusal repeats the question or a file", () => {
  const a = caseFiles("case-a");
  const copy = { failed: a.failed.slice(), baseline: a.baseline.slice(), supplement: a.supplement.slice() };
  const ok = rank(retrieve, a, "SENTINELqx91 npm error");
  assert.ok(ok.ok && ok.view.question.text === "SENTINELqx91 npm error");
  for (const r of ["failed", "baseline", "supplement"] as const) assert.deepEqual(a[r], copy[r]);
  const marked = new TextEncoder().encode(new TextDecoder().decode(a.failed).replace('"case_id":', '"SENTINELqx91":0,"case_id":'));
  const refusals = [
    retrieve(marked, a.baseline, a.supplement, utf8("npm")),
    retrieve(a.failed, a.baseline, a.supplement, utf8("SENTINELqx91 " + "x".repeat(600))),
  ];
  for (const out of refusals) {
    assert.ok(typeof out.refusal === "string" && !out.view);
    assert.ok(!out.refusal.includes("SENTINELqx91"), out.refusal);
  }
});

// Run last: nothing above reached a network API.
test("the module called no network API while it ranked and refused", () => {
  assert.deepEqual(network, []);
});
