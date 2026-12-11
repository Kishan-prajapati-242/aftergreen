// An evidence bundle v2 (contracts/ts/bundle-v2.ts) from a job log received
// through this site, built in this tab by Aftergreen's Go producer, in a
// thread of its own (lib/producer.ts), and checked again on the page by the
// contract's TypeScript validator, which is written apart from the Go one.
// Only the hosted build includes this module.
//
// A bundle is the log's lines numbered as received, cleaned of terminal
// controls, redacted by Aftergreen's rules (aftergreen.redaction.1) and
// selected around the failure, with every other line accounted for by its
// reason, and every source not obtained listed as missing. One built here
// holds the job log only: no workflow file, manifest or lockfile, and so no
// resolved checkout or matrix; and no baseline, which is a separate artifact.
import { GITHUB_API_VERSION, type InvestigationDetail } from "../../../contracts/ts/account-api-v0.ts";
import { validateBundleV2 } from "../../../contracts/ts/bundle-v2.ts";
import type { ReceivedLog } from "./account.ts";
import { displayParts } from "./logtext.ts";
import { ProducerStopped, produceInThread, type Produce, type ProducerAnswer } from "./producer.ts";

// What the producer is told: hostedRead in
// collector/cmd/aftergreen-hosted-bundle/run.go, which refuses any other
// member. A null is what the site did not get from GitHub; the bundle's own
// rules then refuse it, so nothing is filled in.
export type HostedRead = {
  api_version: string;
  created_at: string;
  repository: { id: number | null; full_name: string | null; visibility: "public" };
  workflow: { id: number | null; path: string | null };
  run: { id: number; attempt: number; attempt_started_at: string | null; event: string | null; branch: string | null; head_sha: string };
  job: { id: number; name: string | null; status: string; conclusion: string | null; started_at: string | null; completed_at: string | null };
  log: { received_bytes: number; received_sha256: string; extent: string };
};

export type Readiness = { ok: true; read: HostedRead } | { ok: false; why: "no-read" | "no-job" | "read-again" };

// The read the producer needs, from the investigation's run read and the
// log's response, or why there is none yet. A run read stored before the
// repository and workflow IDs were kept lacks them: reading the run again
// fills them in. A null is GitHub's, and is passed on, for the producer to
// refuse at that member: reading the run again would give it again.
export function readiness(detail: InvestigationDetail | null, log: ReceivedLog, now: Date): Readiness {
  const g = detail?.github ?? null;
  if (!detail || !g) return { ok: false, why: "no-read" };
  const job = g.jobs.find((j) => j.id === log.jobId) ?? null;
  if (!job || job.status !== "completed" || job.conclusion !== "failure") return { ok: false, why: "no-job" };
  if (g.repositoryId === undefined || g.repositoryFullName === undefined || g.workflowId === undefined) return { ok: false, why: "read-again" };
  return {
    ok: true,
    read: {
      api_version: GITHUB_API_VERSION,
      created_at: now.toISOString(),
      repository: { id: g.repositoryId, full_name: g.repositoryFullName, visibility: g.visibility },
      workflow: { id: g.workflowId, path: g.workflowPath },
      run: { id: detail.run.runId, attempt: g.attempt, attempt_started_at: g.startedAt, event: g.event, branch: g.branch, head_sha: g.headSha },
      job: { id: job.id, name: job.name, status: job.status, conclusion: job.conclusion, started_at: job.startedAt, completed_at: job.completedAt },
      // The server's findings, from the log's response headers; the producer
      // checks the bytes against them.
      log: { received_bytes: log.bytes.byteLength, received_sha256: log.sha256, extent: log.extent },
    },
  };
}

export type BundleLine = { n: number; text: string };
export type BundleRange = { start: number; end: number; reason: string };
export type OmittedReason = "outside_selected_span" | "line_too_long" | "line_limit" | "redacted";

// A bundle both validators accepted, with what the page shows of it, read
// from the bundle itself except where noted.
export type CheckedBundle = {
  bytes: Uint8Array<ArrayBuffer>;
  digest: string;
  fileName: string;
  lineCount: number;
  lines: BundleLine[];
  omitted: BundleRange[];
  omittedLines: Record<OmittedReason, number>;
  redactions: number;
  receivedSha256: string;
  extent: string;
  missing: { id: string; kind: string; reason: string }[];
  checkout: string;
  matrix: string;
  labels: string[];
  // The producer's own account, not in the bundle: replacements by rule,
  // and its notes on what it could not establish.
  byRule: Record<string, number>;
  notes: string[];
};

