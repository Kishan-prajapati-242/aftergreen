import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STATEMENTS_V1, SCHEMA_V1, parseView, type View } from "./view.ts";
import { commonOnly, listedCommonWords, matchState, quoteWords, sharedCommonWords } from "./matching.ts";

const load = (f: string) => JSON.parse(readFileSync(new URL(`./demo/views/${f}`, import.meta.url), "utf8"));
const FW = ["did", "the", "what", "when"];

// case-a-1 as a v1 view: 8 matched passages, all listed; 6 share "npm", 2
// share only "the".
function v1(): View {
  const v = load("case-a-1.json");
  v.schema = SCHEMA_V1;
  v.statements = [...STATEMENTS_V1];
  v.question.function_words = FW;
  v.ranking.content_matched = 6;
  const r = parseView(v);
  assert.ok(r.ok, r.ok ? "" : r.code + " " + r.pointer);
  return r.view;
}

test("a v0 view is never marked", () => {
  const r = parseView(load("case-a-1.json"));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(matchState(r.view), "listed");
  assert.equal(r.view.cards.filter((c) => commonOnly(r.view, c)).length, 0);
  assert.deepEqual(sharedCommonWords(r.view), []);
});

test("a v1 view marks each card that shares only function words, and lists it in its place", () => {
  const v = v1();
  assert.equal(matchState(v), "listed");
  assert.deepEqual(v.cards.filter((c) => commonOnly(v, c)).map((c) => c.rank), [3, 7]);
  assert.deepEqual(sharedCommonWords(v), ["the"]);
});

test("only common words: every matched passage shares only function words", () => {
  const v = v1();
  v.cards = v.cards.filter((c) => commonOnly(v, c));
  v.ranking = { matched: v.cards.length, listed: v.cards.length, content_matched: 0 };
  assert.equal(matchState(v), "common_words_only");
  assert.deepEqual(sharedCommonWords(v), ["the"]);
});

// Past the cut at k, unlisted passages can share other common words: the
// words named are the listed cards'.
test("the common words named are the listed cards', when matches are cut at k", () => {
  const v = v1();
  v.cards = v.cards.filter((c) => commonOnly(v, c)).slice(0, 1);
  v.k = 1;
  v.ranking = { matched: 5, listed: 1, content_matched: 0 };
  assert.equal(matchState(v), "common_words_only");
  assert.equal(listedCommonWords(v), "the listed card shares “the”");
  v.cards = [];
  v.ranking = { matched: 5, listed: 0, content_matched: 3 };
  assert.equal(matchState(v), "listed", "no card is listed, so nothing is said to rank below the cards");
});

test("passages that share other words but rank below every listed card are said", () => {
  const v = v1();
  v.cards = v.cards.filter((c) => commonOnly(v, c));
  v.k = v.cards.length;
  v.ranking = { matched: 8, listed: v.cards.length, content_matched: 6 };
  assert.equal(matchState(v), "unlisted_content");
});

test("no match, and no passage, come before anything else", () => {
  const v = v1();
  v.cards = [];
  v.ranking = { matched: 0, listed: 0, content_matched: 0 };
  assert.equal(matchState(v), "no_match");
  v.index = { ...v.index, passages: 0 };
  assert.equal(matchState(v), "no_passages");
});

test("words are quoted for a sentence", () => {
  assert.equal(quoteWords([]), "");
  assert.equal(quoteWords(["the"]), "“the”");
  assert.equal(quoteWords(["is", "not"]), "“is” and “not”");
  assert.equal(quoteWords(["of", "out", "the"]), "“of”, “out” and “the”");
});
