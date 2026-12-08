// bundle-wasm.test.mjs (npm run test:bundle, which builds web/wasm/bundle.wasm
// first): the hosted site's bundle producer
// (collector/cmd/aftergreen-hosted-bundle) compiled to WebAssembly and run in
// Node, whose WebAssembly engine is Chrome's, against the same command built
// natively, on a made-up log shaped like a real one (shaped-log.ts). The
// page's loader (src/lib/producer.ts) is not run here; the browser test
// (worker/test/e2e/run.mjs) runs it.
//
// It requires that the two builds give the same bundle bytes and the same
// refusals; that the contract's TypeScript validator, written apart from the
// Go one, accepts the bundle with the digest the producer reports; that every
// line of the log is accounted for; that no invented secret is in a bundle or
// a refusal; and that the module calls no network API. It reports the
// module's size and how long a bundle takes, as measured here, for the
// stand-in and for a log near the server's 2 MiB limit.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { validateBundleV2 } from "../../contracts/ts/bundle-v2.ts";
import { MARKERS, REPLACED, SENTINELS, shapedLog } from "./shaped-log.ts";

const web = fileURLToPath(new URL("..", import.meta.url));
const collector = join(web, "..", "collector");
const wasmFile = join(web, "wasm", "bundle.wasm");

// Every network API the module could reach through syscall/js records the
// call.
const network = [];
for (const name of ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "importScripts"]) {
  globalThis[name] = function () {
    network.push(name);
    throw new Error("no network in this test");
  };
}
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { sendBeacon: () => (network.push("sendBeacon"), false) } });

let produce;
let memory;
let dir;
let native;
let loadMs;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "aftergreen-bundle-test-"));
  // The native command, from the same Go installation as the WebAssembly
  // build (scripts/build-wasm.mjs).
  const env = { ...process.env, GOTOOLCHAIN: "local" };
  delete env.GOOS;
  delete env.GOARCH;
  const goroot = execFileSync("go", ["env", "GOROOT"], { env, encoding: "utf8" }).trim();
  native = join(dir, "aftergreen-hosted-bundle");
  execFileSync(join(goroot, "bin", "go"), ["build", "-trimpath", "-buildvcs=false", "-o", native, "./cmd/aftergreen-hosted-bundle"], { cwd: collector, env, stdio: "inherit" });

  await import(new URL("../wasm/wasm_exec.js", import.meta.url).href);
  globalThis.fs.writeSync = (_fd, b) => b.length;
  const started = performance.now();
  ({ produce, memory } = await startInstance());
  loadMs = performance.now() - started;
});

// An instance of the module, started as the producer's thread starts one
// for each bundle: its function, and its memory, which only grows.
async function startInstance() {
  const go = new globalThis.Go();
  go.exit = () => {};
  const { instance } = await WebAssembly.instantiate(readFileSync(wasmFile), go.importObject);
  void go.run(instance);
  const fn = globalThis.aftergreenHostedBundle;
  assert.equal(typeof fn, "function");
  return { produce: fn, memory: instance.exports.mem };
}

