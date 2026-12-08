// Responses and request bodies. Every response the Worker writes carries the
// same headers; an error names a fixed code and fixed text, never anything
// from the request.
import type { Context } from "hono";
import { LIMITS, type ErrorCode } from "../../contracts/ts/account-api-v0.ts";

// Asks the runtime to finish task even after the response is sent or the
// browser goes away (for up to 30 seconds, on Cloudflare). Without an
// execution context, as in some tests, the task runs all the same.
export function keepAlive(c: Context, task: Promise<unknown>): void {
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    // No execution context.
  }
}

export const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

const MESSAGES: Record<ErrorCode, string> = {
  "bad-request": "The request is not one this API accepts.",
  "content-type": "Send the body as application/json.",
  csrf: "This request did not come from this site's own page.",
  "duplicate-field": "A field appears twice.",
  "invalid-display-name": `A display name is 1 to ${LIMITS.displayNameMax} characters, without control characters.`,
  "invalid-job": "Give the ID of one failed job of the attempt this investigation last read.",
  "invalid-json": "The body is not valid JSON in UTF-8.",
  "invalid-run-url": "Give the address of one GitHub Actions run on github.com, such as https://github.com/OWNER/REPO/actions/runs/ID.",
  "invalid-title": `A title is 1 to ${LIMITS.titleMax} characters, without control characters.`,
  "limit-reached": `An account can keep at most ${LIMITS.investigationsPerUser} investigations. Delete one to add another.`,
  misconfigured: "This server is not configured correctly.",
  "not-found": "Not found.",
  "signed-out": "Sign in first.",
  "too-large": `A request body is at most ${LIMITS.bodyMax} bytes.`,
  "unknown-field": "The body holds a field this API does not accept.",
  "wrong-origin": "Open this site at its own address.",
  "server-error": "Something went wrong. Try again.",
  "no-pending-read": "No read from GitHub is waiting for this page. Start it again from the investigation.",
  "run-not-read": "Read the run from GitHub first.",
  "job-not-failed": "That is not a failed, finished job of the attempt last read.",
  "github-failed": "GitHub did not complete the authorization. Nothing was read.",
  "github-other-account": "GitHub authorized a different account from the one signed in here. Nothing was read.",
  "github-not-found": "GitHub did not find that run, attempt or job, or does not show it to this account.",
  "github-refused": "GitHub refused the request.",
  "github-rate-limited": "GitHub's rate limit for this account was reached. Try again later.",
  "github-unavailable": "GitHub did not answer in time, or answered with a server error. Try again later.",
  "github-unexpected": "GitHub answered in a form this site does not accept. Nothing was kept.",
  "private-repository": "This run is in a repository that is not public. This site reads public repositories only; nothing was kept.",
  "log-gone": "GitHub says this job's log is gone, usually because the repository's log retention has passed.",
  "log-not-found": "GitHub has no log for this job, or does not show it to this account.",
  "log-redirect-rejected": "GitHub sent the log from an address this site does not trust, so it was not downloaded.",
  "log-download-failed": "The log could not be downloaded from GitHub's storage. Try again.",
};

export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 421 | 429 | 500 | 502 | 503;

// retryAt: only for github-rate-limited, when GitHub said when.
export function apiError(c: Context, status: ErrorStatus, code: ErrorCode, retryAt: string | null = null): Response {
  return c.json({ error: { code, message: MESSAGES[code], ...(retryAt === null ? {} : { retryAt }) } }, status);
}

export type Body = { ok: true; value: Record<string, unknown> } | { ok: false; response: Response };

// A JSON object body of at most LIMITS.bodyMax bytes, sent as
// application/json (charset utf-8 or none), in strict UTF-8, whose members
// are all in `allowed` and appear once each.
export async function readObject(c: Context, allowed: readonly string[]): Promise<Body> {
  const fail = (status: 400 | 413 | 415, code: ErrorCode): Body => ({ ok: false, response: apiError(c, status, code) });
  const type = (c.req.header("Content-Type") ?? "").trim().toLowerCase();
  if (!/^application\/json(?:\s*;\s*charset=(?:"utf-8"|utf-8))?$/.test(type)) return fail(415, "content-type");
  // A declared length over the limit is refused before the body is read; a
  // length that is not a number is a malformed request. The body is still
  // counted as it is read, since it need not declare one.
  const length = c.req.header("Content-Length");
  if (length !== undefined) {
    if (!/^[0-9]+$/.test(length)) return fail(400, "bad-request");
    if (length.length > 9 || Number(length) > LIMITS.bodyMax) return fail(413, "too-large");
  }
  const stream = c.req.raw.body;
  if (!stream) return fail(400, "invalid-json");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > LIMITS.bodyMax) {
      await reader.cancel();
      return fail(413, "too-large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return fail(400, "invalid-json");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fail(400, "bad-request");
  for (const key of Object.keys(parsed)) if (!allowed.includes(key)) return fail(400, "unknown-field");
  // JSON.parse keeps the last of two equal member names: a second copy is
  // refused, so that what was checked is what was sent.
  if (countMembers(bytes) !== Object.keys(parsed).length) return fail(400, "duplicate-field");
  return { ok: true, value: parsed as Record<string, unknown> };
}

// The number of members of the top-level object in a JSON text that
// JSON.parse has accepted, counted from its tokens.
function countMembers(bytes: Uint8Array): number {
  const text = new TextDecoder().decode(bytes);
  let depth = 0;
  let members = 0;
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      if (depth === 1 && expectKey) {
        members++;
        expectKey = false;
      }
    } else if (ch === "{" || ch === "[") {
      depth++;
      if (depth === 1) expectKey = true;
    } else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 1) expectKey = true;
  }
  return members;
}
