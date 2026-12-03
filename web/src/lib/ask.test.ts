import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LIMITS, MAX_QUESTION_BYTES, REFUSALS, precheck, questionBytes, rank, readBounded, type Retrieve } from "./ask.ts";
import { SCHEMA, SCHEMA_V1 } from "./view.ts";

const demo = readFileSync(new URL("./demo/views/case-a-1.json", import.meta.url));
const some = { failed: new Uint8Array([1]), baseline: new Uint8Array([2]), supplement: new Uint8Array([3]) };
const answer = (out: ReturnType<Retrieve>): Retrieve => () => out;

test("a view from the retriever passes the page's shape check", () => {
  const r = rank(answer({ view: new Uint8Array(demo) }), some, "anything", SCHEMA);
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.view.cards.length, 8);
});

// The page asks for contract v1, and takes no view of another version: a v0
// view, which marks no common word, is refused.
test("the page asks for v1 and refuses a view of another version", () => {
  let asked = "";
  const recording: Retrieve = (_f, _b, _s, _q, schema) => ((asked = new TextDecoder().decode(schema)), { view: new Uint8Array(demo) });
  const r = rank(recording, some, "anything");
  assert.equal(asked, SCHEMA_V1);
  assert.deepEqual(r, { ok: false, code: "view_unreadable", details: [] });
});

test("without all three files nothing is ranked", () => {
  let called = false;
  const r = rank(() => ((called = true), {}), { failed: some.failed }, "npm");
  assert.deepEqual(r, { ok: false, code: "missing", details: [] });
  assert.equal(called, false);
});

test("a refusal keeps its code and only code-shaped details", () => {
  const r = rank(
    answer({ refusal: JSON.stringify({ outcome: "refused", code: "reference_mismatch", fields: ["run_id", "SECRET text from a file", "job_id"], validator_code: "x".repeat(80) }) }),
    some,
    "q",
  );
  assert.deepEqual(r, { ok: false, code: "reference_mismatch", details: ["run_id", "job_id"] });
});

test("unknown codes, broken answers and exceptions are fixed refusals", () => {
  const cases: [Retrieve, string][] = [
    [answer({ refusal: JSON.stringify({ code: "made_up_code" }) }), "build_failed"],
    [answer({ refusal: JSON.stringify({ code: "has spaces in it" }) }), "build_failed"],
    [answer({ refusal: "not json" }), "build_failed"],
    [answer({}), "build_failed"],
    [() => {
      throw new Error("SECRET");
    }, "build_failed"],
    [answer({ view: new Uint8Array([0xff, 0xfe]) }), "view_unreadable"],
    [answer({ view: new TextEncoder().encode("{}") }), "view_unreadable"],
  ];
  for (const [retrieve, code] of cases) {
    const r = rank(retrieve, some, "q");
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.code, code);
      assert.ok(code in REFUSALS);
      assert.ok(!JSON.stringify(r).includes("SECRET"));
    }
  }
});

test("no question, a question too long for the command, and a lone surrogate are refused before the retriever", () => {
  let called = false;
  const spy: Retrieve = () => ((called = true), {});
  for (const [q, code] of [
    ["", "no_question"],
    ["   ", "no_question"],
    ["n".repeat(MAX_QUESTION_BYTES + 1), "question_invalid"],
    ["é".repeat(MAX_QUESTION_BYTES / 2) + "x", "question_invalid"],
    ["npm \uD800 error", "question_invalid"],
    ["npm \uDC00", "question_invalid"],
  ] as const) {
    assert.deepEqual(rank(spy, some, q), { ok: false, code, details: [] }, JSON.stringify(q).slice(0, 40));
  }
  assert.equal(called, false);
  // At the limit, and with a surrogate pair, the retriever is asked.
  assert.equal(precheck(some, "n".repeat(MAX_QUESTION_BYTES)), null);
  assert.equal(precheck(some, "npm \u{1D41A}rror"), null);
});

// Every code that retrieve.Build or cmd/aftergreen-wasm can refuse with has a
// fixed message here, so none is shown as "could not be built".
test("every refusal code in the Go sources has a fixed message", () => {
  const go = ["pair/pair.go", "source/bind.go", "retrieve/view.go", "cmd/aftergreen-wasm/run.go", "cmd/aftergreen-wasm/main_js.go"];
  const codes = new Set<string>();
  for (const f of go) {
    for (const m of readFileSync(new URL(`../../../collector/${f}`, import.meta.url), "utf8").matchAll(/Refusal\{Code: "([a-z_]+)"/g)) codes.add(m[1]);
  }
  assert.ok(codes.size >= 12, [...codes].join(" "));
  for (const c of codes) assert.ok(c in REFUSALS, c);
  const r = rank(answer({ refusal: JSON.stringify({ outcome: "refused", code: "repository_name_unusable" }) }), some, "npm");
  assert.deepEqual(r, { ok: false, code: "repository_name_unusable", details: [] });
});

test("a file is read only up to one byte past its limit", async () => {
  for (const role of ["failed", "supplement"] as const) {
    let asked: [number, number] | null = null;
    const blob = new Blob([new Uint8Array(LIMITS[role] + 1000)]);
    const file = { size: blob.size, slice: (s: number, e: number) => ((asked = [s, e]), blob.slice(s, e)) };
    const r = await readBounded(file, role);
    assert.deepEqual(asked, [0, LIMITS[role] + 1]);
    assert.equal(r.bytes.byteLength, LIMITS[role] + 1);
    assert.equal(r.over, true);
  }
  const small = new Blob([new Uint8Array(10)]);
  const r = await readBounded(small, "baseline");
  assert.equal(r.bytes.byteLength, 10);
  assert.equal(r.over, false);
});

test("a question's size is counted in UTF-8 bytes", () => {
  assert.equal(questionBytes("npm"), 3);
  assert.equal(questionBytes("café"), 5);
});
