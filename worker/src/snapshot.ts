// What a run read keeps, built from GitHub's answers field by field
// (RunSnapshot and JobSummary in contracts/ts/account-api-v0.ts). GitHub's
// JSON is data: each kept field is checked against a strict form or made
// safe to show, and nothing else of it is kept or repeated. The rules follow
// the collector's (safeText, enumText and the failed-job rules in
// collector/github), so a run reads the same way in both.
import { LIMITS, type JobSummary, type RunSnapshot } from "../../contracts/ts/account-api-v0.ts";

// A name is cut at this many bytes of UTF-8, then marked "[cut]", as the
// collector's safeText cuts names.
export const NAME_BYTES_MAX = 200;
// The snapshot as stored, in bytes of UTF-8 (migrations/0002 checks the same
// bound). With the limits above, a snapshot of LIMITS.jobsListedMax jobs
// stays under it.
export const SNAPSHOT_BYTES_MAX = 1_000_000;

// GitHub's words for a status, a conclusion or an event.
const ENUM = /^[a-z][a-z_]{0,31}$/;
const SHA = /^[0-9a-f]{40}$/;
// A repository's name as GitHub writes it: owner/name, as bundle v1 and v2
// require it (contracts/bundle-v1.md, Run).
const FULL_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
// Characters that would be invisible or change how the text around them is
// shown: controls, format characters (the bidirectional controls among
// them), line and paragraph separators and default-ignorable code points.
// Each is shown as [U+XXXX] instead.
const INVISIBLE = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{DI}]$/u;
const REPLACEMENT = String.fromCharCode(0xfffd);

export class SnapshotError extends Error {
  constructor(what: string) {
    // A fixed description of the field, never its value.
    super(`GitHub's answer did not have the expected form: ${what}`);
    this.name = "SnapshotError";
  }
}

function utf8Bytes(cp: number): number {
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

// GitHub's text made safe to show: a lone surrogate becomes U+FFFD, an
// invisible character is shown as [U+XXXX], and the text is cut at max
// bytes of UTF-8, marked "[cut]". Null for anything but a string, or for one
// that is empty once trimmed.
export function safeText(value: unknown, max = NAME_BYTES_MAX): string | null {
  if (typeof value !== "string") return null;
  let out = "";
  let size = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    let piece: string;
    if (cp >= 0xd800 && cp <= 0xdfff) piece = REPLACEMENT;
    else if (INVISIBLE.test(ch)) piece = `[U+${cp.toString(16).toUpperCase().padStart(4, "0")}]`;
    else piece = ch;
    let pieceSize = 0;
    for (const p of piece) pieceSize += utf8Bytes(p.codePointAt(0) ?? 0);
    if (size + pieceSize > max) {
      out += "[cut]";
      break;
    }
    out += piece;
    size += pieceSize;
  }
  const trimmed = out.trim();
  return trimmed === "" ? null : trimmed;
}

// A word such as "completed" or "failure"; "unrecognized" for any other
// string, as the collector's enumText. Null stays null.
export function enumWord(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" && ENUM.test(value) ? value : "unrecognized";
}

// An ISO 8601 time as GitHub writes them, in UTC; null for anything else.
export function isoTime(value: unknown): string | null {
  if (typeof value !== "string" || !TIME.test(value)) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function positiveId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new SnapshotError(what);
  return value as Record<string, unknown>;
}

export type Target = { owner: string; repo: string; runId: number };

// A run, or one attempt of it (GitHub answers both with the same object):
// its ID and the repository must be the ones asked for. A repository that is
// not public is reported, not read.
export type RunFacts = {
  attempt: number;
  repositoryId: number | null;
  repositoryFullName: string | null;
  workflowId: number | null;
  title: string | null;
  workflowName: string | null;
  workflowPath: string | null;
  event: string | null;
  branch: string | null;
  headSha: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  public: boolean;
};

export function runFacts(json: unknown, target: Target): RunFacts {
  const run = record(json, "the run");
  if (positiveId(run.id) !== target.runId) throw new SnapshotError("the run's ID");
  const attempt = run.run_attempt;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1 || attempt > 999) throw new SnapshotError("the run's attempt");
  const repository = record(run.repository, "the run's repository");
  const fullName = repository.full_name;
  if (typeof fullName !== "string" || fullName.toLowerCase() !== `${target.owner}/${target.repo}`.toLowerCase()) throw new SnapshotError("the run's repository name");
  if (typeof repository.private !== "boolean") throw new SnapshotError("the repository's visibility");
  const visibility = repository.visibility;
  if (visibility !== undefined && typeof visibility !== "string") throw new SnapshotError("the repository's visibility");
  const isPublic = repository.private === false && (visibility === undefined || visibility === "public");
  const headSha = run.head_sha;
  if (typeof headSha !== "string" || !SHA.test(headSha)) throw new SnapshotError("the run's commit");
  if (typeof run.status !== "string") throw new SnapshotError("the run's status");
  const status = enumWord(run.status) ?? "unrecognized";
  return {
    attempt,
    repositoryId: positiveId(repository.id),
    repositoryFullName: FULL_NAME.test(fullName) ? fullName : null,
    workflowId: positiveId(run.workflow_id),
    title: safeText(run.display_title),
    workflowName: safeText(run.name),
    workflowPath: safeText(run.path),
    event: enumWord(run.event),
    branch: safeText(run.head_branch),
    headSha,
    status,
    conclusion: enumWord(run.conclusion),
    startedAt: isoTime(run.run_started_at),
    public: isPublic,
  };
}

