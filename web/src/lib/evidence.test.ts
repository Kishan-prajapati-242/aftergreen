import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { InvestigationDetail, JobSummary, RunSnapshot } from "../../../contracts/ts/account-api-v0.ts";
import type { ReceivedLog } from "./account.ts";
import { validateBundleV2 } from "../../../contracts/ts/bundle-v2.ts";
import { buildBundle, bundleTextParts, readiness, type HostedRead } from "./evidence.ts";
import { ProducerStopped, ProducerUnavailable, type Produce } from "./producer.ts";

// The page's side of a bundle: the read it gives the producer, and its
// second check of what comes back. The producer itself (Go, compiled to
// WebAssembly) is run by scripts/bundle-wasm.test.mjs, and its thread by the
// browser test (worker/test/e2e/run.mjs); here a stand-in answers with the
// shared case files of contract v2.

const cases = new URL("../../../contracts/cases-v2/", import.meta.url);
const hosted = new Uint8Array(readFileSync(new URL("valid-hosted-relayed.json", cases)));
const hostedDigest = JSON.parse(new TextDecoder().decode(hosted)).evidence_sha256 as string;

const job = (over: Partial<JobSummary> = {}): JobSummary => ({
  id: 4001,
  name: "test (ubuntu)",
  status: "completed",
  conclusion: "failure",
  startedAt: "2026-11-09T10:00:05.000Z",
  completedAt: "2026-11-09T10:03:00.000Z",
  failedSteps: [],
  url: "https://github.com/example-org/example-repo/actions/runs/3001/job/4001",
  ...over,
});
const snapshot = (over: Partial<RunSnapshot> = {}): RunSnapshot => ({
  readAt: "2026-11-10T12:00:00.000Z",
  attempt: 1,
  latestAttempt: 1,
  repositoryId: 1001,
  repositoryFullName: "example-org/example-repo",
  workflowId: 2001,
  title: "Fix the parser",
  workflowName: "CI",
  workflowPath: ".github/workflows/ci.yml",
  event: "push",
  branch: "main",
  headSha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b",
  status: "completed",
  conclusion: "failure",
  startedAt: "2026-11-09T10:00:00.000Z",
  visibility: "public",
  jobs: [job()],
  jobsTotal: 1,
  ...over,
});
const detail = (github: RunSnapshot | null): InvestigationDetail => ({
  id: "AAAAAAAAAAAAAAAAAAAAAA",
  title: "t",
  run: { owner: "example-org", repo: "example-repo", runId: 3001, attempt: null, jobId: null, url: "https://github.com/example-org/example-repo/actions/runs/3001" },
  createdAt: "2026-11-10T12:00:00.000Z",
  selectedJobId: 4001,
  github,
  logs: [],
});
const received: ReceivedLog = {
  bytes: new Uint8Array(1187),
  sha256: "549f244e5bf5faf31b6c080d9e2920a411825786cb9479c38ff91352350eb461",
  extent: "complete",
  declaredBytes: 1187,
  host: "productionresultssa7.blob.core.windows.net",
  receivedAt: "2026-11-10T12:00:00.000Z",
  jobId: 4001,
  tokenRevoked: true,
};
const NOW = new Date("2026-12-07T12:00:00.250Z");

