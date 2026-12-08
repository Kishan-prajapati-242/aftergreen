import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanLine, displayParts, errorMarkers, exitCode, readLog, splitLines, summarize } from "./logtext.ts";

// The cases are the collector's own (collector/logbundle/logbundle_test.go,
// TestSplitLines and TestCleanLine), so that the port can be checked
// against them; the expected results differ only where noted.
const enc = new TextEncoder();
const bytes = (...parts: (string | number[])[]) => {
  const chunks = parts.map((p) => (typeof p === "string" ? enc.encode(p) : new Uint8Array(p)));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
};
const ch = (cp: number) => String.fromCodePoint(cp);
const FFFD = ch(0xfffd);

test("lines are numbered as bundle-v1 section 4 numbers them", () => {
  const cases: [string, string[]][] = [
    ["", []],
    ["a", ["a"]],
    ["a\n", ["a"]],
    ["\n", [""]],
    ["\n\n", ["", ""]],
    ["a\nb", ["a", "b"]],
    ["a\r\nb\r\n", ["a", "b"]],
    ["a\rb\n", ["a\rb"]],
    ["a\r", ["a\r"]],
    ["a\r\r\n", ["a\r"]],
    ["a\n\r\n", ["a", ""]],
  ];
  for (const [raw, want] of cases) assert.deepEqual(splitLines(enc.encode(raw)), want, JSON.stringify(raw));
});

test("lines are cleaned as the collector's cleanLine cleans them", () => {
  const cases: [Uint8Array, boolean, string][] = [
    [bytes("plain text"), false, "plain text"],
    [bytes("tab\tkept"), false, "tab\tkept"],
    [bytes("\x1b[31mred\x1b[0m and \x1b[1;32mgreen\x1b[m"), false, "red and green"],
    [bytes("\x1b[38;5;196mcolour\x1b[39m"), false, "colour"],
    [bytes("\x1b]8;;https://example.com\x07link\x1b]8;;\x07"), false, "link"],
    [bytes("\x1b]0;window title\x1b\\after"), false, "after"],
    [bytes("\x1bPdevice control\x1b\\after"), false, "after"],
    [bytes("\x1b(Bcharset"), false, "charset"],
    [bytes("\x1b7saved\x1b8"), false, "saved"],
    [bytes("lone escape\x1b"), false, "lone escape"],
    [bytes("unterminated \x1b[12"), false, "unterminated "],
    [bytes("unterminated \x1b]0;title"), false, "unterminated "],
    [bytes("csi cut \x1b[3\x07x"), false, "csi cut x"],
    [bytes(`c1 ${ch(0x9b)}31mcsi${ch(0x9b)}0m`), false, "c1 csi"],
    [bytes(`c1 ${ch(0x9d)}osc${ch(0x9c)}end`), false, "c1 end"],
    [bytes("nul\x00 del\x7f bel\x07 bs\x08 cr\r vt\v ff\f"), false, "nul del bel bs cr vt ff"],
    [bytes(`c1 ${ch(0x85)}next ${ch(0x80)}${ch(0x9f)}`), false, "c1 next "],
    // The browser's decoder writes one U+FFFD per malformed sequence; the
    // collector writes one per run of them.
    [bytes("bad ", [0xff, 0xfe], " utf-8"), false, `bad ${FFFD}${FFFD} utf-8`],
    [bytes("overlong ", [0xc0, 0xaf], " and surrogate ", [0xed, 0xa0, 0x80]), false, `overlong ${FFFD}${FFFD} and surrogate ${FFFD}${FFFD}${FFFD}`],
    [bytes("cut ", [0xe2, 0x82]), false, `cut ${FFFD}`],
    [bytes(`${ch(0xfeff)}bom on line 1`), true, "bom on line 1"],
    [bytes(`${ch(0xfeff)}bom later`), false, `${ch(0xfeff)}bom later`],
    [bytes("##[error]Process completed with exit code 1."), false, "##[error]Process completed with exit code 1."],
  ];
  for (const [raw, first, want] of cases) {
    const [line] = splitLines(raw);
    assert.equal(cleanLine(line, first), want, JSON.stringify(want));
  }
});

test("a byte-order mark is dropped from line 1 only, through readLog", () => {
  const lines = readLog(bytes([0xef, 0xbb, 0xbf], "first\n", [0xef, 0xbb, 0xbf], "second\n"));
  assert.deepEqual(
    lines.map((l) => l.body),
    ["first", `${ch(0xfeff)}second`],
  );
  // Shown, the second is named rather than hidden.
  assert.deepEqual(displayParts(lines[1].body), [{ codePoint: "U+FEFF" }, { text: "second" }]);
});

