// The job-log diagnostic (src/log-diagnostic.ts) and the build that ships without
// it. GitHub is replaced throughout: sign-in by the stand-in or a fake fetch,
// the job-log request by a recording fake. Nothing here talks to GitHub, so
// nothing here shows what GitHub answers; that is the manual run in
// worker/README.md ("The job-log diagnostic").
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, describe, expect, test, vi } from "vitest";
import worker from "../src/index.ts";
import type { Bindings } from "../src/app.ts";
import { gitHubReads } from "../src/actions.ts";
import { API_VERSION } from "../src/github.ts";
import { DIAGNOSTIC_JOB, DIAGNOSTIC_LOGS_URL, DIAGNOSTIC_RESULT_PATH, DIAGNOSTIC_USER_AGENT, logDiagnosticWorker, outcomeOf, probeJobLog } from "../src/log-diagnostic.ts";
import { metered, newUser, parseSetCookie, START } from "./helpers.ts";
import { MockGitHub } from "./mock-github.ts";
import type { GitHubUser } from "../src/provider.ts";

declare const AFTERGREEN_LOG_DIAGNOSTIC: boolean;

const LOCAL = "http://localhost:8787";
// What a real answer would carry and must never be read: the signed address
// of the log file and the log itself.
const LOCATION_SENTINEL = "https://signed-log-address.invalid/sentinel-location";
const BODY_SENTINEL = "sentinel-log-line-that-must-not-be-read";

afterEach(() => {
  vi.restoreAllMocks();
});

