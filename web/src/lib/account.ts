// The hosted build's routes and its one way to the hosted API. Only the
// hosted build (main-worker.ts, served by worker/) includes this module; the
// GitHub Pages build has no account and makes no API request.
import {
  ERROR_CODES,
  INVESTIGATION_ID,
  JOB_ID,
  LIMITS,
  LOG_HEADERS,
  READ_ERRORS,
  SIGN_IN_ERRORS,
  type ErrorCode,
  type LogExtent,
  type ReadError,
  type SignInError,
} from "../../../contracts/ts/account-api-v0.ts";

export type HostedRoute =
  | { page: "welcome" }
  | { page: "account"; error: SignInError | null }
  | { page: "investigations" }
  // error: why a read from GitHub came back before it began.
  | { page: "investigation"; id: string; error: ReadError | null }
  // The page that finishes a read, where GitHub's authorization returns.
  | { page: "run-receive"; id: string }
  | { page: "log-receive"; id: string; jobId: number };

// "" (the welcome page), #account, #account/error/CODE, #investigations,
// #investigations/ID, #investigations/ID/github/CODE,
// #investigations/ID/run/receive and #investigations/ID/jobs/JOB/log/receive.
// The address names an investigation only by its random ID, and a job by
// GitHub's number for it; never a token, a log or anything read. Any other
// address, such as the Pages build's demo routes, is the welcome page.
export function parseHostedRoute(hash: string): HostedRoute {
  if (hash === "#account") return { page: "account", error: null };
  const e = /^#account\/error\/([a-z-]{1,20})$/.exec(hash);
  if (e && (SIGN_IN_ERRORS as readonly string[]).includes(e[1])) return { page: "account", error: e[1] as SignInError };
  if (hash === "#investigations") return { page: "investigations" };
  const i = /^#investigations\/([A-Za-z0-9_-]{22})(?:\/(.+))?$/.exec(hash);
  if (i && INVESTIGATION_ID.test(i[1])) {
    const [, id, rest] = i;
    if (rest === undefined) return { page: "investigation", id, error: null };
    if (rest === "run/receive") return { page: "run-receive", id };
    const g = /^github\/([a-z-]{1,20})$/.exec(rest);
    if (g && (READ_ERRORS as readonly string[]).includes(g[1])) return { page: "investigation", id, error: g[1] as ReadError };
    const j = /^jobs\/([0-9]{1,16})\/log\/receive$/.exec(rest);
    if (j && JOB_ID.test(j[1]) && Number.isSafeInteger(Number(j[1]))) return { page: "log-receive", id, jobId: Number(j[1]) };
  }
  return { page: "welcome" };
}

// The address of a route, for links and for navigation.
export function routeHash(route: HostedRoute): string {
  switch (route.page) {
    case "welcome":
      return "";
    case "account":
      return route.error ? `account/error/${route.error}` : "account";
    case "investigations":
      return "investigations";
    case "investigation":
      return route.error ? `investigations/${route.id}/github/${route.error}` : `investigations/${route.id}`;
    case "run-receive":
      return `investigations/${route.id}/run/receive`;
    case "log-receive":
      return `investigations/${route.id}/jobs/${route.jobId}/log/receive`;
  }
}

// Where a read from GitHub starts: a navigation to this site's own API,
// which sends the browser on to GitHub (contracts/account-api-v0.md,
// "Reading from GitHub").
export const authorizeRunPath = (id: string) => `/api/investigations/${id}/run/authorize`;
export const authorizeLogPath = (id: string, jobId: number) => `/api/investigations/${id}/jobs/${jobId}/log/authorize`;

export type Failure = ErrorCode | "network" | "unexpected";
export type Result<T> = { ok: true; data: T } | { ok: false; status: number; code: Failure; retryAt?: string };

type Options = { csrf?: string; body?: unknown; accept?: string };