export type Refusal = { code: string; pointer: string; detail: string };
export type Outcome =
  | { kind: "built"; bundle: CheckedBundle }
  | { kind: "refused"; refusal: Refusal }
  // The page's second check failed: the TypeScript validator refused the
  // bundle, computed another digest, or found a bundle of another read. No
  // bundle is shown as checked; detail says which, in a sentence.
  | { kind: "disagree"; detail: string }
  // The producer could not be loaded.
  | { kind: "unavailable" }
  // The page stopped the producer before it answered.
  | { kind: "stopped" };

const REFUSALS = new Set(["invalid_request", "bytes_mismatch", "job_not_failed", "not_representable", "range_limit", "producer_defect"]);
const REASONS: OmittedReason[] = ["outside_selected_span", "line_too_long", "line_limit", "redacted"];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const counts = (v: unknown): Record<string, number> =>
  isRecord(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => Number.isSafeInteger(e[1]))) : {};

function refusal(text: string): Refusal {
  try {
    const r: unknown = JSON.parse(text);
    if (isRecord(r) && typeof r.code === "string" && REFUSALS.has(r.code)) {
      return { code: r.code, pointer: typeof r.pointer === "string" ? r.pointer : "", detail: typeof r.detail === "string" ? r.detail : "" };
    }
  } catch {
    // A fixed refusal below.
  }
  return { code: "producer_defect", pointer: "", detail: "" };
}

// buildBundle asks the producer for a bundle and checks its answer again. A
// bundle is returned only when the TypeScript validator accepts it with the
// digest the producer reported, and it records the read the page gave: the
// same repository, run, attempt, commit and job, the log's size, SHA-256
// and completeness, and lineCount lines, the page's own count of the log.
// The producer's thread, and its WebAssembly file, start only now; signal
// stops it. produce is for tests.
export async function buildBundle(read: HostedRead, log: Uint8Array, lineCount: number, signal?: AbortSignal, produce: Produce = produceInThread): Promise<Outcome> {
  let answer: ProducerAnswer;
  try {
    answer = await produce(new TextEncoder().encode(JSON.stringify(read)), log, signal);
  } catch (e) {
    return e instanceof ProducerStopped ? { kind: "stopped" } : { kind: "unavailable" };
  }
  if (typeof answer.refusal === "string") return { kind: "refused", refusal: refusal(answer.refusal) };
  if (!(answer.bundle instanceof Uint8Array) || typeof answer.summary !== "string") return { kind: "refused", refusal: { code: "producer_defect", pointer: "", detail: "" } };
  const bytes = new Uint8Array(answer.bundle);
  let summary: Record<string, unknown>;
  try {
    const s: unknown = JSON.parse(answer.summary);
    if (!isRecord(s)) throw new Error("summary");
    summary = s;
  } catch {
    return { kind: "disagree", detail: "The producer's summary could not be read." };
  }
  const v = await validateBundleV2(bytes);
  if (!v.ok) return { kind: "disagree", detail: `The contract's TypeScript validator refused the bundle (${v.code} at ${v.pointer || "the top level"}).` };
  if (v.evidenceSha256 !== summary.evidence_sha256) return { kind: "disagree", detail: "The two validators computed different evidence digests." };
  // The bytes passed the strict profile (one JSON value, no repeated
  // member), so the platform's parser reads them the same way.
  const doc = JSON.parse(new TextDecoder().decode(bytes)) as BundleDoc;
  const log0 = doc.sources.find((s) => s.kind === "job_log") ?? doc.sources[0];
  const other = otherRead(doc, log0, read, lineCount);
  if (other) return { kind: "disagree", detail: `The bundle is not of this read: its ${other} differs from the page's.` };
  const omittedLines = Object.fromEntries(REASONS.map((r) => [r, 0])) as Record<OmittedReason, number>;
  for (const o of log0.omitted ?? []) omittedLines[o.reason as OmittedReason] += o.end - o.start + 1;
  const jobLog = isRecord(summary.job_log) ? summary.job_log : {};
  return {
    kind: "built",
    bundle: {
      bytes,
      digest: v.evidenceSha256,
      fileName: `aftergreen-bundle-v2-${doc.case_id}.json`,
      lineCount: log0.line_count ?? 0,
      lines: log0.lines ?? [],
      omitted: log0.omitted ?? [],
      omittedLines,
      redactions: log0.redactions ?? 0,
      receivedSha256: log0.received_sha256 ?? "",
      extent: log0.extent ?? "",
      missing: doc.sources.filter((s) => s.status === "missing").map((s) => ({ id: s.id, kind: s.kind, reason: s.missing_reason ?? "" })),
      checkout: `${doc.runs[0].checkout.status}${doc.runs[0].checkout.reason ? ` (${doc.runs[0].checkout.reason})` : ""}`,
      matrix: `${doc.runs[0].matrix.status}${doc.runs[0].matrix.reason ? ` (${doc.runs[0].matrix.reason})` : ""}`,
      labels: doc.runs[0].runner.labels,
      byRule: counts(jobLog.redactions),
      notes: Array.isArray(summary.unresolved) ? summary.unresolved.filter((n): n is string => typeof n === "string") : [],
    },
  };
}

