// The job-log check, local only. The question: can a user token, obtained
// through this Worker's own sign-in with a real GitHub App that asks for no
// permission, request the log of one public GitHub Actions job?
//
// Only `npm run diagnostic` builds this in (wrangler dev --define
// AFTERGREEN_LOG_DIAGNOSTIC:true; see src/index.ts). wrangler.jsonc defines
// the flag false, and scripts/check-bundles.mjs checks that the bundle a
// deployment would upload holds none of this file. Even when built in, it acts
// only when APP_ORIGIN is http://localhost or http://127.0.0.1 and the request
// came to that origin; otherwise every request goes to the unchanged app.
//
// What it does: the sign-in callback runs in the unchanged app (src/app.ts)
// with the real provider (src/github.ts), whose token this file keeps for the
// length of that one request. If the app completes the sign-in (the session is
// stored and its cookie set), this file sends exactly one request with that
// token: GET the job-log endpoint for one fixed public job, redirect "manual".
// GitHub documents a 302 to a signed address of the log file; that redirect is
// not followed. Only the response's status is read: not its headers (the
// Location holds the signed address), not its body. The token is not stored,
// logged or shown, and is revoked after that request, as the app's own
// sign-in revokes its token. The browser then goes to a page that shows the
// status and a fixed outcome, and from there to the account UI.
import { createApp, type Bindings, type Dependencies } from "./app.ts";
import { readConfig } from "./config.ts";
import { API_VERSION } from "./github.ts";
import { SECURITY_HEADERS } from "./http.ts";

// A push run on main that failed, in a public repository whose owner has not
// installed this App. Checked without a credential on 2026-12-07: the job's
// metadata answered 200 and its log endpoint 403. Its log follows the
// repository's own retention setting, which cannot be seen from outside, and
// the job used in November was gone within about 30 days: a 404 or 410 can
// mean the job or its log is gone. DIAGNOSTIC_LOGS_URL must name this same job (a
// test checks it).
export const DIAGNOSTIC_JOB = { owner: "microsoft", repo: "playwright", runId: 47462206167, jobId: 145490228608 } as const;
export const DIAGNOSTIC_LOGS_URL = "https://api.github.com/repos/microsoft/playwright/actions/jobs/145490228608/logs";
export const DIAGNOSTIC_RESULT_PATH = "/api/diagnostic/result";
export const DIAGNOSTIC_USER_AGENT = "aftergreen-log-diagnostic";
const TIMEOUT_MS = 10_000;

export type Outcome = "accessible" | "refused" | "unavailable";
export type ProbeResult = { status: number | null; outcome: Outcome };
type Fetcher = (input: string, init: RequestInit) => Promise<Response>;
type Handler = { fetch: (request: Request, env: Bindings, ctx: ExecutionContext) => Promise<Response> };

// 302 is the answer GitHub documents (200 is counted too). 401 and 403 are
// refusals, whose reason is not read. Anything else, or no answer, is
// "unavailable": 404 can mean missing or hidden from this token, 410 an
// expired log, 429 or 5xx a limit or an outage.
export function outcomeOf(status: number | null): Outcome {
  if (status === 200 || status === 302) return "accessible";
  if (status === 401 || status === 403) return "refused";
  return "unavailable";
}

