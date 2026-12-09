import { test } from "node:test";
import assert from "node:assert/strict";
import { contextStats, fromPrepared, modelText, scorerText, shownLines } from "../src/context.ts";
import { samplePrepared } from "../testdata/fixtures.ts";

test("a prepared log becomes its selected lines and gaps", () => {
  const ctx = fromPrepared(samplePrepared());
  assert.equal(ctx.totalLines, 8);
  assert.equal(
    modelText(ctx),
    [
      "... 2 lines omitted ...",
      "3| Error: token [REDACTED:github-token] rejected",
      "4|   at step   two",
      "... 1 lines omitted ...",
      "6| ##[error]Process completed with exit code 1.",
      "... 2 lines omitted ...",
    ].join("\n"),
  );
  assert.equal(
    scorerText(ctx),
    [
      "... 2 lines omitted ...",
      "Error: token [REDACTED:github-token] rejected",
      "  at step   two",
      "... 1 lines omitted ...",
      "##[error]Process completed with exit code 1.",
      "... 2 lines omitted ...",
    ].join("\n"),
  );
  assert.deepEqual([...shownLines(ctx).keys()], [3, 4, 6]);
  assert.deepEqual(contextStats(ctx), {
    lines_shown: 3,
    gaps: 3,
    lines_omitted: 5,
    model_chars: modelText(ctx).length,
    scorer_chars: scorerText(ctx).length,
  });
});

test("a line with no number is shown but cannot be cited", () => {
  const ctx = { items: [{ kind: "line" as const, text: "summary line" }, { kind: "line" as const, n: 9, text: "x" }] };
  assert.equal(modelText(ctx), "| summary line\n9| x");
  assert.equal(scorerText(ctx), "summary line\nx");
  assert.deepEqual([...shownLines(ctx).entries()], [[9, "x"]]);
});

test("a malformed prepared log is refused", () => {
  const noText = samplePrepared();
  delete noText.lines[2].text;
  assert.throws(() => fromPrepared(noText), /selected line 3 has no text/);
  const short = samplePrepared();
  short.line_count = 9;
  assert.throws(() => fromPrepared(short), /line_count/);
  const renumbered = samplePrepared();
  renumbered.lines[4].n = 50;
  assert.throws(() => fromPrepared(renumbered), /entry 4 has number 50/);
});
