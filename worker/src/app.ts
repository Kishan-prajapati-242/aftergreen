// The API, under /api, on the same origin as the web build
// (contracts/ts/account-api-v0.ts). No route sends CORS headers, so another
// site's script cannot read a response; requests that change something must
// also come from this origin and carry the session's CSRF token.
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { INVESTIGATION_ID, LIMITS, checkText, parseRunUrl, type Me, type SignInError } from "../../contracts/ts/account-api-v0.ts";
import type { GitHubReads } from "./actions.ts";
import { readConfig, type Config } from "./config.ts";
import { SECURITY_HEADERS, apiError, keepAlive, readObject } from "./http.ts";
import { withToken, type GitHubProvider } from "./provider.ts";
import { readCallback, registerReads } from "./reads.ts";
import { INVESTIGATION_COLUMNS, investigation, loadDetail, type InvestigationRow } from "./rows.ts";
import {
  CODE,
  clearSessionCookie,
  codeChallenge,
  endSession,
  loadSession,
  randomToken,
  sameToken,
  sessionCookieHash,
  setSessionCookie,
  setSignInCookie,
  startSession,
  takeSignInCookie,
  type Session,
} from "./session.ts";

export type Bindings = {
  DB: D1Database;
  APP_ORIGIN: string;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET?: string;
};

export type Dependencies = {
  // The GitHub sign-in for these bindings, or null when it is not set up.
  provider: (env: Bindings) => GitHubProvider | null;
  // Reads of runs, jobs and logs from GitHub's API (actions.ts).
  reads: GitHubReads;
  now: () => number;
  // The longest a token may be held before its revocation starts
  // (provider.ts, TOKEN_HOLD_MS, when not given); tests shorten it.
  tokenHoldMs?: number;
};

