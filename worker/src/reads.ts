// Reading a saved run, and one failed job's log, from GitHub
// (contracts/account-api-v0.md, "Reading from GitHub").
//
// No GitHub token is kept beyond the request that obtained it, and each is
// revoked as soon as that request no longer needs it: sign-in's once the
// user is read (app.ts), a read's once its last request to GitHub's API is
// answered. The revocation is GitHub's to confirm; the answer says whether
// it did. Each read therefore asks GitHub for a new authorization, which the
// user starts from the investigation page:
//
//  1. GET  .../authorize: the read cookie (session.ts) with a fresh state and
//     PKCE verifier, then to GitHub's authorize page, suggesting the
//     signed-in account.
//  2. GET  /api/auth/callback: GitHub's code goes into the read cookie, not
//     yet exchanged, and the browser goes to the investigation page.
//  3. POST .../run or .../jobs/JOB/log, sent by that page with the session's
//     CSRF token: the cookie is taken, the code exchanged, the user checked
//     to be the one signed in, the read made, and the token revoked, all as
//     one task the runtime is asked to finish (provider.ts, withToken).
//
// A run read keeps a checked snapshot (snapshot.ts); a log read keeps only a
// receipt. The log's bytes go to the browser in the response and are not
// stored here. Neither the token nor the log's signed address ever reaches
// the browser, the database or a log.
import type { Context, Hono, MiddlewareHandler } from "hono";
import { INVESTIGATION_ID, JOB_ID, LIMITS, LOG_HEADERS, type ReadError, type RunRead, type RunSnapshot } from "../../contracts/ts/account-api-v0.ts";
import { ReadFailure, type ReadCode } from "./actions.ts";
import type { Dependencies, Env } from "./app.ts";
import { apiError, keepAlive, readObject, type ErrorStatus } from "./http.ts";
import { ProviderError, TokenHeldTooLong, withToken, type GitHubProvider } from "./provider.ts";
import { loadDetail, loadDetailRow, type DetailRow } from "./rows.ts";
import {
  CODE,
  READ_TTL_S,
  clearReadCookie,
  codeChallenge,
  loadSession,
  peekReadCookie,
  randomToken,
  sameToken,
  setReadCookie,
  takeReadCookie,
  type PendingRead,
  type ReadPurpose,
  type Session,
} from "./session.ts";
import { SNAPSHOT_BYTES_MAX, isFailedJob, storedSnapshot } from "./snapshot.ts";

const STATUS: Record<ReadCode, ErrorStatus> = {
  "github-not-found": 404,
  "github-refused": 502,
  "github-rate-limited": 429,
  "github-unavailable": 503,
  "github-unexpected": 502,
  "private-repository": 403,
  "log-gone": 410,
  "log-not-found": 404,
  "log-redirect-rejected": 502,
  "log-download-failed": 502,
};

type Guards = { requireSession: MiddlewareHandler<Env>; requireCsrf: MiddlewareHandler<Env> };

class OtherAccount extends Error {}

// Step 3's use of GitHub: the code exchanged for a token, the token's user
// checked to be the one signed in, then use(), as one task that ends with
// the token's revocation (provider.ts, withToken). use() calls release()
// once it needs the token no more. A token of another account is revoked
// like any other, and refused. A read that holds its token too long is
// abandoned, as GitHub not answering in time.
async function readWithToken<T>(
  c: Context<Env>,
  provider: GitHubProvider,
  read: PendingRead,
  holdMs: number | undefined,
  use: (token: string, release: () => void, signal: AbortSignal) => Promise<T>,
): Promise<{ value: T; revoked: boolean } | Response> {
  const githubId = c.get("session").githubId;
  const redirectUri = c.get("config").callbackUrl;
  try {
    return await withToken(
      provider,
      () => provider.exchangeCode({ code: read.secret, codeVerifier: read.verifier, redirectUri }).catch(() => Promise.reject(new ProviderError("exchange"))),
      async (token, release, signal) => {
        const user = await provider.getUser(token).catch(() => Promise.reject(new ProviderError("user")));
        if (user.id !== githubId) throw new OtherAccount();
        signal.throwIfAborted();
        return use(token, release, signal);
      },
      (task) => keepAlive(c, task),
      holdMs,
    );
  } catch (e) {
    if (e instanceof TokenHeldTooLong) return readFailure(c, new ReadFailure("github-unavailable"));
    if (e instanceof ProviderError) return apiError(c, 502, "github-failed");
    if (e instanceof OtherAccount) return apiError(c, 403, "github-other-account");
    return readFailure(c, e);
  }
}

