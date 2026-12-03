import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { MAX_VIEW_BYTES, SCHEMA, SCHEMA_V1, STATEMENTS_V1, parseView, parseViewText, keptText } from "./view.ts";
import { FUNCTION_WORD_CLASSES, FUNCTION_WORDS } from "./functionwords.ts";

const dir = new URL("./demo/views/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
const load = (f: string) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));

test("every demo view is readable, synthetic, and keeps its order", () => {
  assert.equal(files.length, 9);
  for (const f of files) {
    const r = parseView(load(f));
    assert.ok(r.ok, `${f}: ${r.ok ? "" : r.code + " " + r.pointer}`);
    if (r.ok) {
      assert.equal(r.view.inputs.failed.evidence_class, "simulated", f);
      assert.equal(r.view.inputs.baseline.evidence_class, "simulated", f);
      assert.equal(r.view.inputs.supplement.requests, 0, f);
      assert.equal(r.view.cards.length, r.view.ranking.listed, f);
    }
  }
});

// Each forgery or malformation is refused with its code and pointer. The
// pointer names only contract members and indexes.
test("malformed and forged views are refused", () => {
  const base = load("case-c-1.json");
  const cases: [string, (v: any) => void, string, string][] = [
    ["another schema", (v) => (v.schema = "aftergreen.retrieval.v9"), "not_a_view", "/schema"],
    ["an edited statement", (v) => (v.statements[0] = "Scores are probabilities."), "statements_differ", "/statements"],
    ["three statements", (v) => v.statements.pop(), "statements_differ", "/statements"],
    ["an unknown member", (v) => (v.SECRET_member = 1), "not_a_view", ""],
    ["an unknown card member", (v) => (v.cards[0].SECRET_member = 1), "not_a_view", "/cards/0"],
    ["lines that do not fill the span", (v) => v.cards[0].lines.pop(), "not_a_view", "/cards/0/lines"],
    ["a line number that skips", (v) => (v.cards[0].lines[1].n += 1), "not_a_view", "/cards/0/lines/1/n"],
    ["ranks out of order", (v) => (v.cards[1].rank = 3), "not_a_view", "/cards/1/rank"],
    ["a side that does not fit the input", (v) => (v.cards[0].side = "baseline"), "not_a_view", "/cards/0/side"],
    ["a rising score", (v) => (v.cards[1].score = v.cards[0].score + 1), "not_a_view", "/cards/1/score"],
    ["a term the question lacks", (v) => (v.cards[0].matched_terms = ["zzzz"]), "not_a_view", "/cards/0/matched_terms"],
    ["an omission without its reason", (v) => (v.cards[1].coverage.before = { state: "omitted", lines: 3 }), "not_a_view", "/cards/1/coverage/before/reason"],
    ["a reason the contracts do not define", (v) => (v.cards[0].coverage.before = { state: "omitted", reason: "caused_by_upgrade", lines: 3 }), "not_a_view", "/cards/0/coverage/before/reason"],
    ["more omitted lines than lie before", (v) => (v.cards[0].coverage.before = { state: "omitted", reason: "outside_selected_span", lines: 500 }), "not_a_view", "/cards/0/coverage/before/lines"],
    ["a start of the log after line 1", (v) => (v.cards[0].coverage.before = { state: "start_of_log" }), "not_a_view", "/cards/0/coverage/before"],
    ["a file's edge on a log card", (v) => (v.cards[0].coverage.after = { state: "end_of_file" }), "not_a_view", "/cards/0/coverage/after/state"],
    ["repeated question words", (v) => (v.question.tokens = [v.question.tokens[0], ...v.question.tokens]), "not_a_view", "/question/tokens"],
    ["question words out of order", (v) => v.question.tokens.reverse(), "not_a_view", "/question/tokens"],
    ["a repeated matched term", (v) => (v.cards[0].matched_terms = [v.cards[0].matched_terms[0], v.cards[0].matched_terms[0]]), "not_a_view", "/cards/0/matched_terms"],
    ["a control character in the question", (v) => (v.question.text = "why\u0007"), "not_a_view", "/question/text"],
    ["a newline inside a line", (v) => (v.cards[0].lines[0].text += "\n99 a line that is not there"), "not_a_view", "/cards/0/lines/0/text"],
    ["a log card without its edges", (v) => delete v.cards[0].coverage.after, "not_a_view", "/cards/0/coverage"],
    ["an unknown edge state", (v) => (v.cards[0].coverage.after.state = "filled_in"), "not_a_view", "/cards/0/coverage/after/state"],
    ["seven source rows", (v) => v.index.sources.pop(), "not_a_view", "/index/sources"],
    ["an unknown evidence class", (v) => (v.inputs.failed.evidence_class = "verified"), "not_a_view", "/inputs/failed/evidence_class"],
    ["another listed count", (v) => (v.ranking.listed += 1), "not_a_view", "/ranking"],
    ["a card from a source with no passages", (v) => (v.cards[0].source = "other.job_log"), "not_a_view", "/cards/0/source"],
    ["a question over 512 bytes", (v) => (v.question.text = "é".repeat(300)), "not_a_view", "/question/text"],
    ["a k over the limit", (v) => (v.k = 51), "not_a_view", "/k"],
    ["a path on a log card", (v) => (v.cards[0].path = "x"), "not_a_view", "/cards/0/path"],
  ];
  for (const [name, edit, code, pointer] of cases) {
    const v = structuredClone(base);
    edit(v);
    const r = parseView(v);
    assert.equal(r.ok, false, name);
    if (!r.ok) {
      assert.equal(r.code, code, name);
      assert.equal(r.pointer, pointer, name);
      assert.ok(!r.pointer.includes("SECRET"), name);
    }
  }
});