test("the inspection markers match as contracts/inspection-v0.md section 3 says", () => {
  const cases: [string, string[]][] = [
    ["##[error]Process completed with exit code 1.", ["gha_error"]],
    ["npm ERR! code ELIFECYCLE", ["npm_error"]],
    ["npm error", ["npm_error"]],
    ["npm error code 1", ["npm_error"]],
    ["npm errors", []],
    ["    --- FAIL: TestParse (0.00s)", ["go_test_fail"]],
    ["FAIL", ["go_test_fail"]],
    ["FAIL\texample.com/pkg\t0.01s", ["go_test_fail"]],
    ["  FAIL src/a.test.js", []],
    ["FAILED tests/test_a.py::test_b - assert 1 == 2", ["pytest_failed"]],
    ["  Traceback (most recent call last):", ["python_traceback"]],
    ["panic: runtime error: index out of range", ["go_panic"]],
    ["  TypeError: x is not a function", ["error_line"]],
    ["Error: boom", ["error_line"]],
    ["Some Error: boom", []],
    ["the request timed out.", ["timeout"]],
    ["TimeoutError: waited 30000ms", ["error_line", "timeout"]],
    ["untimed outer", []],
    ["3 failed, 10 passed", ["failed_count"]],
    ["0 failed", []],
    ["03 failed", []],
    ["x3 failed", []],
    ["3 failedx", []],
  ];
  for (const [body, want] of cases) assert.deepEqual(errorMarkers(body), want, body);
  assert.equal(exitCode("##[error]Process completed with exit code 2."), 2);
  assert.equal(exitCode("Process completed with exit code 0."), null);
  assert.equal(exitCode("Process completed with exit code 01."), null);
  assert.equal(exitCode(`Process completed with exit code 1${"0".repeat(10)}`), null);
});

test("a line's timestamp is set apart from its body, and markers are counted by kind", () => {
  const lines = readLog(
    enc.encode(
      [
        "2026-12-05T10:00:01.1234567Z ##[group]Run npm test",
        "2026-12-05T10:00:02Z FAIL src/parser.test.js",
        "not a timestamp 2026-12-05T10:00:02Z",
        "2026-12-05T10:00:04.0000000Z ##[error]Process completed with exit code 1.",
      ].join("\n") + "\n",
    ),
  );
  assert.deepEqual(
    lines.map((l) => [l.n, l.timestamp, l.body]),
    [
      [1, "2026-12-05T10:00:01.1234567Z", "##[group]Run npm test"],
      [2, "2026-12-05T10:00:02Z", "FAIL src/parser.test.js"],
      [3, null, "not a timestamp 2026-12-05T10:00:02Z"],
      [4, "2026-12-05T10:00:04.0000000Z", "##[error]Process completed with exit code 1."],
    ],
  );
  assert.deepEqual(summarize(lines), [
    { marker: "gha_error", count: 1, lines: [4] },
    { marker: "go_test_fail", count: 1, lines: [2] },
    { marker: "nonzero_exit", count: 1, lines: [4] },
    { marker: "step_header", count: 1, lines: [1] },
  ]);
});

test("characters that are invisible or change direction are named for display, apart from the text", () => {
  assert.deepEqual(displayParts(`a${ch(0x202e)}b${ch(0x200b)}c${ch(0x2028)}d`), [
    { text: "a" },
    { codePoint: "U+202E" },
    { text: "b" },
    { codePoint: "U+200B" },
    { text: "c" },
    { codePoint: "U+2028" },
    { text: "d" },
  ]);
  // Characters Unicode says to show as nothing, beyond the format
  // characters: fillers, a variation selector, the combining grapheme
  // joiner, a Mongolian selector, an invisible operator and a tag-range
  // selector.
  for (const cp of [0x3164, 0x115f, 0xffa0, 0x34f, 0xfe0f, 0x180b, 0x2065, 0xe0100]) {
    assert.deepEqual(displayParts(`x${ch(cp)}y`), [{ text: "x" }, { codePoint: `U+${cp.toString(16).toUpperCase().padStart(4, "0")}` }, { text: "y" }], cp.toString(16));
  }
  // A log's own text that looks like a code point stays text.
  assert.deepEqual(displayParts("[U+202E]"), [{ text: "[U+202E]" }]);
  assert.deepEqual(displayParts("plain"), [{ text: "plain" }]);
  assert.deepEqual(displayParts(""), []);
});
