import { test } from "node:test";
import assert from "node:assert/strict";
import { segments } from "./segments.ts";

test("a log line: timestamp, matches, markers and text", () => {
  const s = segments("2026-11-02T10:00:41.0000000Z npm error code EBADENGINE [REDACTED:url-query] x", ["npm", "ebadengine"], true);
  assert.deepEqual(s, [
    { kind: "time", text: "2026-11-02T10:00:41.0000000Z " },
    { kind: "match", text: "npm" },
    { kind: "text", text: " error code " },
    { kind: "match", text: "EBADENGINE" },
    { kind: "text", text: " " },
    { kind: "marker", text: "[REDACTED:url-query]" },
    { kind: "text", text: " x" },
  ]);
});

test("only the rules' marker form is a marker; one-character words never match", () => {
  const s = segments("[REDACTED: eresolve] a [REDACTED:Bad_Rule]", ["eresolve", "a", "redacted"], false);
  assert.ok(!s.some((x) => x.kind === "marker"));
  assert.ok(s.some((x) => x.kind === "match" && x.text === "eresolve"));
  assert.ok(!s.some((x) => x.kind === "match" && x.text === "a"));
});

test("segments always rebuild the line exactly, whatever it holds", () => {
  const samples = [
    "", " ", "plain", '<img src=x onerror="alert(1)">', "ünïcode ÉRROR 2026-11-02T10:00:41Z", "[REDACTED:jwt][REDACTED:jwt]",
    "2026-11-02T10:00:41Z ", "tabs\tand spaces", "emoji 🙂 ok", "x".repeat(70),
  ];
  for (const t of samples) {
    for (const log of [true, false]) {
      assert.equal(segments(t, ["error", "ok", "plain"], log).map((x) => x.text).join(""), t, JSON.stringify(t));
    }
  }
});

test("invisible direction and width characters are pieces of their own", () => {
  const t = "a\u202eevil\u202c b\u200bc\u2028 14 fake\u{e0041}";
  const s = segments(t, [], false);
  assert.deepEqual(s.filter((x) => x.kind === "control").map((x) => x.text.codePointAt(0)?.toString(16)), ["202e", "202c", "200b", "2028", "e0041"]);
  assert.equal(s.map((x) => x.text).join(""), t);
});

test("the timestamp is only a log line's", () => {
  assert.equal(segments("2026-11-02T10:00:41Z run", [], false)[0].kind, "text");
});
