// Reading one public run, its attempt's jobs and one failed job's log from
// GitHub's REST API, with the signed-in user's access token, as GitHub
// documents the endpoints (docs.github.com, "REST API endpoints for workflow
// runs" and "for workflow jobs", checked 2026-12-07):
//
//   GET /repos/OWNER/REPO/actions/runs/RUN                    the run (latest attempt)
//   GET /repos/OWNER/REPO/actions/jobs/JOB                    a job, for its attempt
//   GET /repos/OWNER/REPO/actions/runs/RUN/attempts/N         one attempt
//   GET /repos/OWNER/REPO/actions/runs/RUN/attempts/N/jobs    its jobs, 100 a page
//   GET /repos/OWNER/REPO/actions/jobs/JOB/logs               302 to the log file
//
// No redirect is followed from the API. The log's redirect is checked
// (log-policy.ts) and followed once, without the token. A failure names a
// fixed code (ReadFailure); GitHub's message, headers and body are never
// repeated. The token is the caller's to revoke.
import { API_VERSION } from "./github.ts";
import { checkLogRedirect, readBounded, type ReceivedBody } from "./log-policy.ts";
import { SnapshotError, jobAttempt, jobsPage, runFacts, snapshot, type RunFacts, type Target } from "./snapshot.ts";
import { LIMITS, type JobSummary, type RunSnapshot } from "../../contracts/ts/account-api-v0.ts";

const API = "https://api.github.com";
const USER_AGENT = "aftergreen-worker";
const TIMEOUT_MS = 10_000;
// The download may take longer than an API request: up to two MiB.
const DOWNLOAD_TIMEOUT_MS = 15_000;
// The largest JSON answer read: one page of 100 jobs with their steps is
// usually a few hundred KiB.
const JSON_MAX = 4 * 1024 * 1024;
// The most of an error body read, only to see whether it names a rate limit.
const ERROR_BODY_MAX = 16 * 1024;
const PER_PAGE = 100;
// The most job pages asked for: enough for LIMITS.jobsListedMax jobs, as
// the collector bounds its list (MaxJobPages, collector/github/limits.go).
export const JOB_PAGES_MAX = Math.ceil(LIMITS.jobsListedMax / PER_PAGE);

export type ReadCode =
  | "github-not-found"
  | "github-refused"
  | "github-rate-limited"
  | "github-unavailable"
  | "github-unexpected"
  | "private-repository"
  | "log-gone"
  | "log-not-found"
  | "log-redirect-rejected"
  | "log-download-failed";

export class ReadFailure extends Error {
  readonly code: ReadCode;
  // When GitHub said the limit resets or to try again, if it did.
  readonly retryAt: string | null;
  constructor(code: ReadCode, retryAt: string | null = null) {
    super(`GitHub read failed: ${code}`);
    this.name = "ReadFailure";
    this.code = code;
    this.retryAt = retryAt;
  }
}

type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export type RunRequest = Target & {
  // The attempt the address names, the job it names, and the attempt an
  // earlier read kept (which wins).
  attempt: number | null;
  jobId: number | null;
  pinned: number | null;
};

export type LogLink = { url: URL; host: string };

// A read given a signal sends no request once it is aborted (the token's
// deadline, provider.ts): it fails with the signal's reason instead.
export interface GitHubReads {
  // The run and one attempt's jobs (at most LIMITS.jobsListedMax).
  readRun(token: string, run: RunRequest, now: number, signal?: AbortSignal): Promise<RunSnapshot>;
  // Checks that the attempt still exists, as that attempt, in a public
  // repository, asks for the job's log and checks the redirect. Uses the
  // token; nothing after it does.
  logLink(token: string, run: Target & { attempt: number; jobId: number }, now: number, signal?: AbortSignal): Promise<LogLink>;
  // Downloads the log from a checked address, without the token, up to
  // limit bytes.
  download(link: LogLink, limit: number): Promise<Extract<ReceivedBody, { ok: true }>>;
}