// The only fetch the hosted build makes: to this origin's /api, with its
// session cookie (same origin only), and the session's CSRF token on any
// request that changes something. A redirect is an error, never followed.
async function send(method: "GET" | "POST" | "PATCH" | "DELETE", path: `/api/${string}`, options: Options): Promise<Response | null> {
  const headers: Record<string, string> = { Accept: options.accept ?? "application/json" };
  if (options.csrf !== undefined) headers["X-Aftergreen-CSRF"] = options.csrf;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  try {
    return await fetch(path, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  } catch {
    return null;
  }
}

// An error answer: the server's code if it is one the contract defines,
// otherwise a fixed one; and, for a rate limit, when GitHub said to try
// again, if it is a time.
async function failure(response: Response): Promise<{ ok: false; status: number; code: Failure; retryAt?: string }> {
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, status: response.status, code: "unexpected" };
  }
  const error = (data as { error?: { code?: unknown; retryAt?: unknown } } | null)?.error;
  const code = typeof error?.code === "string" && (ERROR_CODES as readonly string[]).includes(error.code) ? (error.code as ErrorCode) : "unexpected";
  const retryAt = code === "github-rate-limited" && typeof error?.retryAt === "string" && Number.isFinite(Date.parse(error.retryAt)) ? error.retryAt : undefined;
  return retryAt === undefined ? { ok: false, status: response.status, code } : { ok: false, status: response.status, code, retryAt };
}

// JSON in and out.
export async function request<T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: `/api/${string}`, options: { csrf?: string; body?: unknown } = {}): Promise<Result<T>> {
  const response = await send(method, path, options);
  if (!response) return { ok: false, status: 0, code: "network" };
  if (response.status === 204) return { ok: true, data: undefined as T };
  if (!response.ok) return failure(response);
  try {
    return { ok: true, data: (await response.json()) as T };
  } catch {
    return { ok: false, status: response.status, code: "unexpected" };
  }
}

// A job log as the Worker passed it on: its bytes, and what the Worker says
// about them (contracts/account-api-v0.md, LOG_HEADERS).
export type ReceivedLog = {
  bytes: Uint8Array<ArrayBuffer>;
  // The SHA-256 of the bytes as the Worker computed it.
  sha256: string;
  extent: LogExtent;
  declaredBytes: number | null;
  host: string;
  receivedAt: string;
  jobId: number;
  // Whether GitHub confirmed, before the answer was sent, that it revoked
  // the token used for the read.
  tokenRevoked: boolean;
};

// Finishes a log read: POST, CSRF token, and the bytes back. An answer whose
// headers do not describe its body is refused, and so is one whose extent
// does not agree with its sizes: complete only when every declared byte
// arrived, a prefix only of exactly the limit.
export async function requestLog(path: `/api/${string}`, csrf: string): Promise<Result<ReceivedLog>> {
  const response = await send("POST", path, { csrf, accept: "application/octet-stream" });
  if (!response) return { ok: false, status: 0, code: "network" };
  if (!response.ok) return failure(response);
  const h = (name: string) => response.headers.get(name) ?? "";
  if (!h("Content-Type").startsWith("application/octet-stream")) return { ok: false, status: response.status, code: "unexpected" };
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    return { ok: false, status: 0, code: "network" };
  }
  const declared = h(LOG_HEADERS.declaredBytes);
  const extent = h(LOG_HEADERS.extent);
  const jobId = Number(h(LOG_HEADERS.job));
  const log: ReceivedLog = {
    bytes,
    sha256: h(LOG_HEADERS.sha256),
    extent: extent as LogExtent,
    declaredBytes: declared === "none" ? null : Number(declared),
    host: h(LOG_HEADERS.host),
    receivedAt: h(LOG_HEADERS.receivedAt),
    jobId,
    tokenRevoked: h(LOG_HEADERS.tokenRevoked) === "yes",
  };
  const ok =
    bytes.byteLength <= LIMITS.logBytesMax &&
    h(LOG_HEADERS.bytes) === String(bytes.byteLength) &&
    /^[0-9a-f]{64}$/.test(log.sha256) &&
    (extent === "complete" || extent === "prefix" || extent === "partial") &&
    (declared === "none" || /^[0-9]{1,15}$/.test(declared)) &&
    (extent !== "complete" || log.declaredBytes === bytes.byteLength) &&
    (extent !== "prefix" || (bytes.byteLength === LIMITS.logBytesMax && (log.declaredBytes === null || log.declaredBytes > bytes.byteLength))) &&
    (h(LOG_HEADERS.tokenRevoked) === "yes" || h(LOG_HEADERS.tokenRevoked) === "no") &&
    /^[a-z0-9.-]{1,253}$/.test(log.host) &&
    Number.isFinite(Date.parse(log.receivedAt)) &&
    Number.isSafeInteger(jobId) &&
    jobId > 0;
  return ok ? { ok: true, data: log } : { ok: false, status: response.status, code: "unexpected" };
}

