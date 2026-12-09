import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fromPrepared } from "../src/context.ts";
import { buildMessages, PROMPT_TEXT, promptSha256, retryMessage, SYSTEM_PROMPT } from "../src/prompt.ts";
import { CATEGORIES } from "../src/types.ts";
import { samplePrepared } from "../testdata/fixtures.ts";

test("the messages are the system prompt and the numbered log", () => {
  const [system, user] = buildMessages(fromPrepared(samplePrepared()));
  assert.equal(system.role, "system");
  assert.equal(system.content, SYSTEM_PROMPT);
  assert.equal(user.role, "user");
  assert.match(user.content, /<log>\n\.\.\. 2 lines omitted \.\.\.\n3\| Error: token/);
  assert.match(user.content, /6\| ##\[error\]Process completed with exit code 1\.\n\.\.\. 2 lines omitted \.\.\.\n<\/log>$/);
});

test("log text is inserted literally", () => {
  const ctx = { items: [{ kind: "line" as const, n: 1, text: "cost $& and $1 {log}" }] };
  assert.match(buildMessages(ctx)[1].content, /1\| cost \$& and \$1 \{log\}\n<\/log>/);
  assert.equal(retryMessage("bad $& {error}").content.startsWith("Your reply could not be used: bad $& {error}."), true);
});

test("the system prompt defines exactly the thirteen categories", () => {
  const listed = [...SYSTEM_PROMPT.matchAll(/^- ([a-z_]+): /gm)].map((m) => m[1]).filter((c) => !["category", "summary", "root_cause", "confidence", "relevant_files", "relevant_tests", "evidence", "suggested_fix"].includes(c));
  assert.deepEqual(listed, [...CATEGORIES]);
});

test("the prompt holds none of LogDx-CI's prompt examples", () => {
  for (const s of ["trybuild", "dubious ownership", "prettier-all", "yarn"]) {
    assert.equal(PROMPT_TEXT.toLowerCase().includes(s), false, s);
  }
});

test("prompt_sha256 identifies the fixed prompt text", async () => {
  assert.equal(await promptSha256(), createHash("sha256").update(PROMPT_TEXT).digest("hex"));
});