function readFailure(c: Context<Env>, e: unknown): Response {
  if (e instanceof ReadFailure) return apiError(c, STATUS[e.code], e.code, e.code === "github-rate-limited" ? e.retryAt : null);
  throw e;
}

// The read this cookie describes, if it is the one this request may finish:
// authorized, for this purpose, investigation and job, started by this
// session, and not older than READ_TTL_S.
function usable(read: PendingRead | null, purpose: ReadPurpose, id: string, jobId: number | null, session: Session, now: number): read is PendingRead {
  return (
    read !== null &&
    read.phase === "authorized" &&
    read.purpose === purpose &&
    read.investigationId === id &&
    read.jobId === jobId &&
    sameToken(read.sessionHash, session.tokenHash) &&
    read.startedAt <= now + 60_000 &&
    now - read.startedAt <= READ_TTL_S * 1000
  );
}

function failedJob(snapshot: RunSnapshot, jobId: number): boolean {
  const job = snapshot.jobs.find((j) => j.id === jobId);
  return job !== undefined && isFailedJob(job);
}

function jobParam(value: string): number | null {
  if (!JOB_ID.test(value)) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
}

function bytesHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Step 2, from the sign-in callback: the response if this callback finishes
// the authorizing step of the browser's read, or null if it is not that
// (then it is a sign-in). The state decides: it must equal the read's.
export function readCallback(c: Context<Env>, deps: Dependencies, query: URLSearchParams): Response | null {
  const read = peekReadCookie(c);
  const state = query.get("state");
  if (read === null || read.phase !== "authorizing" || state === null || !sameToken(state, read.secret)) return null;
  const origin = c.get("config").appOrigin;
  const back = (code: ReadError) => {
    clearReadCookie(c);
    return c.redirect(`${origin}/#investigations/${read.investigationId}/github/${code}`, 302);
  };
  if (query.has("error")) return back(query.get("error") === "access_denied" ? "denied" : "failed");
  const code = query.get("code");
  if (code === null || !CODE.test(code)) return back("failed");
  const now = deps.now();
  if (now - read.startedAt > READ_TTL_S * 1000) return back("expired");
  setReadCookie(c, { ...read, phase: "authorized", secret: code });
  const next = read.purpose === "run" ? "run/receive" : `jobs/${read.jobId}/log/receive`;
  return c.redirect(`${origin}/#investigations/${read.investigationId}/${next}`, 302);
}