// What the screens say for each failure: fixed text, never the server's.
export const FAILURES: Record<Failure, string> = {
  "bad-request": "The server did not accept that request.",
  "content-type": "The server did not accept that request.",
  csrf: "That request was refused because it did not carry this session's token. Reload the page and try again.",
  "duplicate-field": "The server did not accept that request.",
  "invalid-display-name": `A display name is 1 to ${LIMITS.displayNameMax} characters, without control characters.`,
  "invalid-job": "Choose one of the failed jobs listed.",
  "invalid-json": "The server did not accept that request.",
  "invalid-run-url": "Give the address of one GitHub Actions run, such as https://github.com/OWNER/REPO/actions/runs/ID.",
  "invalid-title": `A title is 1 to ${LIMITS.titleMax} characters, without control characters.`,
  "limit-reached": `An account keeps at most ${LIMITS.investigationsPerUser} investigations. Delete one to add another.`,
  misconfigured: "This server is not configured correctly.",
  "not-found": "Not found. It may have been deleted, or it belongs to another account.",
  "signed-out": "Your session has ended. Sign in again.",
  "too-large": "That is too long to send.",
  "unknown-field": "The server did not accept that request.",
  "wrong-origin": "Open this site at its own address.",
  "server-error": "Something went wrong on the server. Try again.",
  "no-pending-read": "Nothing from GitHub is waiting for this page: that read already finished, took longer than ten minutes, or began in another tab.",
  "run-not-read": "Read the run from GitHub first.",
  "job-not-failed": "That job is not a failed, finished job of the attempt read.",
  "github-failed": "GitHub did not complete the authorization. Nothing was read.",
  "github-other-account":
    "GitHub authorized a different GitHub account from the one signed in here, so nothing was read. Switch to this account on GitHub, or sign in here with the other one.",
  "github-not-found": "GitHub did not find this run, attempt or job, or does not show it to your account.",
  "github-refused": "GitHub refused the request.",
  "github-rate-limited": "GitHub's rate limit for your account was reached.",
  "github-unavailable": "GitHub did not answer in time, or had a server error. Try again later.",
  "github-unexpected": "GitHub answered in a form this site does not accept. Nothing was kept.",
  "private-repository": "This run is in a repository that is not public. This site reads public repositories only, and kept nothing.",
  "log-gone": "GitHub says this job's log is gone, usually because the repository's log retention period has passed.",
  "log-not-found": "GitHub has no log for this job, or does not show it to your account.",
  "log-redirect-rejected": "GitHub sent the log from an address this site does not trust, so it was not downloaded.",
  "log-download-failed": "The log could not be downloaded from GitHub's storage. Try again.",
  network: "The server could not be reached. If you were saving or deleting something, reload the page to see whether it was done.",
  unexpected: "The server sent an answer this page does not understand.",
};

export const SIGN_IN_MESSAGES: Record<SignInError, string> = {
  "not-configured": "Sign-in is not set up on this server yet.",
  denied: "Sign-in was cancelled at GitHub. Nothing was saved.",
  expired: "That sign-in or GitHub authorization took longer than ten minutes, or began in another tab or browser. Start again.",
  failed: "Sign-in did not complete, at GitHub or on this server. Start again.",
};

export const READ_MESSAGES: Record<ReadError, string> = {
  "not-configured": "Reading from GitHub is not set up on this server.",
  refused: "That read was not started from this site's own page, so it did not start. Use the button on this page.",
  denied: "The authorization was cancelled at GitHub. Nothing was read.",
  expired: "That authorization took longer than ten minutes. Nothing was read. Start again.",
  failed: "GitHub did not complete the authorization. Nothing was read. Start again.",
  "run-not-read": "Read the run from GitHub before asking for a job's log.",
  "job-not-failed": "That job is not a failed, finished job of the attempt read, so its log is not read here.",
};