after(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const utf8 = (s) => new TextEncoder().encode(s);
const sha = (b) => createHash("sha256").update(b).digest("hex");
const log = shapedLog(1);

// What the page would send for this log: the read's facts as the site keeps
// them (times from toISOString, with milliseconds) and the server's findings.
function readFor(bytes, over = {}) {
  const r = {
    api_version: "2026-03-10",
    created_at: "2026-12-07T12:00:00.250Z",
    repository: { id: 1001, full_name: "example-org/example-repo", visibility: "public" },
    workflow: { id: 2001, path: ".github/workflows/ci.yml" },
    run: { id: 3001, attempt: 1, attempt_started_at: "2026-12-05T13:59:50.000Z", event: "push", branch: "main", head_sha: "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b" },
    job: { id: 4001, name: "test (chromium)", status: "completed", conclusion: "failure", started_at: "2026-12-05T13:59:55.000Z", completed_at: "2026-12-05T14:16:00.000Z" },
    log: { received_bytes: bytes.byteLength, received_sha256: sha(bytes), extent: "complete" },
  };
  for (const [path, value] of Object.entries(over)) {
    const keys = path.split(".");
    const last = keys.pop();
    let at = r;
    for (const k of keys) at = at[k];
    if (value === undefined) delete at[last];
    else at[last] = value;
  }
  return r;
}

// The native command on the same two inputs: the bundle's bytes, or the
// refusal's JSON.
function runNative(readBytes, logBytes) {
  const readPath = join(dir, "read.json");
  const logPath = join(dir, "job.log");
  writeFileSync(readPath, readBytes);
  writeFileSync(logPath, logBytes);
  const out = spawnSync(native, [readPath, logPath], { maxBuffer: 64 << 20 });
  assert.ok(out.status === 0 || out.status === 1, `the native command exited ${out.status}: ${out.stderr}`);
  return out.status === 0 ? { bundle: new Uint8Array(out.stdout) } : { refusal: out.stdout.toString("utf8").trimEnd() };
}

function firstDifference(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

function holdsSentinel(text) {
  return SENTINELS.filter((s) => text.includes(s));
}

test("for a real-log-shaped log, the WebAssembly build gives the native build's bundle, byte for byte", async (t) => {
  // The stand-in's own shape, not a result.
  let newlines = 0;
  for (const b of log) if (b === 10) newlines++;
  const lineCount = newlines + (log.at(-1) === 10 ? 0 : 1);
  assert.ok(lineCount >= 1850 && lineCount <= 2000 && log.byteLength >= 180_000 && log.byteLength <= 220_000, `the stand-in has ${lineCount} lines and ${log.byteLength} bytes`);
  assert.equal(Buffer.compare(Buffer.from(shapedLog(1)), Buffer.from(log)), 0, "the stand-in is not the same each time");

  const readBytes = utf8(JSON.stringify(readFor(log)));
  const out = produce(readBytes, log);
  assert.ok(out.bundle instanceof Uint8Array, `refused: ${out.refusal}`);
  const nat = runNative(readBytes, log);
  assert.ok(nat.bundle, `the native build refused: ${nat.refusal}`);
  assert.equal(firstDifference(out.bundle, nat.bundle), -1, "the two builds' bundles differ");

  // The TypeScript validator accepts it, with the producer's digest.
  const summary = JSON.parse(out.summary);
  const v = await validateBundleV2(out.bundle);
  assert.ok(v.ok, `the TypeScript validator refused the bundle: ${v.code} at ${v.pointer}`);
  assert.equal(v.evidenceSha256, summary.evidence_sha256);

  const doc = JSON.parse(new TextDecoder().decode(out.bundle));
  assert.equal(doc.schema, "aftergreen.bundle.v2");
  assert.equal(doc.collection.metadata_authentication, "github_app_user");
  const src = doc.sources.find((s) => s.kind === "job_log");
  assert.deepEqual(
    [src.status, src.extent, src.authentication, src.transfer, src.received_bytes, src.received_sha256, src.line_count],
    ["present", "complete", "github_app_user", "relayed", log.byteLength, sha(log), lineCount],
  );
  assert.deepEqual(doc.runs[0].runner.labels, []);
  // GitHub's times are whole seconds; the site's milliseconds are dropped.
  assert.equal(doc.created_at, "2026-12-07T12:00:00Z");
  assert.equal(doc.runs[0].job.started_at, "2026-12-05T13:59:55Z");

  // Every line is included or omitted for a reason, exactly once.
  const fate = new Map();
  for (const l of src.lines) {
    assert.ok(!fate.has(l.n), `line ${l.n} twice`);
    fate.set(l.n, "included");
  }
  for (const o of src.omitted) {
    for (let n = o.start; n <= o.end; n++) {
      assert.ok(!fate.has(n), `line ${n} twice`);
      fate.set(n, o.reason);
    }
  }
  assert.equal(fate.size, lineCount);
  // The failure's markers are included; the key block is withheld.
  for (const m of MARKERS) {
    const found = src.lines.filter((l) => l.text.includes(m));
    assert.equal(found.length, 1, `the bundle includes ${JSON.stringify(m)} ${found.length} times`);
  }
  const reasons = new Set(src.omitted.map((o) => o.reason));
  for (const r of ["outside_selected_span", "redacted", "line_too_long"]) assert.ok(reasons.has(r), `no line omitted as ${r}`);
  // The secrets beside the failure are in lines the bundle includes, each
  // replaced by its rule's marker: redaction, not selection, keeps them out.
  for (const r of REPLACED) assert.ok(src.lines.some((l) => l.text.includes(r)), `no included line holds ${r}`);
  for (const rule of ["authorization", "url-query", "npm-token", "github-token"]) assert.ok(summary.job_log.redactions[rule] >= 1, `no ${rule} replacement`);
  assert.deepEqual(holdsSentinel(new TextDecoder().decode(out.bundle)), []);
  assert.deepEqual(holdsSentinel(out.summary), []);

  // How long it takes here, after the module has loaded.
  const times = [];
  for (let i = 0; i < 5; i++) {
    const started = performance.now();
    const again = produce(readBytes, log);
    times.push(performance.now() - started);
    assert.equal(firstDifference(again.bundle, out.bundle), -1, "a second call gave other bytes");
  }
  times.sort((a, b) => a - b);
  const size = readFileSync(wasmFile);
  t.diagnostic(`module: ${size.byteLength} bytes, ${gzipSync(size, { level: 9 }).byteLength} gzipped; compiled and started in ${loadMs.toFixed(0)} ms`);
  t.diagnostic(`stand-in log: ${log.byteLength} bytes, ${lineCount} lines; bundle ${out.bundle.byteLength} bytes, ${src.lines.length} lines included, ${src.omitted.length} omitted ranges, ${src.redactions} ${src.redactions === 1 ? "replacement" : "replacements"} by redaction`);
  t.diagnostic(`a bundle in ${times[2].toFixed(1)} ms (median of 5; ${times[0].toFixed(1)} to ${times[4].toFixed(1)} ms)`);
});

test("a log near the server's 2 MiB limit gives the native build's bundle, and how long that takes here", async (t) => {
  // Ten copies of the stand-in, one after another: under the server's
  // 2,097,152 bytes.
  const copies = 10;
  const big = new Uint8Array(copies * (log.byteLength + 1) - 1);
  for (let i = 0; i < copies; i++) {
    big.set(log, i * (log.byteLength + 1));
    if (i < copies - 1) big[(i + 1) * (log.byteLength + 1) - 1] = 10;
  }
  assert.ok(big.byteLength > 2_000_000 && big.byteLength <= 2 * 1024 * 1024, `${big.byteLength} bytes`);
  const readBytes = utf8(JSON.stringify(readFor(big)));
  // First on a new instance, as the page builds every bundle: its time, and
  // its memory after the one build.
  const fresh = await startInstance();
  const freshStarted = performance.now();
  const first = fresh.produce(readBytes, big);
  const freshMs = performance.now() - freshStarted;
  const freshBytes = fresh.memory.buffer.byteLength;
  assert.ok(first.bundle instanceof Uint8Array, `refused: ${first.refusal}`);
  const times = [];
  let out = null;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    const again = produce(readBytes, big);
    times.push(performance.now() - started);
    assert.ok(again.bundle instanceof Uint8Array, `refused: ${again.refusal}`);
    if (out) assert.equal(firstDifference(again.bundle, out.bundle), -1, "a second call gave other bytes");
    out = again;
  }
  assert.equal(firstDifference(first.bundle, out.bundle), -1, "a new instance gave other bytes");
  const nativeStarted = performance.now();
  const nat = runNative(readBytes, big);
  const nativeMs = performance.now() - nativeStarted;
  assert.ok(nat.bundle, `the native build refused: ${nat.refusal}`);
  assert.equal(firstDifference(out.bundle, nat.bundle), -1, "the two builds' bundles differ");
  const v = await validateBundleV2(out.bundle);
  assert.ok(v.ok, `the TypeScript validator refused the bundle: ${v.code} at ${v.pointer}`);
  assert.equal(v.evidenceSha256, JSON.parse(out.summary).evidence_sha256);
  assert.deepEqual(holdsSentinel(new TextDecoder().decode(out.bundle)), []);
  times.sort((a, b) => a - b);
  t.diagnostic(
    `a ${big.byteLength}-byte log (${copies} copies of the stand-in): a bundle in ${times[1].toFixed(0)} ms (median of 3; ${times[0].toFixed(0)} to ${times[2].toFixed(0)} ms); the native command, once, in ${nativeMs.toFixed(0)} ms with its start and file writes`,
  );
  t.diagnostic(`on a new instance, as the page builds each bundle: ${freshMs.toFixed(0)} ms, and its WebAssembly memory then ${freshBytes} bytes (${(freshBytes / 2 ** 20).toFixed(1)} MiB)`);
});

test("a refusal is the native build's, word for word, and repeats nothing from the log", () => {
  const cases = [
    ["a byte count that is not the server's", readFor(log, { "log.received_bytes": log.byteLength + 1 }), "bytes_mismatch"],
    ["a SHA-256 that is not the server's", readFor(log, { "log.received_sha256": "0".repeat(64) }), "bytes_mismatch"],
    ["a pull request's run", readFor(log, { "run.event": "pull_request" }), "not_representable", "/runs/0/event"],
    ["a branch GitHub did not give", readFor(log, { "run.branch": null }), "not_representable", "/runs/0/branch"],
    ["no repository ID", readFor(log, { "repository.id": null }), "not_representable", "/runs/0/repository/id"],
    ["a name made safe to show", readFor(log, { "workflow.path": ".github/workflows/[U+202E]ci.yml" }), "not_representable", "/runs/0/workflow/path"],
    ["a job that succeeded", readFor(log, { "job.conclusion": "success" }), "job_not_failed"],
    ["a job still running", readFor(log, { "job.status": "in_progress" }), "job_not_failed"],
    ["a repository not read as public", readFor(log, { "repository.visibility": "private" }), "invalid_request"],
    ["an unknown member", readFor(log, { "log.host": "productionresultssa7.blob.core.windows.net" }), "invalid_request"],
    ["a missing member", readFor(log, { "log.extent": undefined }), "not_representable"],
    ["a time with an offset", readFor(log, { created_at: "2026-12-07T12:00:00+01:00" }), "invalid_request"],
    ["a time with a fraction of a second", readFor(log, { "job.started_at": "2026-12-05T13:59:55.500Z" }), "not_representable", "/runs/0/job/started_at"],
  ];
  for (const [what, read, code, pointer] of cases) {
    const readBytes = utf8(JSON.stringify(read));
    const out = produce(readBytes, log);
    assert.ok(typeof out.refusal === "string" && !out.bundle, `${what}: not refused`);
    const r = JSON.parse(out.refusal);
    assert.equal(r.code, code, `${what}: ${out.refusal}`);
    if (pointer) assert.equal(r.pointer, pointer, `${what}: ${out.refusal}`);
    assert.equal(runNative(readBytes, log).refusal, out.refusal, `${what}: the native build refused otherwise`);
    assert.deepEqual(holdsSentinel(out.refusal), [], what);
  }
  // Text that is not the expected JSON, or more than one value.
  for (const text of ["", "null", "[]", "{", '{"api_version":"2026-03-10"} {}', JSON.stringify(readFor(log)) + " 1"]) {
    const out = produce(utf8(text), log);
    assert.equal(JSON.parse(out.refusal).code, "invalid_request", JSON.stringify(text));
    assert.equal(runNative(utf8(text), log).refusal, out.refusal);
  }
});

// The module copies at most a limit and one byte of each argument into its
// memory, and refuses what is longer.
test("a log or read past its limit is refused without being copied whole into the module", () => {
  const big = new Uint8Array(48 << 20);
  big.set(log);
  const before = memory.buffer.byteLength;
  const out = produce(utf8(JSON.stringify(readFor(big))), big);
  assert.equal(JSON.parse(out.refusal).code, "invalid_request");
  const grown = memory.buffer.byteLength - before;
  assert.ok(grown < 16 << 20, `the module's memory grew by ${grown} bytes`);
  const read = readFor(log, { "job.name": "x".repeat(17 * 1024) });
  assert.equal(JSON.parse(produce(utf8(JSON.stringify(read)), log).refusal).code, "invalid_request");
});

test("arguments that are not two Uint8Arrays are refused, and the page's buffers are not changed", () => {
  const readBytes = utf8(JSON.stringify(readFor(log)));
  const copies = [readBytes.slice(), log.slice()];
  assert.ok(produce(readBytes, log).bundle);
  assert.equal(firstDifference(readBytes, copies[0]), -1);
  assert.equal(firstDifference(log, copies[1]), -1);
  for (const args of [[], [readBytes], [readBytes, log, log], [JSON.stringify(readFor(log)), log], [readBytes, log.buffer], [readBytes, null]]) {
    const out = produce(...args);
    assert.equal(JSON.parse(out.refusal).code, "invalid_request", `${args.length} arguments`);
  }
});

// Run last: nothing above reached a network API.
test("the module called no network API while it built and refused", () => {
  assert.deepEqual(network, []);
});
