// The account API contract's input rules, as the web build and the Worker
// both use them. Run: node --test contracts/ts/account-api-v0.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { INVESTIGATION_ID, LIMITS, checkText, codePoints, parseRunUrl, runUrl } from "./account-api-v0.ts";

test("a run address becomes its parts, and its canonical address", () => {
  const cases: [string, ReturnType<typeof parseRunUrl>][] = [
    ["https://github.com/o/r/actions/runs/1", { ok: true, run: { owner: "o", repo: "r", runId: 1, attempt: null, jobId: null } }],
    [" https://github.com/o/r/actions/runs/1/ ", { ok: true, run: { owner: "o", repo: "r", runId: 1, attempt: null, jobId: null } }],
    ["https://github.com/o-1/r.js/actions/runs/47251252065/attempts/3", { ok: true, run: { owner: "o-1", repo: "r.js", runId: 47251252065, attempt: 3, jobId: null } }],
    ["https://github.com/o/r/actions/runs/5/job/6?pr=1#step:2:3", { ok: true, run: { owner: "o", repo: "r", runId: 5, attempt: null, jobId: 6 } }],
    ["https://github.com/o/r/actions/runs/5/attempts/2/job/6", { ok: true, run: { owner: "o", repo: "r", runId: 5, attempt: 2, jobId: 6 } }],
    ["https://github.com/o/r/actions/runs/5/job/9007199254740991/", { ok: true, run: { owner: "o", repo: "r", runId: 5, attempt: null, jobId: 9007199254740991 } }],
  ];
  for (const [input, want] of cases) assert.deepEqual(parseRunUrl(input), want, input);
  const run = { owner: "o", repo: "r", runId: 5 };
  assert.equal(runUrl({ ...run, attempt: null, jobId: null }), "https://github.com/o/r/actions/runs/5");
  assert.equal(runUrl({ ...run, attempt: 2, jobId: null }), "https://github.com/o/r/actions/runs/5/attempts/2");
  // A job's own page, with or without the attempt the address gave.
  assert.equal(runUrl({ ...run, attempt: null, jobId: 6 }), "https://github.com/o/r/actions/runs/5/job/6");
  assert.equal(runUrl({ ...run, attempt: 2, jobId: 6 }), "https://github.com/o/r/actions/runs/5/job/6");
});

test("anything else is refused", () => {
  for (const input of [
    "https://github.com/o/r/actions/runs/1/job",
    "https://github.com/o/r/actions/runs/1/job/2/extra",
    "https://github.com/o/r/actions/runs/1/attempts/2/attempts/3",
    "https://github.com/o/r/actions/runs/1/job/2/attempts/3",
    "https://github.com/o/r/actions/runs/1/job/0",
    "https://github.com/o/r/actions/runs/1/job/9007199254740993",
    "https://github.com/o/r/actions/runs/-1",
    "https://github.com/o/./actions/runs/1",
    "https://github.com/o/r/actions/runs/1e3",
    "https://github.com/o/r/actions/runs/0x10",
    "https://github.com/o/r/actions/runs/1 2",
    "https://github.com\\o\\r\\actions\\runs\\x",
    "https://raw.githubusercontent.com/o/r/actions/runs/1",
    "file:///etc/passwd",
    "https://github.com/o/r/actions/runs/" + "9".repeat(17),
    undefined,
    {},
  ]) {
    assert.deepEqual(parseRunUrl(input), { ok: false }, String(input));
  }
});

test("text is trimmed and counted in code points; controls and direction overrides are refused", () => {
  const glass = String.fromCodePoint(0x1f50d);
  assert.equal(codePoints(glass.repeat(3)), 3);
  assert.deepEqual(checkText(`  ${glass.repeat(LIMITS.titleMax)} `, LIMITS.titleMax), { ok: true, value: glass.repeat(LIMITS.titleMax) });
  assert.deepEqual(checkText(glass.repeat(LIMITS.titleMax + 1), LIMITS.titleMax), { ok: false });
  for (const c of [0x0, 0x8, 0xa, 0x1f, 0x7f, 0x9f, 0x61c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069]) {
    assert.deepEqual(checkText(`a${String.fromCodePoint(c)}b`, 10), { ok: false }, c.toString(16));
  }
  for (const c of [0x20, 0xa0, 0xe9, 0x61b, 0x61d, 0x200d, 0x2030, 0x2070]) assert.equal(checkText(`a${String.fromCodePoint(c)}b`, 10).ok, true, c.toString(16));
  assert.deepEqual(checkText(`a${String.fromCharCode(0xdc00)}`, 10), { ok: false });
  assert.deepEqual(checkText(`a${String.fromCharCode(0xd800)}`, 10), { ok: false });
  assert.deepEqual(checkText(1, 10), { ok: false });
});

test("an investigation ID is 22 base64url characters", () => {
  assert.ok(INVESTIGATION_ID.test("AbCdEfGhIjKlMnOpQrSt_-"));
  for (const id of ["", "A".repeat(21), "A".repeat(23), "A".repeat(21) + "=", "A".repeat(21) + "/"]) assert.ok(!INVESTIGATION_ID.test(id), id);
});
