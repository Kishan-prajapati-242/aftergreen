import { test } from "node:test";
import assert from "node:assert/strict";
import { bytesText, duration, moment, outcome, retryText } from "./format.ts";

test("sizes are exact, with a rounded size from 1 KiB", () => {
  assert.equal(bytesText(0), "0 bytes");
  assert.equal(bytesText(1), "1 byte");
  assert.equal(bytesText(1023), "1,023 bytes");
  assert.equal(bytesText(1024), "1,024 bytes (1.0 KiB)");
  assert.equal(bytesText(20 * 1024 + 300), "20,780 bytes (20 KiB)");
  assert.equal(bytesText(2 * 1024 * 1024), "2,097,152 bytes (2.0 MiB)");
});

test("durations are whole seconds, minutes or hours, and nothing for a bad pair", () => {
  assert.equal(duration("2026-01-01T00:00:00Z", "2026-01-01T00:00:42Z"), "42 s");
  assert.equal(duration("2026-01-01T00:00:00Z", "2026-01-01T00:03:05Z"), "3 min 5 s");
  assert.equal(duration("2026-01-01T00:00:00Z", "2026-01-01T02:07:00Z"), "2 h 7 min");
  assert.equal(duration("2026-01-01T00:00:10Z", "2026-01-01T00:00:00Z"), "");
  assert.equal(duration("not a time", "2026-01-01T00:00:00Z"), "");
});

test("outcomes read as words", () => {
  assert.equal(outcome("completed", "failure"), "failed");
  assert.equal(outcome("completed", "success"), "succeeded");
  assert.equal(outcome("completed", "timed_out"), "timed out");
  assert.equal(outcome("completed", null), "completed");
  assert.equal(outcome("in_progress", null), "in progress");
  assert.equal(outcome("completed", "unrecognized"), "unrecognized");
});

test("a retry time is a sentence only when it is a time", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  assert.equal(retryText(undefined, now), "");
  assert.equal(retryText("soon", now), "");
  assert.equal(retryText("2026-01-01T00:00:30Z", now), "GitHub says to wait about a minute.");
  assert.match(retryText("2026-01-01T00:20:00Z", now), /^GitHub says to try again after .+\.$/);
});

test("a time that is not one is said so", () => {
  assert.equal(moment("nope"), "an unknown time");
  assert.notEqual(moment("2026-01-01T00:00:00Z"), "an unknown time");
});
