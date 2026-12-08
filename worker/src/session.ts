// Sessions: a random token in a __Host- cookie, found in D1 by its SHA-256.
// The token itself is stored nowhere on the server, and no GitHub token is
// stored at all. Each session has its own CSRF token, which the page sends
// back in a header on every request that changes something.
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { INVESTIGATION_ID, JOB_ID, LIMITS, checkText } from "../../contracts/ts/account-api-v0.ts";
import type { GitHubUser } from "./provider.ts";

// The cookies' names; the browser sees them with the __Host- prefix, which
// it accepts only from this origin, over HTTPS (or from localhost), with
// Path=/ and no Domain.
export const SESSION_COOKIE = "aftergreen-session";
export const SIGN_IN_COOKIE = "aftergreen-sign-in";
export const READ_COOKIE = "aftergreen-read";

// A session lasts 7 days from sign-in and is never extended; signing out
// ends it at once.
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A sign-in that has not come back from GitHub within 10 minutes is over.
export const SIGN_IN_TTL_S = 600;
// So is a read from GitHub that has not finished within 10 minutes of
// starting.
export const READ_TTL_S = 600;
// The sessions one account can hold; signing in again past this ends the
// oldest.
export const MAX_SESSIONS_PER_USER = 10;

// 32 random bytes, base64url without padding: 43 characters.
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
// A session token's SHA-256, in lowercase hex.
const TOKEN_HASH = /^[0-9a-f]{64}$/;
// GitHub's one-time code: letters, digits, "-" and "_" (GitHub's are 20 hex
// digits), bounded.
export const CODE = /^[A-Za-z0-9_-]{1,256}$/;

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

export async function sha256Hex(text: string): Promise<string> {
  return [...(await sha256(text))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// PKCE's S256 code challenge for a verifier (RFC 7636, section 4.2).
export async function codeChallenge(verifier: string): Promise<string> {
  return base64url(await sha256(verifier));
}

// Equal strings, compared in time that does not depend on where they differ.
export function sameToken(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}

export type Session = {
  tokenHash: string;
  userId: number;
  csrfToken: string;
  expiresAt: number;
  githubId: number;
  login: string;
  displayName: string;
  createdAt: number;
};

type SessionRow = {
  user_id: number;
  csrf_token: string;
  expires_at: number;
  github_id: number;
  github_login: string;
  user_created_at: number;
  display_name: string;
};

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, { prefix: "host", httpOnly: true, sameSite: "Strict", maxAge: SESSION_TTL_MS / 1000 });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { prefix: "host", httpOnly: true, sameSite: "Strict" });
}

// The sign-in cookie holds the attempt's state and PKCE verifier and, if the
// browser had a session when sign-in began, that session's token hash, so
// that the new session can end it. It is SameSite=Lax because GitHub's
// redirect back can be a navigation that GitHub's page started (when the
// user approves there), on which a Strict cookie, such as the session's, is
// not sent. (Chrome was seen to send it when the redirect back comes at
// once, since that navigation began on this site; nothing relies on that.)
export type SignInAttempt = { state: string; verifier: string; previousHash: string | null };

export function setSignInCookie(c: Context, attempt: SignInAttempt): void {
  const value = [attempt.state, attempt.verifier, ...(attempt.previousHash === null ? [] : [attempt.previousHash])].join(".");
  setCookie(c, SIGN_IN_COOKIE, value, { prefix: "host", httpOnly: true, sameSite: "Lax", maxAge: SIGN_IN_TTL_S });
}

export function takeSignInCookie(c: Context): SignInAttempt | null {
  const value = getCookie(c, SIGN_IN_COOKIE, "host");
  if (value !== undefined) deleteCookie(c, SIGN_IN_COOKIE, { prefix: "host", httpOnly: true, sameSite: "Lax" });
  const parts = value?.split(".") ?? [];
  if (parts.length !== 2 && parts.length !== 3) return null;
  const [state, verifier, previousHash = null] = parts;
  if (!TOKEN.test(state) || !TOKEN.test(verifier) || (previousHash !== null && !TOKEN_HASH.test(previousHash))) return null;
  return { state, verifier, previousHash };
}

// A read from GitHub in progress (contracts/account-api-v0.md, "Reading from
// GitHub"). Each read asks GitHub for a new authorization, so that no GitHub
// token is kept between requests. The read cookie carries it across the two
// navigations to GitHub and back, then to the request that reads:
//  - "authorizing": set when the read starts; holds the state sent to
//    GitHub and the PKCE verifier;
//  - "authorized": set by the callback when GitHub sends the browser back
//    with the state; holds GitHub's one-time code in place of the state. The
//    code is exchanged only by the read request, which the page sends with
//    the session's CSRF token and which takes the cookie.
// It names the investigation, the job (for a log) and the session that
// started it, and keeps the time it started: a read ends 10 minutes after
// that, whatever its phase. The code is useless without the verifier and the
// App's client secret, which never leaves the Worker. HttpOnly, and
// SameSite=Lax for the same reason as the sign-in cookie.
export type ReadPurpose = "run" | "log";
export type PendingRead = {
  phase: "authorizing" | "authorized";
  purpose: ReadPurpose;
  investigationId: string;
  // The job whose log is read; null for a run read.
  jobId: number | null;
  // The state while authorizing; GitHub's code once authorized.
  secret: string;
  verifier: string;
  sessionHash: string;
  startedAt: number;
};

export function setReadCookie(c: Context, read: PendingRead): void {
  const value = [read.phase, read.purpose, read.investigationId, read.jobId ?? 0, read.secret, read.verifier, read.sessionHash, read.startedAt].join(".");
  setCookie(c, READ_COOKIE, value, { prefix: "host", httpOnly: true, sameSite: "Lax", maxAge: READ_TTL_S });
}

