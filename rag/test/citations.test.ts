import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCitations } from "../src/citations.ts";
import { fromPrepared, shownLines } from "../src/context.ts";
import { samplePrepared } from "../testdata/fixtures.ts";

const shown = shownLines(fromPrepared(samplePrepared()));
const ev = (start_line: number, end_line: number, quote: string) => ({ start_line, end_line, quote, reason: "r" });

test("a quote within the cited lines is verified, whitespace collapsed", () => {
  const items = [ev(3, 3, "token [REDACTED:github-token] rejected"), ev(4, 4, "at step two"), ev(3, 4, "rejected\n  at step"), ev(3, 4, "rejected at   step two")];
  const out = checkCitations(items, shown);
  assert.deepEqual(out.verified, items);
  assert.deepEqual(out.dropped, []);
});

test("citations of lines not shown, empty quotes and quotes elsewhere are dropped", () => {
  const out = checkCitations(
    [
      ev(5, 5, "anything"), // withheld
      ev(4, 6, "at step two"), // runs into a gap
      ev(1, 1, "setup"), // not selected, though its text exists in the prepared log
      ev(100, 100, "x"), // beyond the log
      ev(3, 3, "   "),
      ev(4, 4, "exit code 1"), // on line 6, not 4
      ev(3, 3, "3| Error: token"), // with the number prefix
    ],
    shown,
  );
  assert.deepEqual(out.verified, []);
  assert.deepEqual(
    out.dropped.map((d) => d.drop_reason),
    ["line_not_shown", "line_not_shown", "line_not_shown", "line_not_shown", "empty_quote", "quote_not_in_lines", "quote_not_in_lines"],
  );
});
