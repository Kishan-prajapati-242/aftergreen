import { test } from "node:test";
import assert from "node:assert/strict";
import { anyOf } from "../cli/memory-check.ts";

test("the random baseline is the chance that k random records hold at least one of m", () => {
  assert.equal(anyOf(10, 0, 5), 0);
  assert.equal(anyOf(10, 10, 5), 1);
  assert.ok(Math.abs(anyOf(10, 1, 5) - 0.5) < 1e-12);
  assert.ok(Math.abs(anyOf(10, 2, 1) - 0.2) < 1e-12);
  assert.ok(Math.abs(anyOf(10, 2, 5) - (1 - (8 / 10) * (7 / 9) * (6 / 8) * (5 / 7) * (4 / 6))) < 1e-12);
  assert.equal(anyOf(3, 1, 5), 1, "fewer records than k: all are drawn");
});