export function gitHubReads(fetcher: Fetcher = (u, i) => fetch(u, i)): GitHubReads {
  async function api(path: string, token: string, signal: AbortSignal | undefined): Promise<Response> {
    signal?.throwIfAborted();
    try {
      return await fetcher(`${API}${path}`, {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": USER_AGENT,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new ReadFailure("github-unavailable");
    }
  }

  // A JSON object from a 200 answer, or the failure its status means.
  async function getJson(path: string, token: string, now: number, signal: AbortSignal | undefined): Promise<unknown> {
    const response = await api(path, token, signal);
    if (response.status !== 200) throw await failureOf(response, "github-not-found", now);
    return readJson(response);
  }

  function base(t: Target): string {
    if (t.repo === "." || t.repo === "..") throw new ReadFailure("github-unexpected");
    return `/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}/actions`;
  }

  // The run, or one attempt of it, in a public repository.
  async function readFacts(path: string, token: string, target: Target, now: number, signal: AbortSignal | undefined): Promise<RunFacts> {
    const json = await getJson(path, token, now, signal);
    let facts: RunFacts;
    try {
      facts = runFacts(json, target);
    } catch (e) {
      if (e instanceof SnapshotError) throw new ReadFailure("github-unexpected");
      throw e;
    }
    if (!facts.public) throw new ReadFailure("private-repository");
    return facts;
  }

  return {
    async readRun(token, run, now, signal) {
      const at = base(run);
      const latest = await readFacts(`${at}/runs/${run.runId}`, token, run, now, signal);
      let attempt = run.pinned ?? run.attempt;
      if (attempt === null && run.jobId !== null) {
        const job = await getJson(`${at}/jobs/${run.jobId}`, token, now, signal);
        try {
          attempt = jobAttempt(job, run, run.jobId);
        } catch (e) {
          if (e instanceof SnapshotError) throw new ReadFailure("github-unexpected");
          throw e;
        }
      }
      attempt ??= latest.attempt;
      if (attempt > latest.attempt) throw new ReadFailure("github-not-found");
      const facts = attempt === latest.attempt ? latest : await readFacts(`${at}/runs/${run.runId}/attempts/${attempt}`, token, run, now, signal);
      if (facts.attempt !== attempt) throw new ReadFailure("github-unexpected");

      const jobs: JobSummary[] = [];
      const seen = new Set<number>();
      let total = 0;
      for (let page = 1; page <= JOB_PAGES_MAX && jobs.length < LIMITS.jobsListedMax; page++) {
        const json = await getJson(`${at}/runs/${run.runId}/attempts/${attempt}/jobs?per_page=${PER_PAGE}&page=${page}`, token, now, signal);
        let listed;
        try {
          listed = jobsPage(json, run, attempt);
        } catch (e) {
          if (e instanceof SnapshotError) throw new ReadFailure("github-unexpected");
          throw e;
        }
        // A count that changes between pages means the list changed while
        // it was read; the collector refuses that too.
        if (page === 1) total = listed.total;
        else if (listed.total !== total) throw new ReadFailure("github-unexpected");
        // A job that moved between pages while they were read is kept once.
        // A page that adds no job ends the list: asking again would not
        // either.
        let added = 0;
        for (const job of listed.jobs) {
          if (jobs.length === LIMITS.jobsListedMax || seen.has(job.id)) continue;
          seen.add(job.id);
          jobs.push(job);
          added++;
        }
        if (listed.jobs.length < PER_PAGE || jobs.length >= total || added === 0) break;
      }
      return snapshot(now, facts, latest.attempt, jobs, Math.max(total, jobs.length));
    },

    async logLink(token, run, now, signal) {
      const at = base(run);
      const facts = await readFacts(`${at}/runs/${run.runId}/attempts/${run.attempt}`, token, run, now, signal);
      if (facts.attempt !== run.attempt) throw new ReadFailure("github-unexpected");
      const response = await api(`${at}/jobs/${run.jobId}/logs`, token, signal);
      if (response.status !== 302) {
        if (response.status >= 200 && response.status < 400) {
          await cancel(response);
          throw new ReadFailure("github-unexpected");
        }
        throw await failureOf(response, "log-not-found", now);
      }
      const location = response.headers.get("Location");
      await cancel(response);
      const checked = checkLogRedirect(location, token);
      if (!checked.ok) throw new ReadFailure("log-redirect-rejected");
      return { url: checked.url, host: checked.host };
    },

    async download(link, limit) {
      let response: Response;
      try {
        // No Authorization, no cookie, nothing from the API request: the
        // signed address is the only credential. The body is asked for as
        // stored, so that its length can be checked against the declared
        // one.
        response = await fetcher(link.url.toString(), {
          method: "GET",
          redirect: "manual",
          headers: { "Accept-Encoding": "identity", "User-Agent": USER_AGENT },
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });
      } catch {
        throw new ReadFailure("log-download-failed");
      }
      if (response.status !== 200) {
        await cancel(response);
        throw new ReadFailure("log-download-failed");
      }
      const body = await readBounded(response, limit);
      if (!body.ok) throw new ReadFailure("log-download-failed");
      return body;
    },
  };
}

async function cancel(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to release.
  }
}

// What a refused answer means, as the collector classifies it
// (collector/github/client.go, errorStop): a 403 or 429 is a rate limit
// when it is 429, when GitHub's message names a rate limit, when it carries
// Retry-After, or when it says no requests remain and gives no message (a
// 403 that spent the last request of the allowance also says none remain).
// The message is read, bounded, only for this; it is never repeated.
export async function failureOf(response: Response, missing: ReadCode, now: number): Promise<ReadFailure> {
  const status = response.status;
  if (status === 403 || status === 429) {
    const message = await errorMessage(response);
    const remaining = response.headers.get("x-ratelimit-remaining");
    const retryAfter = response.headers.get("retry-after");
    const noneLeft = remaining !== null && remaining.trim() === "0";
    if (status === 429 || message.namesRateLimit || retryAfter !== null || (noneLeft && !message.present)) {
      return new ReadFailure("github-rate-limited", retryAtOf(noneLeft ? response.headers.get("x-ratelimit-reset") : null, retryAfter, now));
    }
    return new ReadFailure("github-refused");
  }
  await cancel(response);
  if (status === 401) return new ReadFailure("github-refused");
  if (status === 404) return new ReadFailure(missing);
  if (status === 410) return new ReadFailure(missing === "log-not-found" ? "log-gone" : "github-not-found");
  if (status >= 500 && status <= 599) return new ReadFailure("github-unavailable");
  return new ReadFailure("github-unexpected");
}

// The time to try again: the later of the limit's reset (Unix seconds) and
// now plus Retry-After seconds, of those that are numbers within a day;
// null if neither is.
export function retryAtOf(reset: string | null, retryAfter: string | null, now: number): string | null {
  const day = 24 * 60 * 60 * 1000;
  const times: number[] = [];
  if (reset !== null && /^[0-9]{1,12}$/.test(reset.trim())) {
    const t = Number(reset.trim()) * 1000;
    if (t >= now - 60_000 && t <= now + day) times.push(Math.max(t, now));
  }
  if (retryAfter !== null && /^[0-9]{1,6}$/.test(retryAfter.trim())) {
    const t = now + Number(retryAfter.trim()) * 1000;
    if (t <= now + day) times.push(t);
  }
  return times.length === 0 ? null : new Date(Math.max(...times)).toISOString();
}

async function errorMessage(response: Response): Promise<{ present: boolean; namesRateLimit: boolean }> {
  const none = { present: false, namesRateLimit: false };
  const encoding = (response.headers.get("Content-Encoding") ?? "identity").trim().toLowerCase();
  const body = await readUpTo(response, ERROR_BODY_MAX);
  if (body === null || encoding !== "identity") return none;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body));
    const message = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>).message : undefined;
    if (typeof message !== "string" || message === "") return none;
    return { present: true, namesRateLimit: message.toLowerCase().includes("rate limit") };
  } catch {
    return none;
  }
}

// The whole body if it is at most max bytes; null if it is longer or the
// read fails.
async function readUpTo(response: Response, max: number): Promise<Uint8Array | null> {
  const stream = response.body;
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch {
      return null;
    }
    if (next.done) break;
    size += next.value.byteLength;
    if (size > max) {
      try {
        await reader.cancel();
      } catch {
        // The rest is not read either way.
      }
      return null;
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

// A JSON object from a 200 answer of at most JSON_MAX bytes, in strict
// UTF-8; anything else is unexpected.
async function readJson(response: Response): Promise<unknown> {
  const bytes = await readUpTo(response, JSON_MAX);
  if (bytes === null) throw new ReadFailure("github-unexpected");
  try {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ReadFailure("github-unexpected");
    return parsed;
  } catch {
    throw new ReadFailure("github-unexpected");
  }
}