// The members of a validated bundle that the page reads.
type BundleDoc = {
  case_id: string;
  evidence_class: string;
  collection: { tool: string; api_version: string; metadata_authentication: string };
  runs: {
    repository: { id: number };
    run_id: number;
    run_attempt: number;
    head_sha: string;
    job: { id: number };
    checkout: { status: string; reason?: string };
    matrix: { status: string; reason?: string };
    runner: { labels: string[] };
  }[];
  sources: {
    id: string;
    kind: string;
    status: string;
    missing_reason?: string;
    extent?: string;
    authentication?: string;
    transfer?: string;
    received_bytes?: number;
    received_sha256?: string;
    line_count?: number;
    redactions?: number;
    lines?: BundleLine[];
    omitted?: BundleRange[];
  }[];
};

// What, if anything, a valid bundle records otherwise than the read the
// page gave the producer and the page's own count of the log's lines: a
// wrong or defective module could return a valid bundle of another read.
function otherRead(doc: BundleDoc, log0: BundleDoc["sources"][number], read: HostedRead, lineCount: number): string | null {
  const run = doc.runs[0];
  const pairs: [string, unknown, unknown][] = [
    // What this site's producer always writes (collector/cmd/
    // aftergreen-hosted-bundle/run.go), and the card says: a live collection
    // with the user's GitHub App authorization, its log relayed.
    ["evidence class", doc.evidence_class, "collected_public"],
    ["collecting tool", doc.collection.tool, "aftergreen-hosted"],
    ["GitHub API version", doc.collection.api_version, read.api_version],
    ["metadata's authentication", doc.collection.metadata_authentication, "github_app_user"],
    ["log's authentication", log0.authentication, "github_app_user"],
    ["log's transfer", log0.transfer, "relayed"],
    ["repository's ID", run.repository.id, read.repository.id],
    ["run's ID", run.run_id, read.run.id],
    ["run attempt", run.run_attempt, read.run.attempt],
    ["commit", run.head_sha, read.run.head_sha],
    ["job's ID", run.job.id, read.job.id],
    ["log's size", log0.received_bytes, read.log.received_bytes],
    ["log's SHA-256", log0.received_sha256, read.log.received_sha256],
    ["log's completeness", log0.extent, read.log.extent],
    ["count of the log's lines", log0.line_count, lineCount],
  ];
  return pairs.find(([, got, want]) => got !== want)?.[0] ?? null;
}

// A bundle line's text for display: its leading GitHub timestamp, if it has
// one, as a part of its own (shown dimmed); the producer's redaction
// markers ([REDACTED:rule]) as parts of their own; and each invisible or
// direction-changing character as its code point, as the log's lines show
// them. A job can print a marker's form itself, and the page cannot tell
// which markers on such a line are the producer's: when the log's own line
// holds "[REDACTED:" (printed), the line's markers are left as text.
export type TextPart = { stamp: string } | { marker: string } | { text: string } | { codePoint: string };
const MARKER = /\[REDACTED:[a-z0-9]+(?:-[a-z0-9]+)*\]/g;
const STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z /;
export function bundleTextParts(text: string, printed = false): TextPart[] {
  const out: TextPart[] = [];
  const stamp = STAMP.exec(text);
  let at = 0;
  if (stamp) {
    out.push({ stamp: stamp[0] });
    at = stamp[0].length;
  }
  if (!printed) {
    const base = at;
    for (const m of text.slice(base).matchAll(MARKER)) {
      const start = base + m.index;
      out.push(...displayParts(text.slice(at, start)));
      out.push({ marker: m[0] });
      at = start + m[0].length;
    }
  }
  out.push(...displayParts(text.slice(at)));
  return out;
}