test("the read is the run read's facts and the server's findings, nothing filled in", () => {
  const r = readiness(detail(snapshot()), received, NOW);
  assert.ok(r.ok);
  assert.deepEqual(r.read, {
    api_version: "2026-03-10",
    created_at: "2026-12-07T12:00:00.250Z",
    repository: { id: 1001, full_name: "example-org/example-repo", visibility: "public" },
    workflow: { id: 2001, path: ".github/workflows/ci.yml" },
    run: { id: 3001, attempt: 1, attempt_started_at: "2026-11-09T10:00:00.000Z", event: "push", branch: "main", head_sha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b" },
    job: { id: 4001, name: "test (ubuntu)", status: "completed", conclusion: "failure", started_at: "2026-11-09T10:00:05.000Z", completed_at: "2026-11-09T10:03:00.000Z" },
    log: { received_bytes: 1187, received_sha256: received.sha256, extent: "complete" },
  });
  // What GitHub did not give stays null, for the producer to refuse.
  const gaps = readiness(detail(snapshot({ branch: null, workflowPath: null, event: null })), received, NOW);
  assert.ok(gaps.ok);
  assert.deepEqual([gaps.read.run.branch, gaps.read.workflow.path, gaps.read.run.event], [null, null, null]);
});

test("without a run read, a failed job or the IDs, nothing is asked of the producer", () => {
  assert.deepEqual(readiness(null, received, NOW), { ok: false, why: "no-read" });
  assert.deepEqual(readiness(detail(null), received, NOW), { ok: false, why: "no-read" });
  assert.deepEqual(readiness(detail(snapshot({ jobs: [] })), received, NOW), { ok: false, why: "no-job" });
  assert.deepEqual(readiness(detail(snapshot({ jobs: [job({ conclusion: "success" })] })), received, NOW), { ok: false, why: "no-job" });
  assert.deepEqual(readiness(detail(snapshot({ jobs: [job({ status: "in_progress" })] })), received, NOW), { ok: false, why: "no-job" });
  // A run read stored before the IDs were kept lacks them.
  for (const key of ["repositoryId", "repositoryFullName", "workflowId"] as const) {
    const old = snapshot();
    delete old[key];
    assert.deepEqual(readiness(detail(old), received, NOW), { ok: false, why: "read-again" });
  }
});

test("an ID or name GitHub did not give is passed on as null, for the producer to refuse, not read again", () => {
  const r = readiness(detail(snapshot({ repositoryId: null, repositoryFullName: null, workflowId: null })), received, NOW);
  assert.ok(r.ok);
  assert.deepEqual([r.read.repository.id, r.read.repository.full_name, r.read.workflow.id], [null, null, null]);
});

const read = (readiness(detail(snapshot()), received, NOW) as { ok: true; read: HostedRead }).read;
const answering =
  (bundle: Uint8Array, summary: unknown, seen?: (r: unknown, l: Uint8Array) => void): Produce =>
  async (r, l) => {
    seen?.(JSON.parse(new TextDecoder().decode(r)), l);
    return { bundle, summary: JSON.stringify(summary) };
  };

test("a bundle both validators accept is shown from its own members", async () => {
  let asked: unknown;
  const log = new Uint8Array([1, 2, 3]);
  const out = await buildBundle(
    read,
    log,
    12,
    undefined,
    answering(hosted, { evidence_sha256: hostedDigest, job_log: { redactions: { "github-token": 1 } }, unresolved: ["a note"] }, (r, l) => {
      asked = r;
      assert.equal(l, log);
    }),
  );
  assert.deepEqual(asked, read);
  assert.equal(out.kind, "built");
  if (out.kind !== "built") return;
  const b = out.bundle;
  assert.equal(b.digest, hostedDigest);
  assert.equal(b.fileName, "aftergreen-bundle-v2-synthetic-hosted-shape.json");
  assert.equal(b.lineCount, 12);
  assert.deepEqual(
    b.lines.map((l) => l.n),
    [1, 5, 6, 7, 11, 12],
  );
  assert.deepEqual(b.omittedLines, { outside_selected_span: 3, line_too_long: 0, line_limit: 0, redacted: 3 });
  assert.equal(b.redactions, 1);
  assert.deepEqual(
    b.missing.map((m) => `${m.kind}:${m.reason}`),
    ["lockfile:not_collected", "manifest:not_collected", "workflow_file:not_collected"],
  );
  assert.equal(b.checkout, "unresolved (workflow_not_collected)");
  assert.deepEqual(b.labels, []);
  assert.deepEqual(b.byRule, { "github-token": 1 });
  assert.deepEqual(b.notes, ["a note"]);
  // The page keeps its own copy of the bytes.
  assert.notEqual(b.bytes, hosted);
});

test("a bundle the TypeScript validator refuses, or whose digest differs, is not shown as checked", async () => {
  const flipped = hosted.slice();
  flipped[flipped.indexOf(0x7b, 10)] = 0x20; // an object's opening brace
  let out = await buildBundle(read, new Uint8Array(), 0, undefined, answering(flipped, { evidence_sha256: hostedDigest }));
  assert.equal(out.kind, "disagree");
  out = await buildBundle(read, new Uint8Array(), 0, undefined, answering(hosted, { evidence_sha256: "0".repeat(64) }));
  assert.deepEqual(out, { kind: "disagree", detail: "The two validators computed different evidence digests." });
  out = await buildBundle(read, new Uint8Array(), 0, undefined, async () => ({ bundle: hosted, summary: "not json" }));
  assert.equal(out.kind, "disagree");
});

test("a valid bundle of another read, or of another count of the log's lines, is not shown as checked", async () => {
  const ok = answering(hosted, { evidence_sha256: hostedDigest });
  const other = (change: (r: HostedRead) => void): HostedRead => {
    const r = structuredClone(read);
    change(r);
    return r;
  };
  const cases: [string, HostedRead, number][] = [
    ["repository's ID", other((r) => (r.repository.id = 1002)), 12],
    ["run's ID", other((r) => (r.run.id = 3002)), 12],
    ["run attempt", other((r) => (r.run.attempt = 2)), 12],
    ["commit", other((r) => (r.run.head_sha = "f".repeat(40))), 12],
    ["job's ID", other((r) => (r.job.id = 4002)), 12],
    ["log's size", other((r) => (r.log.received_bytes = 1188)), 12],
    ["log's SHA-256", other((r) => (r.log.received_sha256 = "0".repeat(64))), 12],
    ["log's completeness", other((r) => (r.log.extent = "unknown")), 12],
    ["count of the log's lines", read, 11],
  ];
  for (const [what, r, lineCount] of cases) {
    assert.deepEqual(await buildBundle(r, new Uint8Array(), lineCount, undefined, ok), { kind: "disagree", detail: `The bundle is not of this read: its ${what} differs from the page's.` }, what);
  }
  assert.equal((await buildBundle(read, new Uint8Array(), 12, undefined, ok)).kind, "built");
});

// The shared hosted case with some of its text replaced, each once, and
// sealed again with the digest the TypeScript validator recomputes for it.
async function hostedWith(pairs: [string, string][]): Promise<Uint8Array> {
  let text = new TextDecoder().decode(hosted);
  for (const [find, put] of pairs) {
    assert.equal(text.split(find).length, 2, `not once: ${find}`);
    text = text.replace(find, put);
  }
  const first = await validateBundleV2(new TextEncoder().encode(text));
  assert.ok(!first.ok && first.code === "digest_mismatch", "the edit did not change the evidence digest");
  const digest = /recomputed evidence digest is ([0-9a-f]{64})/.exec(first.detail)?.[1];
  assert.ok(digest, first.detail);
  return new TextEncoder().encode(text.replace(`"evidence_sha256": "${hostedDigest}"`, `"evidence_sha256": "${digest}"`));
}

test("a valid bundle that does not say what this site's producer says of every read is not shown as checked", async () => {
  // The shared case of a log fetched directly with gh_cli, and metadata
  // read without a credential: valid, with the same run, job and log.
  const direct = await hostedWith([
    ['"metadata_authentication": "github_app_user"', '"metadata_authentication": "none"'],
    ['"authentication": "github_app_user"', '"authentication": "gh_cli"'],
    ['"transfer": "relayed"', '"transfer": "direct"'],
  ]);
  const cases: [string, Uint8Array][] = [
    ["metadata's authentication", direct],
    ["log's authentication", await hostedWith([['"authentication": "github_app_user"', '"authentication": "gh_cli"']])],
    ["log's transfer", await hostedWith([['"transfer": "relayed"', '"transfer": "direct"']])],
    ["evidence class", await hostedWith([['"evidence_class": "collected_public"', '"evidence_class": "simulated"']])],
    ["collecting tool", await hostedWith([['"tool": "aftergreen-hosted"', '"tool": "aftergreen-collect"']])],
    ["GitHub API version", await hostedWith([['"api_version": "2026-03-10"', '"api_version": "2022-11-28"']])],
  ];
  for (const [what, bytes] of cases) {
    const v = await validateBundleV2(bytes);
    assert.ok(v.ok, `${what}: the case is not valid (${v.ok ? "" : v.code})`);
    const out = await buildBundle(read, new Uint8Array(), 12, undefined, answering(bytes, { evidence_sha256: v.evidenceSha256 }));
    assert.deepEqual(out, { kind: "disagree", detail: `The bundle is not of this read: its ${what} differs from the page's.` }, what);
  }
  const shared = (await validateBundleV2(direct)) as { ok: true; evidenceSha256: string };
  assert.equal(shared.evidenceSha256, "74bbafff902834a2e3ae53b378c50014b73a7f80faaed4627caa459c1a0dbe83", "not the shared case accept-direct-gh-cli");
});

test("a refusal is reported by its code; anything else is the producer's defect", async () => {
  const refusing = (text: string): Produce => async () => ({ refusal: text });
  assert.deepEqual(await buildBundle(read, new Uint8Array(), 0, undefined, refusing('{"code":"not_representable","pointer":"/runs/0/event","detail":"bundle v2 cannot hold this read (schema_violation)"}')), {
    kind: "refused",
    refusal: { code: "not_representable", pointer: "/runs/0/event", detail: "bundle v2 cannot hold this read (schema_violation)" },
  });
  for (const text of ['{"code":"made_up"}', "nonsense", "[]"]) {
    assert.deepEqual(await buildBundle(read, new Uint8Array(), 0, undefined, refusing(text)), { kind: "refused", refusal: { code: "producer_defect", pointer: "", detail: "" } });
  }
  assert.deepEqual(await buildBundle(read, new Uint8Array(), 0, undefined, async () => ({})), { kind: "refused", refusal: { code: "producer_defect", pointer: "", detail: "" } });
});

test("a producer that cannot start, or that the page stops, gives no bundle", async () => {
  const failing =
    (e: Error): Produce =>
    async () => {
      throw e;
    };
  assert.deepEqual(await buildBundle(read, new Uint8Array(), 0, undefined, failing(new ProducerUnavailable())), { kind: "unavailable" });
  assert.deepEqual(await buildBundle(read, new Uint8Array(), 0, undefined, failing(new Error("anything else"))), { kind: "unavailable" });
  assert.deepEqual(await buildBundle(read, new Uint8Array(), 0, undefined, failing(new ProducerStopped())), { kind: "stopped" });
  // The signal reaches the producer.
  const stop = new AbortController();
  let given: AbortSignal | undefined;
  await buildBundle(read, new Uint8Array(), 0, stop.signal, async (_r, _l, signal) => {
    given = signal;
    return { refusal: '{"code":"job_not_failed"}' };
  });
  assert.equal(given, stop.signal);
});

test("a bundle line shows its redaction markers and invisible characters as parts of their own", () => {
  const rlo = String.fromCodePoint(0x202e);
  assert.deepEqual(bundleTextParts(`Authorization: Bearer [REDACTED:authorization] then ${rlo}abc [REDACTED:github-token]`), [
    { text: "Authorization: Bearer " },
    { marker: "[REDACTED:authorization]" },
    { text: " then " },
    { codePoint: "U+202E" },
    { text: "abc " },
    { marker: "[REDACTED:github-token]" },
  ]);
  assert.deepEqual(bundleTextParts("plain"), [{ text: "plain" }]);
  assert.deepEqual(bundleTextParts(""), []);
  // Not the marker's form: left as text.
  assert.deepEqual(bundleTextParts("[REDACTED:Upper] [REDACTED:]"), [{ text: "[REDACTED:Upper] [REDACTED:]" }]);
});

test("a bundle line's leading timestamp is a part of its own, and a line the log printed a marker's form on shows its markers as text", () => {
  assert.deepEqual(bundleTextParts("2026-11-09T10:00:06.1000000Z a [REDACTED:jwt] b [REDACTED:email] c"), [
    { stamp: "2026-11-09T10:00:06.1000000Z " },
    { text: "a " },
    { marker: "[REDACTED:jwt]" },
    { text: " b " },
    { marker: "[REDACTED:email]" },
    { text: " c" },
  ]);
  // Only at the start, as GitHub writes it.
  assert.deepEqual(bundleTextParts("at 2026-11-09T10:00:06Z then"), [{ text: "at 2026-11-09T10:00:06Z then" }]);
  // The log's own line holds "[REDACTED:": no part is shown as a marker.
  assert.deepEqual(bundleTextParts("2026-11-09T10:00:06Z password=[REDACTED:x]hunter2 [REDACTED:assignment]", true), [
    { stamp: "2026-11-09T10:00:06Z " },
    { text: "password=[REDACTED:x]hunter2 [REDACTED:assignment]" },
  ]);
});
