// Account API contract v0 (contracts/account-api-v0.md): the JSON shapes,
// limits and input rules that the hosted backend (worker/) and the hosted web
// build's account screens (web/src/lib/account.ts and
// web/src/components/account/) share. No dependencies; it runs on Node's type
// stripping, in the Workers runtime and in the browser.

export const LIMITS = {
  // Characters are Unicode code points, as SQLite's length() counts them.
  titleMax: 120,
  displayNameMax: 80,
  // The pasted address, before it is parsed.
  runUrlMax: 300,
  // Request bodies, in bytes.
  bodyMax: 4096,
  investigationsPerUser: 50,
  // A job log is received up to this many bytes (docs/project-design.md
  // section 6: two MiB of log text per collection); past it, the bytes before
  // it are kept and the extent is "prefix".
  logBytesMax: 2 * 1024 * 1024,
  // The jobs of one attempt that a run read lists: three of GitHub's pages
  // of 100. A larger attempt is listed in part, and says so.
  jobsListedMax: 300,
  // A failed job's failed steps kept in a run read.
  failedStepsMax: 5,
} as const;

// The GitHub REST API version that the server's requests to GitHub name
// (worker/src/github.ts sends it as X-GitHub-Api-Version). A bundle built
// from a read records it as the version requested.
export const GITHUB_API_VERSION = "2026-03-10";