test("entry cards must be entries", () => {
  const v = load("case-b-1.json");
  const i = v.cards.findIndex((c: any) => c.source === "manifest");
  assert.ok(i >= 0);
  v.cards[i].lines = [{ n: v.cards[i].span.start, text: "x" }];
  const r = parseView(v);
  assert.equal(r.ok, false);
  if (!r.ok) assert.equal(r.pointer, `/cards/${i}`);
});

test("text that looks like markup is kept as text", () => {
  const v = load("case-c-3.json");
  const html = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
  v.cards[0].lines[0].text = html;
  const r = parseView(v);
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.view.cards[0].lines?.[0].text, html);
});

test("file-level refusals", () => {
  assert.deepEqual(parseViewText("{", 1), { ok: false, code: "not_json", pointer: "" });
  assert.deepEqual(parseViewText("{}", MAX_VIEW_BYTES + 1), { ok: false, code: "too_large", pointer: "" });
  assert.equal(parseViewText(readFileSync(new URL("case-a-1.json", dir), "utf8"), 100).ok, true);
});

test("kept strings", () => {
  assert.equal(keptText({ text: "a" }), "a");
  assert.equal(keptText({ withheld: "redacted" }), null);
  assert.equal(keptText(undefined), null);
});

// A v1 view (contracts/retrieval-v1.md), made here from a v0 demo view with
// the members Go adds: the question's function words, and the number of
// matched passages that share another word (every match of case-a-1 is
// listed, so its cards give that number).
function asV1(v: any, functionWords: string[]) {
  const fw = new Set(functionWords);
  v.schema = SCHEMA_V1;
  v.statements = [...STATEMENTS_V1];
  v.question.function_words = functionWords;
  v.ranking.content_matched = v.cards.filter((c: any) => c.matched_terms.some((t: string) => !fw.has(t))).length;
  return v;
}
const FW = ["did", "the", "what", "when"];

test("a v1 view is read with its own members and statements, and a v0 view without them", () => {
  const cut = asV1(load("case-a-1.json"), FW);
  cut.k = 8;
  cut.ranking.matched = 9;
  cut.ranking.content_matched = 7;
  assert.ok(parseView(cut).ok, "a view cut at k with content_matched at its bound");
  const r = parseView(asV1(load("case-a-1.json"), FW));
  assert.ok(r.ok, r.ok ? "" : r.code + " " + r.pointer);
  if (r.ok) {
    assert.equal(r.view.schema, SCHEMA_V1);
    assert.deepEqual(r.view.question.function_words, FW);
    assert.equal(r.view.ranking.content_matched, 6);
  }
  const v0 = parseView(load("case-a-1.json"));
  assert.ok(v0.ok && v0.view.schema === SCHEMA && v0.view.question.function_words === undefined && v0.view.ranking.content_matched === undefined);
});