// A job-log answer that records which of its properties were touched and
// whether its body was read or cancelled.
function logAnswer(status: number) {
  const touched: string[] = [];
  const state = { pulls: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls++;
        controller.enqueue(new TextEncoder().encode(BODY_SENTINEL));
        controller.close();
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const real = new Response(body, { status, headers: { Location: LOCATION_SENTINEL, "Content-Type": "text/plain" } });
  const answer = new Proxy(real, {
    get(target, property) {
      touched.push(String(property));
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { answer, touched, state };
}

type Call = { url: string; init: RequestInit };

function recorder(next: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return next();
  };
  return { calls, fetcher };
}

type Seen = { request: string; status: number; headers: [string, string][]; body: string };

// The diagnostic Worker with the GitHub stand-in, and one browser that keeps
// cookies for one origin (no Strict cookie on a cross-site request).
// With realFetch, the diagnostic keeps its own default fetcher, the one
// `npm run diagnostic` uses, and the test replaces the global fetch instead.
function site(options: { appOrigin?: string; answer?: () => Response | Promise<Response>; db?: D1Database; realFetch?: boolean } = {}) {
  const origin = options.appOrigin ?? LOCAL;
  const github = new MockGitHub();
  const log = recorder(options.answer ?? (() => logAnswer(302).answer));
  const deps = { provider: () => github, reads: gitHubReads(async () => new Response(null, { status: 599 })), now: () => START };
  const handler = options.realFetch ? logDiagnosticWorker(deps) : logDiagnosticWorker(deps, log.fetcher);
  const bindings: Bindings = { ...(env as unknown as Bindings), APP_ORIGIN: origin, ...(options.db ? { DB: options.db } : {}) };
  const seen: Seen[] = [];
  const jar = new Map<string, string>();
  const strict = new Set<string>();

  async function get(url: string, site?: "same-origin" | "cross-site" | "none", method = "GET"): Promise<Response> {
    const headers = new Headers();
    if (site) headers.set("Sec-Fetch-Site", site);
    const sent = [...jar].filter(([k]) => !(site === "cross-site" && strict.has(k)));
    if (sent.length) headers.set("Cookie", sent.map(([k, v]) => `${k}=${v}`).join("; "));
    const ctx = createExecutionContext();
    const response = await handler.fetch(new Request(url, { method, headers, redirect: "manual" }), bindings, ctx);
    await waitOnExecutionContext(ctx);
    seen.push({ request: `${method} ${new URL(url).pathname}`, status: response.status, headers: [...response.headers], body: await response.clone().text() });
    for (const h of response.headers.getSetCookie()) {
      const c = parseSetCookie(h);
      if (c.attributes.get("max-age") === "0" || c.value === "") {
        jar.delete(c.name);
        strict.delete(c.name);
      } else {
        jar.set(c.name, c.value);
        if (c.attributes.get("samesite")?.toLowerCase() === "strict") strict.add(c.name);
      }
    }
    return response;
  }

  // From this site's link to the stand-in's page, approved, and back to the
  // callback by a navigation that page started.
  async function signIn(user: GitHubUser): Promise<Response> {
    const start = await get(`${origin}/api/auth/login`, "same-origin");
    expect(start.status).toBe(302);
    return get(github.approve(start.headers.get("Location") ?? "", user), "cross-site");
  }

  // The GitHub token, the one-time code and the App's client secret are in
  // no response; neither is anything from the job-log answer.
  function expectNothingLeaked() {
    const secrets = [String(bindings.GITHUB_CLIENT_SECRET), ...github.secrets.filter((s) => !github.exchanges.some((e) => e.codeVerifier === s)), LOCATION_SENTINEL, BODY_SENTINEL];
    for (const r of seen) {
      for (const s of secrets) {
        expect(r.body.includes(s), `${r.request}: a secret in the body`).toBe(false);
        for (const [name, value] of r.headers) expect(value.includes(s), `${r.request}: a secret in ${name}`).toBe(false);
      }
    }
  }

  return { github, log, get, signIn, seen, expectNothingLeaked, origin };
}

const token = (github: MockGitHub) => github.secrets.find((s) => s.startsWith("ghu_")) ?? "";

describe("the shipped entry point (src/index.ts) holds no diagnostic", () => {
  test("the build flag is false here, as wrangler.jsonc defines it, and the Worker is the app itself", () => {
    expect(AFTERGREEN_LOG_DIAGNOSTIC).toBe(false);
    expect(worker).toBeInstanceOf(Hono);
  });

  test("on a loopback origin, a whole sign-in with the real provider sends only the sign-in requests and the token's revocation, and there is no result page", async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: `ghu_${"Q7r8".repeat(9)}`, token_type: "bearer", scope: "" });
      if (url === "https://api.github.com/user") return Response.json({ id: 4242, login: "octo-local", name: null });
      if (url === "https://api.github.com/applications/Iv23liTestOnly00000/token" && init?.method === "DELETE") return new Response(null, { status: 204 });
      throw new Error("an unexpected request");
    });
    const bindings = { ...env, APP_ORIGIN: LOCAL };
    const send = async (request: Request) => {
      const ctx = createExecutionContext();
      const r = await worker.fetch(request, bindings, ctx);
      await waitOnExecutionContext(ctx);
      return r;
    };
    const start = await send(new Request(`${LOCAL}/api/auth/login`, { headers: { "Sec-Fetch-Site": "same-origin" }, redirect: "manual" }));
    expect(start.status).toBe(302);
    const authorize = new URL(start.headers.get("Location") ?? "");
    expect(authorize.origin + authorize.pathname).toBe("https://github.com/login/oauth/authorize");
    const cookie = start.headers
      .getSetCookie()
      .map((h) => parseSetCookie(h))
      .find((c) => c.name === "__Host-aftergreen-sign-in");
    const state = authorize.searchParams.get("state") ?? "";
    const back = await send(
      new Request(`${LOCAL}/api/auth/callback?code=0123456789abcdef0123&state=${state}`, {
        headers: { Cookie: `${cookie?.name}=${cookie?.value}`, "Sec-Fetch-Site": "cross-site" },
        redirect: "manual",
      }),
    );
    expect(back.status).toBe(302);
    expect(back.headers.get("Location")).toBe(`${LOCAL}/#investigations`);
    expect(back.headers.getSetCookie().some((h) => h.startsWith("__Host-aftergreen-session=") && !h.startsWith("__Host-aftergreen-session=;"))).toBe(true);
    expect(urls).toEqual(["https://github.com/login/oauth/access_token", "https://api.github.com/user", "https://api.github.com/applications/Iv23liTestOnly00000/token"]);

    const result = await send(new Request(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=302`));
    expect(result.status).toBe(404);
    expect(await result.json()).toEqual({ error: { code: "not-found", message: "Not found." } });
    expect(urls).toHaveLength(3);
  });
});

describe("the diagnostic, on a loopback origin", () => {
  test("after a completed sign-in: one request with that sign-in's token to the fixed endpoint, its status only, then the result page", async () => {
    const answer = logAnswer(302);
    const s = site({ answer: () => answer.answer });
    const user = newUser();
    const back = await s.signIn(user);

    expect(back.status).toBe(302);
    expect(back.headers.get("Location")).toBe(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=302`);
    const cookies = back.headers.getSetCookie().map((h) => parseSetCookie(h));
    expect(cookies.find((c) => c.name === "__Host-aftergreen-session")?.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookies.find((c) => c.name === "__Host-aftergreen-sign-in")?.attributes.get("max-age")).toBe("0");

    expect(s.log.calls).toHaveLength(1);
    const [call] = s.log.calls;
    expect(call.url).toBe(DIAGNOSTIC_LOGS_URL);
    expect(call.url).toBe("https://api.github.com/repos/microsoft/playwright/actions/jobs/145490228608/logs");
    expect(call.init.method).toBe("GET");
    expect(call.init.redirect).toBe("manual");
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    expect(call.init.body).toBeUndefined();
    expect(call.init.headers).toEqual({
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token(s.github)}`,
      "X-GitHub-Api-Version": API_VERSION,
      "User-Agent": DIAGNOSTIC_USER_AGENT,
    });
    expect(token(s.github)).toMatch(/^ghu_/);
    // The token is revoked once, after that request: not before it, as the
    // app's own sign-in would.
    expect(s.github.revoked).toEqual([token(s.github)]);
    // Only its status, and its body cancelled unread: never its headers.
    expect(new Set(answer.touched.filter((p) => p !== "then"))).toEqual(new Set(["status", "body"]));
    expect(answer.touched).not.toContain("headers");
    expect(answer.state).toEqual({ pulls: 0, cancelled: true });

    const page = await s.get(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=302`);
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(page.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain('<dd id="status">302</dd>');
    expect(html).toContain('<dd id="outcome">accessible</dd>');
    expect(html).toContain('<a href="/#investigations">');

    // The sign-in itself is the app's: the session works.
    const me = await s.get(`${LOCAL}/api/me`, "same-origin");
    expect(await me.json()).toMatchObject({ signedIn: true, user: { login: user.login } });
    expect(s.log.calls).toHaveLength(1);
    s.expectNothingLeaked();
  });

  test("the default fetcher, which npm run diagnostic uses, sends the same single request through the global fetch", async () => {
    const answer = logAnswer(302);
    const calls: { input: unknown; init: RequestInit | undefined }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      if (input === DIAGNOSTIC_LOGS_URL) return answer.answer;
      throw new Error("an unexpected request");
    });
    const s = site({ realFetch: true });
    const back = await s.signIn(newUser());
    expect(back.headers.get("Location")).toBe(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=302`);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call.input).toBe(DIAGNOSTIC_LOGS_URL);
    expect(call.init?.method).toBe("GET");
    expect(call.init?.redirect).toBe("manual");
    expect(call.init?.signal).toBeInstanceOf(AbortSignal);
    expect(call.init?.headers).toEqual({
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token(s.github)}`,
      "X-GitHub-Api-Version": API_VERSION,
      "User-Agent": DIAGNOSTIC_USER_AGENT,
    });
    expect(new Set(answer.touched.filter((p) => p !== "then"))).toEqual(new Set(["status", "body"]));
    expect(answer.state).toEqual({ pulls: 0, cancelled: true });
    expect(s.log.calls).toHaveLength(0);
    s.expectNothingLeaked();
  });

  test("the job the page names is the job the request asks for", () => {
    expect(DIAGNOSTIC_LOGS_URL).toBe(`https://api.github.com/repos/${DIAGNOSTIC_JOB.owner}/${DIAGNOSTIC_JOB.repo}/actions/jobs/${DIAGNOSTIC_JOB.jobId}/logs`);
  });

  test("a refusal, another status and no answer are each shown by their status", async () => {
    const refused = site({ answer: () => logAnswer(403).answer });
    expect((await refused.signIn(newUser())).headers.get("Location")).toBe(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=403`);
    expect(await (await refused.get(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=403`)).text()).toContain('<dd id="outcome">refused</dd>');

    const gone = site({ answer: () => logAnswer(410).answer });
    expect((await gone.signIn(newUser())).headers.get("Location")).toBe(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=410`);
    expect(await (await gone.get(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=410`)).text()).toContain('<dd id="outcome">unavailable</dd>');

    const silent = site({
      answer: () => {
        throw new TypeError("network down");
      },
    });
    expect((await silent.signIn(newUser())).headers.get("Location")).toBe(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=none`);
    const html = await (await silent.get(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=none`)).text();
    expect(html).toContain('<dd id="status">none (no answer)</dd>');
    expect(html).toContain('<dd id="outcome">unavailable</dd>');
    for (const s of [refused, gone, silent]) {
      expect(s.log.calls).toHaveLength(1);
      s.expectNothingLeaked();
    }
  });

  test("the status decides the outcome; a timeout or network failure is no status", async () => {
    const table: [number | null, string][] = [
      [200, "accessible"],
      [302, "accessible"],
      [301, "unavailable"],
      [401, "refused"],
      [403, "refused"],
      [404, "unavailable"],
      [410, "unavailable"],
      [429, "unavailable"],
      [500, "unavailable"],
      [503, "unavailable"],
      [null, "unavailable"],
    ];
    for (const [status, outcome] of table) expect(outcomeOf(status), String(status)).toBe(outcome);
    for (const status of [200, 302, 401, 403, 404, 410, 429, 500]) {
      const a = logAnswer(status);
      expect(await probeJobLog("ghu_x", async () => a.answer)).toEqual({ status, outcome: outcomeOf(status) });
      expect(a.state.pulls).toBe(0);
      expect(new Set(a.touched.filter((p) => p !== "then"))).toEqual(new Set(["status", "body"]));
    }
    const timeout = async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    expect(await probeJobLog("ghu_x", timeout)).toEqual({ status: null, outcome: "unavailable" });
  });

  test("a sign-in that does not complete sends nothing", async () => {
    const exchange = site();
    exchange.github.failNext = "exchange";
    expect((await exchange.signIn(newUser())).headers.get("Location")).toBe(`${LOCAL}/#account/error/failed`);

    const user = site();
    user.github.failNext = "user";
    expect((await user.signIn(newUser())).headers.get("Location")).toBe(`${LOCAL}/#account/error/failed`);

    const { db } = metered((env as unknown as Bindings).DB, { fail: "batch" });
    const store = site({ db });
    expect((await store.signIn(newUser())).headers.get("Location")).toBe(`${LOCAL}/#account/error/failed`);

    const declined = site();
    expect((await declined.get(`${LOCAL}/api/auth/callback?error=access_denied`, "cross-site")).headers.get("Location")).toBe(`${LOCAL}/#account/error/denied`);

    const stale = site();
    await stale.get(`${LOCAL}/api/auth/login`, "same-origin");
    expect((await stale.get(`${LOCAL}/api/auth/callback?code=abc&state=not-the-state`, "cross-site")).headers.get("Location")).toBe(`${LOCAL}/#account/error/expired`);

    for (const s of [exchange, user, store, declined, stale]) expect(s.log.calls).toHaveLength(0);
  });

  test("the result page shows only a well-formed status, and only for GET", async () => {
    const s = site();
    for (const query of ["", "?status=", "?status=abc", "?status=9999", "?status=600", "?status=099", "?status=302&status=403", "?status=302&outcome=refused", "?outcome=accessible", "?status=%3Cb%3E", "?STATUS=302"]) {
      const r = await s.get(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}${query}`);
      expect(r.status, query).toBe(404);
      expect(r.headers.get("Content-Type"), query).toContain("application/json");
    }
    for (const status of ["none", "0", "302", "403", "404", "599"]) expect((await s.get(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=${status}`)).status, status).toBe(200);
    expect((await s.get(`${LOCAL}${DIAGNOSTIC_RESULT_PATH}?status=302`, "same-origin", "HEAD")).status).not.toBe(200);
    expect(s.log.calls).toHaveLength(0);
  });
});

describe("the diagnostic stays out of the way when the Worker is not local", () => {
  test("with an https APP_ORIGIN, a sign-in sends nothing and ends as usual, and there is no result page", async () => {
    const s = site({ appOrigin: "https://aftergreen.test" });
    const back = await s.signIn(newUser());
    expect(back.headers.get("Location")).toBe("https://aftergreen.test/#investigations");
    expect((await s.get(`https://aftergreen.test${DIAGNOSTIC_RESULT_PATH}?status=302`)).status).toBe(404);
    expect(s.log.calls).toHaveLength(0);
  });

  test("a request under another host than the loopback APP_ORIGIN reaches only the app, which refuses it", async () => {
    const s = site();
    expect((await s.get(`http://127.0.0.1:8787${DIAGNOSTIC_RESULT_PATH}?status=302`)).status).toBe(421);
    expect((await s.get("http://127.0.0.1:8787/api/auth/callback?code=abc&state=def", "cross-site")).status).toBe(421);
    expect(s.log.calls).toHaveLength(0);
  });
});