// The attempt of a job, read from the job itself (GET .../actions/jobs/ID):
// it must belong to the run asked for.
export function jobAttempt(json: unknown, target: Target, jobId: number): number {
  const job = record(json, "the job");
  if (positiveId(job.id) !== jobId) throw new SnapshotError("the job's ID");
  if (positiveId(job.run_id) !== target.runId) throw new SnapshotError("the job's run");
  const attempt = job.run_attempt;
  if (typeof attempt !== "number" || !Number.isInteger(attempt) || attempt < 1 || attempt > 999) throw new SnapshotError("the job's attempt");
  return attempt;
}

export type JobsPage = { total: number; jobs: JobSummary[] };

// One page of an attempt's jobs. Every job must belong to this run and, when
// it says, to this attempt; a failed job keeps its failed steps. A job's
// page address is built from its parts, not taken from GitHub's answer.
export function jobsPage(json: unknown, target: Target, attempt: number): JobsPage {
  const page = record(json, "the job list");
  const total = page.total_count;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) throw new SnapshotError("the job count");
  if (!Array.isArray(page.jobs) || page.jobs.length > 100) throw new SnapshotError("the job list");
  const jobs: JobSummary[] = [];
  for (const item of page.jobs) {
    const job = record(item, "a job");
    const id = positiveId(job.id);
    if (id === null) throw new SnapshotError("a job's ID");
    if (positiveId(job.run_id) !== target.runId) throw new SnapshotError("a job's run");
    if (job.run_attempt !== undefined && job.run_attempt !== null && job.run_attempt !== attempt) throw new SnapshotError("a job's attempt");
    if (typeof job.status !== "string") throw new SnapshotError("a job's status");
    const status = enumWord(job.status) ?? "unrecognized";
    const conclusion = enumWord(job.conclusion);
    const failedSteps: JobSummary["failedSteps"] = [];
    if (conclusion === "failure" && Array.isArray(job.steps)) {
      for (const s of job.steps) {
        if (failedSteps.length === LIMITS.failedStepsMax) break;
        if (typeof s !== "object" || s === null) continue;
        const step = s as Record<string, unknown>;
        const number = step.number;
        if (step.conclusion !== "failure" || typeof number !== "number" || !Number.isInteger(number) || number < 0 || number > 99999) continue;
        failedSteps.push({ number, name: safeText(step.name) });
      }
    }
    jobs.push({
      id,
      name: safeText(job.name),
      status,
      conclusion,
      startedAt: isoTime(job.started_at),
      completedAt: isoTime(job.completed_at),
      failedSteps,
      url: `https://github.com/${target.owner}/${target.repo}/actions/runs/${target.runId}/job/${id}`,
    });
  }
  return { total, jobs };
}

export function snapshot(readAt: number, facts: RunFacts, latestAttempt: number, jobs: JobSummary[], jobsTotal: number): RunSnapshot {
  return {
    readAt: new Date(readAt).toISOString(),
    attempt: facts.attempt,
    latestAttempt,
    repositoryId: facts.repositoryId,
    repositoryFullName: facts.repositoryFullName,
    workflowId: facts.workflowId,
    title: facts.title,
    workflowName: facts.workflowName,
    workflowPath: facts.workflowPath,
    event: facts.event,
    branch: facts.branch,
    headSha: facts.headSha,
    status: facts.status,
    conclusion: facts.conclusion,
    startedAt: facts.startedAt,
    visibility: "public",
    jobs,
    jobsTotal,
  };
}

// A job that failed and has finished: the only kind whose log is read.
export function isFailedJob(job: JobSummary): boolean {
  return job.conclusion === "failure" && job.status === "completed";
}

// A stored snapshot, read back. It was written by this Worker; one that does
// not parse, or is not an object with a job list, is treated as absent. One
// stored before the repository and workflow IDs were kept lacks them, and is
// passed on without them: a null is what GitHub did not give.
export function storedSnapshot(text: string | null): RunSnapshot | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null && Array.isArray((value as RunSnapshot).jobs)) return value as RunSnapshot;
  } catch {
    // Treated as absent.
  }
  return null;
}