test("malformed and forged v1 views are refused, and so is a v0 view with v1's members", () => {
  const cases: [string, (v: any) => void, string, string][] = [
    ["no function_words", (v) => delete v.question.function_words, "not_a_view", "/question"],
    ["no content_matched", (v) => delete v.ranking.content_matched, "not_a_view", "/ranking"],
    ["v0's four statements", (v) => v.statements.pop(), "statements_differ", "/statements"],
    ["a function word the question lacks", (v) => (v.question.function_words = ["did", "of", "the"]), "not_a_view", "/question/function_words"],
    ["function words out of order", (v) => (v.question.function_words = ["the", "did"]), "not_a_view", "/question/function_words"],
    ["content_matched above matched", (v) => (v.ranking.content_matched = v.ranking.matched + 1), "not_a_view", "/ranking/content_matched"],
    ["content_matched below the listed cards that share another word", (v) => (v.ranking.content_matched -= 1), "not_a_view", "/ranking/content_matched"],
    ["content_matched above them, every match listed", (v) => (v.ranking.content_matched += 1), "not_a_view", "/ranking/content_matched"],
    ["no function word named, though the question has some", (v) => (v.question.function_words = []), "not_a_view", "/question/function_words"],
    ["a word off the list called a function word", (v) => (v.question.function_words = ["did", "npm", "the", "what", "when"]), "not_a_view", "/question/function_words"],
    ["every token called a function word", (v) => ((v.question.function_words = [...v.question.tokens]), (v.ranking.content_matched = 0)), "not_a_view", "/question/function_words"],
    // With k = 8 and 9 matches, one is unlisted: the two listed cards that
    // share only "the" leave at most 7 passages that share another word.
    ["content_matched above what the listed common-word cards leave", (v) => ((v.k = 8), (v.ranking.matched = 9), (v.ranking.content_matched = 8)), "not_a_view", "/ranking/content_matched"],
    ["fewer cards than k and the matches allow", (v) => (v.ranking.matched = 9), "not_a_view", "/ranking/listed"],
  ];
  for (const [name, change, code, pointer] of cases) {
    const v = asV1(load("case-a-1.json"), FW);
    change(v);
    const r = parseView(v);
    assert.ok(!r.ok && r.code === code && r.pointer === pointer, `${name}: ${r.ok ? "accepted" : r.code + " " + r.pointer}`);
  }
  const v0cases: [string, (v: any) => void, string, string][] = [
    ["v0 with function_words", (v) => (v.question.function_words = FW), "not_a_view", "/question"],
    ["v0 with content_matched", (v) => (v.ranking.content_matched = 6), "not_a_view", "/ranking"],
    ["v0 with v1's statements", (v) => (v.statements = [...STATEMENTS_V1]), "statements_differ", "/statements"],
  ];
  for (const [name, change, code, pointer] of v0cases) {
    const v = load("case-a-1.json");
    change(v);
    const r = parseView(v);
    assert.ok(!r.ok && r.code === code && r.pointer === pointer, `${name}: ${r.ok ? "accepted" : r.code + " " + r.pointer}`);
  }
});

test("the reader's function words are contract v1's", () => {
  const doc = readFileSync(new URL("../../../contracts/retrieval-v1.md", import.meta.url), "utf8");
  const block = doc.split("## 3.1 Function words")[1].split("```text\n")[1].split("```")[0];
  const classes = block.trimEnd().split("\n").map((l) => l.split(": "));
  assert.deepEqual(classes, FUNCTION_WORD_CLASSES.map(([c, w]) => [c, w]));
  assert.equal(FUNCTION_WORDS.size, 206);
});

test("a v0 view must list the first k of its matches, as section 4 says", () => {
  const v = load("case-a-1.json");
  v.ranking.matched = 9;
  const r = parseView(v);
  assert.ok(!r.ok && r.code === "not_a_view" && r.pointer === "/ranking/listed", r.ok ? "accepted" : r.code + " " + r.pointer);
});