export type Env = { Bindings: Bindings; Variables: { config: Config; session: Session } };

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function createApp(deps: Dependencies): Hono<Env> {
  const app = new Hono<Env>();

  // Every response: no caching, no framing, no sniffing, no referrer.
  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(name, value);
  });

  // Settings first: a malformed APP_ORIGIN fails closed. A request that
  // reached this Worker under another host is refused, since its cookies
  // and sign-in callback would belong to a different origin.
  app.use("/api/*", async (c, next) => {
    const config = readConfig(c.env);
    if (!config) return apiError(c, 500, "misconfigured");
    if (new URL(c.req.url).origin !== config.appOrigin) return apiError(c, 421, "wrong-origin");
    c.set("config", config);
    // A request that changes something must come from this site's own page.
    // Browsers send Origin with every such request; Sec-Fetch-Site, where
    // sent, must agree. The session's CSRF token is checked after the
    // session is found (requireCsrf).
    if (UNSAFE.has(c.req.method)) {
      if (c.req.header("Origin") !== config.appOrigin) return apiError(c, 403, "csrf");
      const site = c.req.header("Sec-Fetch-Site");
      if (site !== undefined && site !== "same-origin") return apiError(c, 403, "csrf");
    }
    await next();
  });

  const requireSession: MiddlewareHandler<Env> = async (c, next) => {
    const session = await loadSession(c, c.env.DB, deps.now());
    if (!session) return apiError(c, 401, "signed-out");
    c.set("session", session);
    await next();
  };

  const requireCsrf: MiddlewareHandler<Env> = async (c, next) => {
    const sent = c.req.header("X-Aftergreen-CSRF");
    if (sent === undefined || !sameToken(sent, c.get("session").csrfToken)) return apiError(c, 403, "csrf");
    await next();
  };

  // Sign-in and its failures end on the account page; the reason goes in
  // the fragment, which the browser does not send to any server.
  const toAccount = (c: Context<Env>, error: SignInError | null) => c.redirect(`${c.get("config").appOrigin}/#account${error ? `/error/${error}` : ""}`, 302);

  // Sign-in, step 1: a fresh state and PKCE verifier in a short-lived
  // cookie, then to GitHub with the state and the verifier's S256
  // challenge. Nothing is written to the database before GitHub answers.
  // Sign-in starts only from this site's own page, or from an address the
  // user opened themselves: a navigation that the browser says another site
  // started goes to the account page instead, with nothing set. This
  // navigation carries the Strict session cookie, which GitHub's redirect
  // back may not, so the session the browser has now (if any) is noted in
  // the sign-in cookie for the callback to end.
  app.get("/api/auth/login", async (c) => {
    const site = c.req.header("Sec-Fetch-Site");
    if (site === "cross-site" || site === "same-site") return toAccount(c, null);
    const provider = deps.provider(c.env);
    if (!provider) return toAccount(c, "not-configured");
    const state = randomToken();
    const verifier = randomToken();
    setSignInCookie(c, { state, verifier, previousHash: await sessionCookieHash(c) });
    const url = provider.authorizeUrl({ state, codeChallenge: await codeChallenge(verifier), redirectUri: c.get("config").callbackUrl });
    return c.redirect(url, 302);
  });

  // Sign-in, step 2: GitHub sends the browser back with a code and the
  // state. The state must equal the one in this browser's cookie, which is
  // cleared whatever happens; the code is exchanged with the verifier, the
  // user is read with the token, and the token is revoked and dropped.
  // GitHub's access_denied means the user declined; any other error it
  // names is a failure. The same callback ends the authorizing step of a
  // read from GitHub (reads.ts) when the state is that read's; that is
  // checked first, and leaves the sign-in cookie alone.
  app.get("/api/auth/callback", async (c) => {
    const query = new URL(c.req.url).searchParams;
    const read = readCallback(c, deps, query);
    if (read) return read;
    const attempt = takeSignInCookie(c);
    if (query.has("error")) return toAccount(c, query.get("error") === "access_denied" ? "denied" : "failed");
    const code = query.get("code");
    const state = query.get("state");
    if (!attempt || code === null || state === null || !CODE.test(code) || !sameToken(state, attempt.state)) return toAccount(c, "expired");
    const provider = deps.provider(c.env);
    if (!provider) return toAccount(c, "not-configured");
    // Sign-in needs the token for nothing but the user: it is revoked
    // straight after (provider.ts, withToken).
    let user;
    try {
      ({ value: user } = await withToken(
        provider,
        () => provider.exchangeCode({ code, codeVerifier: attempt.verifier, redirectUri: c.get("config").callbackUrl }),
        (token) => provider.getUser(token),
        (task) => keepAlive(c, task),
        deps.tokenHoldMs,
      ));
    } catch {
      return toAccount(c, "failed");
    }
    // The browser arrived from GitHub by a redirect: a failure to store the
    // session is shown on the account page, not as an API error.
    let token: string;
    try {
      token = await startSession(c.env.DB, user, deps.now(), attempt.previousHash);
    } catch {
      return toAccount(c, "failed");
    }
    setSessionCookie(c, token);
    return c.redirect(`${c.get("config").appOrigin}/#investigations`, 302);
  });

  // Signing out ends the session in the database and clears the cookie. It
  // needs the CSRF token, so another site cannot sign anyone out.
  app.post("/api/auth/logout", requireSession, requireCsrf, async (c) => {
    await endSession(c.env.DB, c.get("session").tokenHash);
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  app.get("/api/me", async (c) => {
    const session = await loadSession(c, c.env.DB, deps.now());
    if (!session) {
      const me: Me = { signedIn: false, signIn: deps.provider(c.env) ? "available" : "not-configured" };
      return c.json(me);
    }
    return c.json(await signedIn(c.env.DB, session));
  });

  app.patch("/api/profile", requireSession, requireCsrf, async (c) => {
    const body = await readObject(c, ["displayName"]);
    if (!body.ok) return body.response;
    const name = checkText(body.value.displayName, LIMITS.displayNameMax);
    if (!name.ok) return apiError(c, 400, "invalid-display-name");
    const session = c.get("session");
    await c.env.DB.prepare("UPDATE profiles SET display_name = ?1, updated_at = ?2 WHERE user_id = ?3").bind(name.value, deps.now(), session.userId).run();
    return c.json(await signedIn(c.env.DB, { ...session, displayName: name.value }));
  });

  app.get("/api/investigations", requireSession, async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT ${INVESTIGATION_COLUMNS} FROM investigations
       WHERE user_id = ?1 ORDER BY created_at DESC, id LIMIT ?2`,
    )
      .bind(c.get("session").userId, LIMITS.investigationsPerUser)
      .all<InvestigationRow>();
    return c.json({ investigations: results.map(investigation), limit: LIMITS.investigationsPerUser });
  });

  app.post("/api/investigations", requireSession, requireCsrf, async (c) => {
    const body = await readObject(c, ["title", "runUrl"]);
    if (!body.ok) return body.response;
    const title = checkText(body.value.title, LIMITS.titleMax);
    if (!title.ok) return apiError(c, 400, "invalid-title");
    const parsed = parseRunUrl(body.value.runUrl);
    if (!parsed.ok) return apiError(c, 400, "invalid-run-url");
    const { run } = parsed;
    const row: InvestigationRow = {
      id: randomToken(16),
      title: title.value,
      run_owner: run.owner,
      run_repo: run.repo,
      run_id: run.runId,
      run_attempt: run.attempt,
      run_job_id: run.jobId,
      created_at: deps.now(),
      selected_job_id: null,
    };
    // One statement: the count and the insert cannot be split by another
    // request.
    const result = await c.env.DB.prepare(
      `INSERT INTO investigations (id, user_id, title, run_owner, run_repo, run_id, run_attempt, run_job_id, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE (SELECT COUNT(*) FROM investigations WHERE user_id = ?2) < ?10`,
    )
      .bind(row.id, c.get("session").userId, row.title, row.run_owner, row.run_repo, row.run_id, row.run_attempt, row.run_job_id, row.created_at, LIMITS.investigationsPerUser)
      .run();
    if (result.meta.changes !== 1) return apiError(c, 409, "limit-reached");
    return c.json({ investigation: investigation(row) }, 201);
  });

  // Another account's investigation, and an ID that is not one, are both
  // simply not found. One investigation comes with what was read from
  // GitHub for it: the latest run snapshot and the log receipts.
  app.get("/api/investigations/:id", requireSession, async (c) => {
    const id = c.req.param("id");
    if (!INVESTIGATION_ID.test(id)) return apiError(c, 404, "not-found");
    const detail = await loadDetail(c.env.DB, id, c.get("session").userId);
    if (!detail) return apiError(c, 404, "not-found");
    return c.json({ investigation: detail });
  });

  registerReads(app, deps, { requireSession, requireCsrf });

  app.delete("/api/investigations/:id", requireSession, requireCsrf, async (c) => {
    const id = c.req.param("id");
    if (!INVESTIGATION_ID.test(id)) return apiError(c, 404, "not-found");
    // RETURNING, not the change count: D1 counts the rows that the delete
    // takes with it (the run snapshot and log receipts) as changes too.
    const { results } = await c.env.DB.prepare("DELETE FROM investigations WHERE id = ?1 AND user_id = ?2 RETURNING id").bind(id, c.get("session").userId).all();
    if (results.length !== 1) return apiError(c, 404, "not-found");
    return c.body(null, 204);
  });

  // Under /api, anything else is a JSON 404; elsewhere (a path with no file
  // in the web build), a plain one.
  app.notFound((c) => (new URL(c.req.url).pathname.startsWith("/api/") ? apiError(c, 404, "not-found") : c.text("Not found.", 404)));

  // An unexpected failure says nothing about itself, to the browser or to
  // a log.
  app.onError((_e, c) => apiError(c, 500, "server-error"));

  return app;
}

async function signedIn(db: D1Database, session: Session): Promise<Me> {
  const count = await db.prepare("SELECT COUNT(*) AS n FROM investigations WHERE user_id = ?1").bind(session.userId).first<number>("n");
  return {
    signedIn: true,
    user: { githubId: session.githubId, login: session.login, displayName: session.displayName, createdAt: new Date(session.createdAt).toISOString() },
    csrfToken: session.csrfToken,
    sessionExpiresAt: new Date(session.expiresAt).toISOString(),
    investigations: { count: count ?? 0, limit: LIMITS.investigationsPerUser },
  };
}