export const ERROR_CODES = [
  "bad-request",
  "content-type",
  "csrf",
  "duplicate-field",
  "invalid-display-name",
  "invalid-json",
  "invalid-job",
  "invalid-run-url",
  "invalid-title",
  "limit-reached",
  "misconfigured",
  "not-found",
  "signed-out",
  "too-large",
  "unknown-field",
  "wrong-origin",
  "server-error",
  // Reading from GitHub (section "Reading from GitHub" of the contract).
  "no-pending-read",
  "run-not-read",
  "job-not-failed",
  "github-failed",
  "github-other-account",
  "github-not-found",
  "github-refused",
  "github-rate-limited",
  "github-unavailable",
  "github-unexpected",
  "private-repository",
  "log-gone",
  "log-not-found",
  "log-redirect-rejected",
  "log-download-failed",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
// retryAt: only with github-rate-limited, when GitHub said when to try again.
export type ErrorBody = { error: { code: ErrorCode; message: string; retryAt?: string } };

// Why sign-in came back to the account page without a session. The Worker
// puts one of these in the address's fragment (#account/error/CODE); the page
// shows a fixed message for each.
export const SIGN_IN_ERRORS = ["not-configured", "denied", "expired", "failed"] as const;
export type SignInError = (typeof SIGN_IN_ERRORS)[number];

export type User = {
  githubId: number;
  login: string;
  displayName: string;
  createdAt: string;
};

export type Me =
  | { signedIn: false; signIn: "available" | "not-configured" }
  | {
      signedIn: true;
      user: User;
      csrfToken: string;
      sessionExpiresAt: string;
      investigations: { count: number; limit: number };
    };

// A run as its address names it. attempt is null when the address names
// none, which on GitHub means the run's latest attempt at the time it is
// read; jobId is null when the address names no job. On GitHub a job belongs
// to one attempt of its run, so a job ID pins the attempt even when the
// address names none.
export type Run = { owner: string; repo: string; runId: number; attempt: number | null; jobId: number | null };

// selectedJobId: the failed job chosen for this investigation, or null. It
// is set by a run read (the job the address names, or the attempt's only
// failed job) or by the user (PATCH), and is always a failed job of the
// attempt last read.
export type Investigation = {
  id: string;
  title: string;
  run: Run & { url: string };
  createdAt: string;
  selectedJobId: number | null;
};

export type InvestigationList = { investigations: Investigation[]; limit: number };

// What one run read found, as the Worker checked and kept it: never
// GitHub's answer itself. Times are GitHub's, as ISO 8601 in UTC, or null
// when GitHub gave none (or one that is not a timestamp). Names are GitHub's
// made safe to show, as the collector's safeText makes them: a character that
// is invisible or changes the text's direction is shown as [U+XXXX], and a
// name is cut at 200 bytes of UTF-8, marked "[cut]"; null when there is none.
// status, conclusion and event are GitHub's words (a lowercase letter, then
// lowercase letters and "_"), "unrecognized" for anything else; conclusion is
// null until a run or job completes. A failed job is one whose conclusion is
// "failure", as the collector counts them.
export type JobSummary = {
  id: number;
  name: string | null;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
  // The steps GitHub reported as failed, at most LIMITS.failedStepsMax.
  failedSteps: { number: number; name: string | null }[];
  // The job's page on github.com, built from its parts.
  url: string;
};

export type RunSnapshot = {
  // When this Worker read it.
  readAt: string;
  // The attempt read: the address's, or the attempt of the job it names, or
  // else the run's latest attempt when it was first read. Later reads keep it.
  attempt: number;
  // The run's latest attempt at that time.
  latestAttempt: number;
  // GitHub's numeric IDs of the repository and the workflow, and the
  // repository's name as GitHub writes it (owner/name, its own letter case),
  // which a bundle records. Null when GitHub gave none in the expected form,
  // which no bundle can then hold. Absent from a snapshot stored before they
  // were kept: reading the run again fills them in.
  repositoryId?: number | null;
  repositoryFullName?: string | null;
  workflowId?: number | null;
  title: string | null;
  workflowName: string | null;
  workflowPath: string | null;
  event: string | null;
  branch: string | null;
  headSha: string;
  status: string;
  conclusion: string | null;
  // When this attempt started (GitHub's run_started_at).
  startedAt: string | null;
  // The repository was public when read; a private one is refused.
  visibility: "public";
  // The attempt's jobs as listed, at most LIMITS.jobsListedMax, and how
  // many GitHub said there are.
  jobs: JobSummary[];
  jobsTotal: number;
};

// What the Worker kept about a job log it received and passed on: no text.
export type LogExtent = "complete" | "prefix" | "partial";
export type LogReceipt = {
  jobId: number;
  receivedAt: string;
  bytes: number;
  sha256: string;
  extent: LogExtent;
  // The length the log host declared, or null if it declared none.
  declaredBytes: number | null;
};

export type InvestigationDetail = Investigation & { github: RunSnapshot | null; logs: LogReceipt[] };

// The answer to a run read (POST .../run): the investigation as it now is,
// and whether GitHub confirmed, before this answer was sent, that it revoked
// the token used for the read (it answered 204 to the server's request).
export type RunRead = { investigation: InvestigationDetail; tokenRevoked: boolean };

// The headers of a job-log response (POST .../jobs/JOB/log), whose body is
// the received bytes, application/octet-stream. tokenRevoked is "yes" when
// GitHub confirmed, before the answer was sent, that it revoked the token
// used for the read, and "no" otherwise.
export const LOG_HEADERS = {
  bytes: "X-Aftergreen-Log-Bytes",
  sha256: "X-Aftergreen-Log-SHA256",
  extent: "X-Aftergreen-Log-Extent",
  declaredBytes: "X-Aftergreen-Log-Declared-Bytes",
  host: "X-Aftergreen-Log-Host",
  receivedAt: "X-Aftergreen-Log-Received-At",
  job: "X-Aftergreen-Log-Job",
  tokenRevoked: "X-Aftergreen-Log-Token-Revoked",
} as const;

// Why a read from GitHub went back to the investigation page before it
// began or as GitHub answered (#investigations/ID/github/CODE). The page
// shows a fixed message for each.
export const READ_ERRORS = ["not-configured", "refused", "denied", "expired", "failed", "run-not-read", "job-not-failed"] as const;
export type ReadError = (typeof READ_ERRORS)[number];

// A job ID as a request body gives it, and as a path names it.
export const JOB_ID = /^[1-9][0-9]{0,15}$/;

// An investigation's ID: 16 random bytes, base64url without padding.
export const INVESTIGATION_ID = /^[A-Za-z0-9_-]{22}$/;

// A GitHub account name: letters, digits and hyphens, at most 39, not
// starting with a hyphen (new names also may not end with one or hold two in
// a row; older accounts can). A repository name: letters, digits, ".", "-"
// and "_", at most 100, not "." or "..".
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const ID = /^[1-9][0-9]{0,15}$/;

// Code points that are not allowed in a title or a display name: C0 and C1
// controls, line and paragraph separators, and the bidirectional marks and
// controls that can make text read in a different order than it is stored
// (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to U+2069).
const FORBIDDEN_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
// A surrogate code unit without its pair: the string is not well-formed
// UTF-16 and has no UTF-8 form to store.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export function codePoints(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

export type TextResult = { ok: true; value: string } | { ok: false };

// A title or display name: a string that, trimmed, holds 1 to max code
// points, is well-formed UTF-16 and holds none of FORBIDDEN_TEXT.
export function checkText(input: unknown, max: number): TextResult {
  if (typeof input !== "string") return { ok: false };
  const value = input.trim();
  if (value.length === 0 || codePoints(value) > max) return { ok: false };
  if (LONE_SURROGATE.test(value) || FORBIDDEN_TEXT.test(value)) return { ok: false };
  return { ok: true, value };
}

export type RunResult = { ok: true; run: Run } | { ok: false };

// A GitHub Actions run's address on github.com: /OWNER/REPO/actions/runs/ID,
// optionally followed by /attempts/N and then by /job/JOB_ID. The attempt and
// the job are kept; a query or fragment is dropped. Nothing is fetched: this
// reads the string only, and does not know whether the run, the attempt or
// the job exists, or whether the job belongs to that attempt.
export function parseRunUrl(input: unknown): RunResult {
  if (typeof input !== "string") return { ok: false };
  const text = input.trim();
  if (text.length === 0 || text.length > LIMITS.runUrlMax) return { ok: false };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false };
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port !== "" || url.username !== "" || url.password !== "") return { ok: false };
  const parts = url.pathname.replace(/\/$/, "").split("/");
  // ["", owner, repo, "actions", "runs", id, ...rest]
  if (parts.length < 6 || parts[0] !== "" || parts[3] !== "actions" || parts[4] !== "runs") return { ok: false };
  const [, owner, repo, , , id, ...rest] = parts;
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === "." || repo === ".." || !ID.test(id)) return { ok: false };
  let attempt: number | null = null;
  if (rest[0] === "attempts") {
    if (!/^[1-9][0-9]{0,2}$/.test(rest[1] ?? "")) return { ok: false };
    attempt = Number(rest[1]);
    rest.splice(0, 2);
  }
  let jobId: number | null = null;
  if (rest.length > 0) {
    if (!(rest.length === 2 && rest[0] === "job" && ID.test(rest[1]))) return { ok: false };
    jobId = Number(rest[1]);
    if (!Number.isSafeInteger(jobId)) return { ok: false };
  }
  const runId = Number(id);
  if (!Number.isSafeInteger(runId)) return { ok: false };
  return { ok: true, run: { owner, repo, runId, attempt, jobId } };
}

// The address to link to: the job's page when a job is known (GitHub's form
// for a job, /runs/ID/job/JOB_ID), otherwise the attempt's, otherwise the
// run's.
export function runUrl(run: Run): string {
  const base = `https://github.com/${run.owner}/${run.repo}/actions/runs/${run.runId}`;
  if (run.jobId !== null) return `${base}/job/${run.jobId}`;
  return run.attempt === null ? base : `${base}/attempts/${run.attempt}`;
}