export function clearReadCookie(c: Context): void {
  deleteCookie(c, READ_COOKIE, { prefix: "host", httpOnly: true, sameSite: "Lax" });
}

// The read cookie, if it is well-formed, without clearing it.
export function peekReadCookie(c: Context): PendingRead | null {
  const parts = getCookie(c, READ_COOKIE, "host")?.split(".") ?? [];
  if (parts.length !== 8) return null;
  const [phase, purpose, investigationId, job, secret, verifier, sessionHash, started] = parts;
  if (phase !== "authorizing" && phase !== "authorized") return null;
  if (purpose !== "run" && purpose !== "log") return null;
  if (!INVESTIGATION_ID.test(investigationId)) return null;
  if (purpose === "run" ? job !== "0" : !JOB_ID.test(job)) return null;
  if (phase === "authorizing" ? !TOKEN.test(secret) : !CODE.test(secret)) return null;
  if (!TOKEN.test(verifier) || !TOKEN_HASH.test(sessionHash) || !/^[1-9][0-9]{0,15}$/.test(started)) return null;
  const jobId = purpose === "run" ? null : Number(job);
  if (jobId !== null && !Number.isSafeInteger(jobId)) return null;
  return { phase, purpose, investigationId, jobId, secret, verifier, sessionHash, startedAt: Number(started) };
}

// The read cookie, cleared from the browser whatever it holds.
export function takeReadCookie(c: Context): PendingRead | null {
  const read = peekReadCookie(c);
  if (getCookie(c, READ_COOKIE, "host") !== undefined) clearReadCookie(c);
  return read;
}

// The token hash of the session cookie this request carries, if it is
// well-formed; whether it names a current session is not checked.
export async function sessionCookieHash(c: Context): Promise<string | null> {
  const token = getCookie(c, SESSION_COOKIE, "host");
  return token !== undefined && TOKEN.test(token) ? sha256Hex(token) : null;
}

// The session named by the request's cookie, if it exists and has not
// expired. A cookie that names no current session is cleared; an expired
// session is deleted.
export async function loadSession(c: Context, db: D1Database, now: number): Promise<Session | null> {
  const token = getCookie(c, SESSION_COOKIE, "host");
  if (token === undefined) return null;
  if (!TOKEN.test(token)) {
    clearSessionCookie(c);
    return null;
  }
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT s.user_id, s.csrf_token, s.expires_at, u.github_id, u.github_login, u.created_at AS user_created_at, p.display_name
       FROM sessions s JOIN users u ON u.id = s.user_id JOIN profiles p ON p.user_id = u.id
       WHERE s.token_hash = ?1`,
    )
    .bind(tokenHash)
    .first<SessionRow>();
  if (!row) {
    clearSessionCookie(c);
    return null;
  }
  if (row.expires_at <= now) {
    await db.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(tokenHash).run();
    clearSessionCookie(c);
    return null;
  }
  return {
    tokenHash,
    userId: row.user_id,
    csrfToken: row.csrf_token,
    expiresAt: row.expires_at,
    githubId: row.github_id,
    login: row.github_login,
    displayName: row.display_name,
    createdAt: row.user_created_at,
  };
}

// The name to show at first: GitHub's name for the account if it is a
// usable display name, cut to the limit, otherwise the login.
export function firstDisplayName(user: GitHubUser): string {
  if (user.name !== null) {
    const cut = [...user.name.trim()].slice(0, LIMITS.displayNameMax).join("");
    const checked = checkText(cut, LIMITS.displayNameMax);
    if (checked.ok) return checked.value;
  }
  return user.login;
}

// Signs the GitHub user in: creates or updates the account, creates its
// profile the first time, ends expired sessions, the session the browser had
// when sign-in began (previousHash, if any) and this account's oldest ones
// past the limit, and starts a new session. One batch: D1 runs it as one
// transaction.
export async function startSession(db: D1Database, user: GitHubUser, now: number, previousHash: string | null): Promise<string> {
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const csrfToken = randomToken();
  const userId = "(SELECT id FROM users WHERE github_id = ?1)";
  const statements = [
    db
      .prepare(
        `INSERT INTO users (github_id, github_login, created_at, last_sign_in_at) VALUES (?1, ?2, ?3, ?3)
         ON CONFLICT (github_id) DO UPDATE SET github_login = excluded.github_login, last_sign_in_at = excluded.last_sign_in_at`,
      )
      .bind(user.id, user.login, now),
    db
      .prepare(`INSERT INTO profiles (user_id, display_name, updated_at) SELECT id, ?2, ?3 FROM users WHERE github_id = ?1 ON CONFLICT (user_id) DO NOTHING`)
      .bind(user.id, firstDisplayName(user), now),
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?1").bind(now),
  ];
  if (previousHash !== null) statements.push(db.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(previousHash));
  statements.push(
    db
      .prepare(
        `DELETE FROM sessions WHERE user_id = ${userId} AND token_hash NOT IN
         (SELECT token_hash FROM sessions WHERE user_id = ${userId} ORDER BY created_at DESC, token_hash LIMIT ?2)`,
      )
      .bind(user.id, MAX_SESSIONS_PER_USER - 1),
    db
      .prepare(`INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, expires_at) SELECT ?2, id, ?3, ?4, ?5 FROM users WHERE github_id = ?1`)
      .bind(user.id, tokenHash, csrfToken, now, now + SESSION_TTL_MS),
  );
  await db.batch(statements);
  return token;
}

export async function endSession(db: D1Database, tokenHash: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE token_hash = ?1").bind(tokenHash).run();
}