export function registerReads(app: Hono<Env>, deps: Dependencies, { requireSession, requireCsrf }: Guards): void {
  // Step 1. A navigation from this site's own investigation page, or one the
  // user opened themselves; one that another site started goes back to the
  // page with nothing set. The checks that can fail before GitHub is asked
  // are made here, and again in step 3.
  async function authorize(c: Context<Env>, purpose: ReadPurpose, jobId: number | null): Promise<Response> {
    const id = c.req.param("id") ?? "";
    const origin = c.get("config").appOrigin;
    if (!INVESTIGATION_ID.test(id)) return c.redirect(`${origin}/#investigations`, 302);
    const back = (code: ReadError) => c.redirect(`${origin}/#investigations/${id}/github/${code}`, 302);
    const site = c.req.header("Sec-Fetch-Site");
    if (site === "cross-site" || site === "same-site") return back("refused");
    const session = await loadSession(c, c.env.DB, deps.now());
    if (!session) return c.redirect(`${origin}/#account`, 302);
    const row = await loadDetailRow(c.env.DB, id, session.userId);
    if (!row) return c.redirect(`${origin}/#investigations`, 302);
    if (purpose === "log") {
      const snapshot = storedSnapshot(row.snapshot);
      if (!snapshot) return back("run-not-read");
      if (jobId === null || !failedJob(snapshot, jobId)) return back("job-not-failed");
    }
    const provider = deps.provider(c.env);
    if (!provider) return back("not-configured");
    const state = randomToken();
    const verifier = randomToken();
    setReadCookie(c, { phase: "authorizing", purpose, investigationId: id, jobId, secret: state, verifier, sessionHash: session.tokenHash, startedAt: deps.now() });
    return c.redirect(
      provider.authorizeUrl({ state, codeChallenge: await codeChallenge(verifier), redirectUri: c.get("config").callbackUrl, login: session.login }),
      302,
    );
  }

  app.get("/api/investigations/:id/run/authorize", (c) => authorize(c, "run", null));
  // A job ID that is not one goes through the same checks, and back as a
  // job that did not fail.
  app.get("/api/investigations/:id/jobs/:jobId/log/authorize", (c) => authorize(c, "log", jobParam(c.req.param("jobId"))));

  // The checks before any request to GitHub: the read cookie (taken
  // whatever happens), the investigation, and the provider.
  async function begin(c: Context<Env>, purpose: ReadPurpose, jobId: number | null): Promise<{ row: DetailRow; read: PendingRead; provider: GitHubProvider } | Response> {
    const id = c.req.param("id") ?? "";
    const read = takeReadCookie(c);
    if (!INVESTIGATION_ID.test(id)) return apiError(c, 404, "not-found");
    const session = c.get("session");
    if (!usable(read, purpose, id, jobId, session, deps.now())) return apiError(c, 409, "no-pending-read");
    const row = await loadDetailRow(c.env.DB, id, session.userId);
    if (!row) return apiError(c, 404, "not-found");
    const provider = deps.provider(c.env);
    if (!provider) return apiError(c, 500, "misconfigured");
    return { row, read, provider };
  }

  // Step 3 for a run: the run, the attempt and its jobs, kept as a
  // snapshot. The attempt an earlier read kept is read again; the chosen
  // job stays chosen while it is still a failed job of that attempt.
  app.post("/api/investigations/:id/run", requireSession, requireCsrf, async (c) => {
    const started = await begin(c, "run", null);
    if (started instanceof Response) return started;
    const { row, read, provider } = started;
    const used = await readWithToken(c, provider, read, deps.tokenHoldMs, (token, _release, signal) =>
      deps.reads.readRun(
        token,
        { owner: row.run_owner, repo: row.run_repo, runId: row.run_id, attempt: row.run_attempt, jobId: row.run_job_id, pinned: row.read_attempt },
        deps.now(),
        signal,
      ),
    );
    if (used instanceof Response) return used;
    const snapshot: RunSnapshot = used.value;
    const text = JSON.stringify(snapshot);
    if (new TextEncoder().encode(text).byteLength > SNAPSHOT_BYTES_MAX) return apiError(c, 502, "github-unexpected");
    // The job chosen before, else the job the address names, while it is a
    // failed job of the attempt; else the only failed job, but only when
    // GitHub listed every job (another may have failed among the rest, as
    // the collector also refuses to guess: job_list_incomplete).
    const failed = snapshot.jobs.filter(isFailedJob).map((j) => j.id);
    const complete = snapshot.jobs.length === snapshot.jobsTotal;
    let selected: number | null = null;
    if (row.selected_job_id !== null && failed.includes(row.selected_job_id)) selected = row.selected_job_id;
    else if (row.run_job_id !== null && failed.includes(row.run_job_id)) selected = row.run_job_id;
    else if (failed.length === 1 && complete) selected = failed[0];
    const userId = c.get("session").userId;
    // One batch, so one transaction. A read of an investigation deleted
    // meanwhile writes nothing.
    await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO run_reads (investigation_id, read_at, attempt, snapshot)
         SELECT id, ?2, ?3, ?4 FROM investigations WHERE id = ?1 AND user_id = ?5
         ON CONFLICT (investigation_id) DO UPDATE SET read_at = excluded.read_at, attempt = excluded.attempt, snapshot = excluded.snapshot`,
      ).bind(row.id, Date.parse(snapshot.readAt), snapshot.attempt, text, userId),
      c.env.DB.prepare("UPDATE investigations SET selected_job_id = ?1 WHERE id = ?2 AND user_id = ?3").bind(selected, row.id, userId),
    ]);
    const detail = await loadDetail(c.env.DB, row.id, userId);
    if (!detail) return apiError(c, 404, "not-found");
    const answer: RunRead = { investigation: detail, tokenRevoked: used.revoked };
    return c.json(answer);
  });

  // Step 3 for a log: the attempt checked again, the log's redirect asked
  // for and checked, the token's revocation started, and the log downloaded
  // from the checked address without it. The bytes are the response; only
  // a receipt is kept.
  app.post("/api/investigations/:id/jobs/:jobId/log", requireSession, requireCsrf, async (c) => {
    const jobId = jobParam(c.req.param("jobId"));
    if (jobId === null) {
      takeReadCookie(c);
      return apiError(c, 404, "not-found");
    }
    const started = await begin(c, "log", jobId);
    if (started instanceof Response) return started;
    const { row, read, provider } = started;
    const snapshot = storedSnapshot(row.snapshot);
    if (!snapshot) return apiError(c, 409, "run-not-read");
    if (!failedJob(snapshot, jobId)) return apiError(c, 409, "job-not-failed");
    const used = await readWithToken(c, provider, read, deps.tokenHoldMs, async (token, release, signal) => {
      const link = await deps.reads.logLink(token, { owner: row.run_owner, repo: row.run_repo, runId: row.run_id, attempt: snapshot.attempt, jobId }, deps.now(), signal);
      // A read abandoned meanwhile downloads nothing.
      signal.throwIfAborted();
      // The download needs no token.
      release();
      return { host: link.host, received: await deps.reads.download(link, LIMITS.logBytesMax) };
    });
    if (used instanceof Response) return used;
    const { host, received } = used.value;
    const sha256 = bytesHex(await crypto.subtle.digest("SHA-256", received.bytes));
    const receivedAt = deps.now();
    const result = await c.env.DB.prepare(
      `INSERT INTO log_receipts (investigation_id, job_id, received_at, received_bytes, received_sha256, extent, declared_bytes)
       SELECT id, ?2, ?3, ?4, ?5, ?6, ?7 FROM investigations WHERE id = ?1 AND user_id = ?8
       ON CONFLICT (investigation_id, job_id) DO UPDATE SET received_at = excluded.received_at, received_bytes = excluded.received_bytes,
         received_sha256 = excluded.received_sha256, extent = excluded.extent, declared_bytes = excluded.declared_bytes`,
    )
      .bind(row.id, jobId, receivedAt, received.bytes.byteLength, sha256, received.extent, received.declaredBytes, c.get("session").userId)
      .run();
    if (result.meta.changes !== 1) return apiError(c, 404, "not-found");
    return c.body(received.bytes, 200, {
      "Content-Type": "application/octet-stream",
      [LOG_HEADERS.bytes]: String(received.bytes.byteLength),
      [LOG_HEADERS.sha256]: sha256,
      [LOG_HEADERS.extent]: received.extent,
      [LOG_HEADERS.declaredBytes]: received.declaredBytes === null ? "none" : String(received.declaredBytes),
      [LOG_HEADERS.host]: host,
      [LOG_HEADERS.receivedAt]: new Date(receivedAt).toISOString(),
      [LOG_HEADERS.job]: String(jobId),
      [LOG_HEADERS.tokenRevoked]: used.revoked ? "yes" : "no",
    });
  });

  // The failed job to work on, chosen by the user among the failed jobs of
  // the attempt last read.
  app.patch("/api/investigations/:id", requireSession, requireCsrf, async (c) => {
    const id = c.req.param("id");
    if (!INVESTIGATION_ID.test(id)) return apiError(c, 404, "not-found");
    const body = await readObject(c, ["selectedJobId"]);
    if (!body.ok) return body.response;
    const value = body.value.selectedJobId;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || !JOB_ID.test(String(value))) return apiError(c, 400, "invalid-job");
    const userId = c.get("session").userId;
    const row = await loadDetailRow(c.env.DB, id, userId);
    if (!row) return apiError(c, 404, "not-found");
    const snapshot = storedSnapshot(row.snapshot);
    if (!snapshot) return apiError(c, 409, "run-not-read");
    if (!failedJob(snapshot, value)) return apiError(c, 409, "job-not-failed");
    await c.env.DB.prepare("UPDATE investigations SET selected_job_id = ?1 WHERE id = ?2 AND user_id = ?3").bind(value, id, userId).run();
    const detail = await loadDetail(c.env.DB, id, userId);
    if (!detail) return apiError(c, 404, "not-found");
    return c.json({ investigation: detail });
  });
}