// One request, never repeated or followed. Reads the status only, then
// cancels the body unread. Never throws.
export async function probeJobLog(token: string, fetcher: Fetcher): Promise<ProbeResult> {
  let response: Response;
  try {
    response = await fetcher(DIAGNOSTIC_LOGS_URL, {
      method: "GET",
      redirect: "manual",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": API_VERSION,
        "User-Agent": DIAGNOSTIC_USER_AGENT,
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { status: null, outcome: "unavailable" };
  }
  const raw = response.status;
  const status = Number.isInteger(raw) && raw >= 0 && raw <= 599 ? raw : null;
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to release.
  }
  return { status, outcome: outcomeOf(status) };
}

// This origin, if the Worker is set up for local development (an http
// loopback APP_ORIGIN) and the request came to it; otherwise null.
function localOrigin(env: Bindings, url: URL): string | null {
  const config = readConfig(env);
  if (!config) return null;
  const origin = new URL(config.appOrigin);
  if (origin.protocol !== "http:" || (origin.hostname !== "localhost" && origin.hostname !== "127.0.0.1")) return null;
  return url.origin === config.appOrigin ? config.appOrigin : null;
}

const MEANING: Record<Outcome, string> = {
  accessible:
    "GitHub accepted the request. Its documented answer is 302: a redirect to a signed address of the log file, which was not followed, so the log was not downloaded. A 200 would be an answer GitHub does not document for this endpoint.",
  refused: "GitHub refused the request (401 or 403). Its reason was not read.",
  unavailable:
    "Neither of the above: another status, or no answer. 404 can mean the job is gone or is hidden from this token, so check the job's metadata without a credential; 410 can mean the log has expired; 429 or 5xx means a limit or an outage.",
};

// The result: a fixed page. The address carries the status only; anything
// else, or a malformed status, is the API's usual 404.
function resultPage(url: URL): Response | null {
  const keys = [...url.searchParams.keys()];
  const raw = url.searchParams.get("status") ?? "";
  if (keys.length !== 1 || keys[0] !== "status" || !/^(?:none|0|[1-5][0-9]{2})$/.test(raw)) return null;
  const status = raw === "none" ? null : Number(raw);
  const outcome = outcomeOf(status);
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Aftergreen job-log diagnostic</title>
<h1>Job-log diagnostic: one request</h1>
<p>The status below comes from this page's address. The sign-in callback sends the browser here only after this Worker stored a session for the account that signed in, and then sent one request with that sign-in's GitHub token to GitHub's job-log endpoint for job ${DIAGNOSTIC_JOB.jobId} in ${DIAGNOSTIC_JOB.owner}/${DIAGNOSTIC_JOB.repo}, without following a redirect, reading only the HTTP status. Opened any other way, this page shows nothing that happened.</p>
<dl>
<dt>HTTP status</dt><dd id="status">${status === null ? "none (no answer)" : status}</dd>
<dt>Outcome</dt><dd id="outcome">${outcome}</dd>
</dl>
<p>${MEANING[outcome]}</p>
<p>The token was not stored or shown; the response's headers and body were not read.</p>
<p><a href="/#investigations">Continue to your investigations</a>, then check that the header shows your GitHub login.</p>
</html>
`;
  const headers = new Headers(SECURITY_HEADERS);
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(html, { status: 200, headers });
}

export function logDiagnosticWorker(deps: Dependencies, fetcher: Fetcher = (u, i) => fetch(u, i)): Handler {
  const plain = createApp(deps);
  return {
    fetch: async (request, env, ctx) => {
      const url = new URL(request.url);
      const origin = localOrigin(env, url);
      if (origin === null || request.method !== "GET") return plain.fetch(request, env, ctx);
      if (url.pathname === DIAGNOSTIC_RESULT_PATH) return resultPage(url) ?? plain.fetch(request, env, ctx);
      if (url.pathname !== "/api/auth/callback") return plain.fetch(request, env, ctx);

      // One sign-in, in the same app, whose provider notes the token that
      // read the user. The token is used once below, then revoked and
      // dropped.
      const held: { token?: string } = {};
      const app = createApp({
        now: deps.now,
        reads: deps.reads,
        provider: (e) => {
          const real = deps.provider(e);
          if (!real) return null;
          return {
            authorizeUrl: (p) => real.authorizeUrl(p),
            exchangeCode: (p) => real.exchangeCode(p),
            async getUser(accessToken) {
              const user = await real.getUser(accessToken);
              held.token = accessToken;
              return user;
            },
            // The app revokes sign-in's token at once; here that waits until
            // the one request below has been sent.
            revokeToken: async () => false,
          };
        },
      });
      const response = await app.fetch(request, env, ctx);
      const token = held.token;
      delete held.token;
      if (token === undefined) return response;
      const signedIn = response.status === 302 && response.headers.get("Location") === `${origin}/#investigations`;
      const result = signedIn ? await probeJobLog(token, fetcher) : null;
      const real = deps.provider(env);
      if (real) ctx.waitUntil(real.revokeToken(token));
      if (result === null) return response;
      // The app's own response, cookies included, with the result page as
      // its destination.
      const headers = new Headers(response.headers);
      headers.set("Location", `${origin}${DIAGNOSTIC_RESULT_PATH}?status=${result.status ?? "none"}`);
      return new Response(null, { status: 302, headers });
    },
  };
}
