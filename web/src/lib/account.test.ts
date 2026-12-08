import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { FAILURES, READ_MESSAGES, SIGN_IN_MESSAGES, authorizeLogPath, authorizeRunPath, parseHostedRoute, request, requestLog, routeHash, type HostedRoute } from "./account.ts";
import { ERROR_CODES, LIMITS, LOG_HEADERS, READ_ERRORS, SIGN_IN_ERRORS } from "../../../contracts/ts/account-api-v0.ts";

const ID = "AbCdEfGhIjKlMnOpQrSt_-";

test("hosted routes: each form, the same address back, and the welcome page for anything else", () => {
  const routes: [string, HostedRoute][] = [
    ["", { page: "welcome" }],
    ["#account", { page: "account", error: null }],
    ["#account/error/denied", { page: "account", error: "denied" }],
    ["#investigations", { page: "investigations" }],
    [`#investigations/${ID}`, { page: "investigation", id: ID, error: null }],
    [`#investigations/${ID}/github/expired`, { page: "investigation", id: ID, error: "expired" }],
    [`#investigations/${ID}/github/job-not-failed`, { page: "investigation", id: ID, error: "job-not-failed" }],
    [`#investigations/${ID}/run/receive`, { page: "run-receive", id: ID }],
    [`#investigations/${ID}/jobs/42/log/receive`, { page: "log-receive", id: ID, jobId: 42 }],
  ];
  for (const [hash, route] of routes) {
    assert.deepEqual(parseHostedRoute(hash), route, hash);
    assert.equal(routeHash(route), hash.replace(/^#/, ""), hash);
  }
  for (const hash of [
    "#",
    "#account/",
    "#account/error/",
    "#account/error/other",
    "#account/error/denied/x",
    "#investigations/",
    "#investigations/short",
    `#investigations/${ID}x`,
    "#investigations/AbCdEfGhIjKlMnOpQrSt%2F",
    `#investigations/${ID}/x`,
    `#investigations/${ID}/github/`,
    `#investigations/${ID}/github/other`,
    `#investigations/${ID}/run/receive/`,
    `#investigations/${ID}/jobs/0/log/receive`,
    `#investigations/${ID}/jobs/042/log/receive`,
    `#investigations/${ID}/jobs/${"9".repeat(17)}/log/receive`,
    `#investigations/${ID}/jobs/${"9".repeat(16)}/log/receive`,
    `#investigations/${ID}/jobs/42/log`,
    "#demo/case-a/1",
    "#ask",
    "#imported",
  ]) {
    assert.deepEqual(parseHostedRoute(hash), { page: "welcome" }, hash);
  }
});

test("a read from GitHub starts at this site's own API", () => {
  assert.equal(authorizeRunPath(ID), `/api/investigations/${ID}/run/authorize`);
  assert.equal(authorizeLogPath(ID, 42), `/api/investigations/${ID}/jobs/42/log/authorize`);
});

test("every failure, sign-in error and read error has fixed text", () => {
  for (const code of [...ERROR_CODES, "network", "unexpected"] as const) assert.ok(FAILURES[code].length > 10, code);
  for (const code of SIGN_IN_ERRORS) assert.ok(SIGN_IN_MESSAGES[code].length > 10, code);
  for (const code of READ_ERRORS) assert.ok(READ_MESSAGES[code].length > 10, code);
});

type Call = { input: unknown; init: RequestInit };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
function answer(...responses: (Response | Error)[]): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: unknown, init: RequestInit) => {
    calls.push({ input, init });
    const next = responses.shift();
    if (!next || next instanceof Error) throw next ?? new Error("no answer");
    return next;
  }) as typeof fetch;
  return calls;
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

test("a read: this origin's path, same-origin cookies, no redirect, no CSRF header, no body", async () => {
  const calls = answer(json({ signedIn: false, signIn: "available" }));
  assert.deepEqual(await request("GET", "/api/me"), { ok: true, data: { signedIn: false, signIn: "available" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, "/api/me");
  assert.deepEqual(calls[0].init, { method: "GET", headers: { Accept: "application/json" }, body: undefined, credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" });
});

test("a change: the CSRF token in its header and the body as JSON", async () => {
  const calls = answer(new Response(null, { status: 204 }));
  assert.deepEqual(await request("POST", "/api/investigations", { csrf: "t".repeat(43), body: { title: "a", runUrl: "b" } }), { ok: true, data: undefined });
  assert.deepEqual(calls[0].init.headers, { Accept: "application/json", "X-Aftergreen-CSRF": "t".repeat(43), "Content-Type": "application/json" });
  assert.equal(calls[0].init.body, '{"title":"a","runUrl":"b"}');
});

test("failures: the server's code if it is one the contract defines, otherwise a fixed one", async () => {
  answer(json({ error: { code: "csrf", message: "x" } }, 403));
  assert.deepEqual(await request("DELETE", "/api/investigations/x"), { ok: false, status: 403, code: "csrf" });
  answer(json({ error: { code: "<script>", message: "x" } }, 400));
  assert.deepEqual(await request("GET", "/api/me"), { ok: false, status: 400, code: "unexpected" });
  answer(new Response("<html>gateway</html>", { status: 502 }));
  assert.deepEqual(await request("GET", "/api/me"), { ok: false, status: 502, code: "unexpected" });
  answer(new TypeError("Failed to fetch"));
  assert.deepEqual(await request("GET", "/api/me"), { ok: false, status: 0, code: "network" });
});

test("a rate limit's time to try again is kept only when it is a time", async () => {
  answer(json({ error: { code: "github-rate-limited", message: "x", retryAt: "2026-12-07T10:00:00.000Z" } }, 429));
  assert.deepEqual(await request("POST", "/api/investigations/x/run"), { ok: false, status: 429, code: "github-rate-limited", retryAt: "2026-12-07T10:00:00.000Z" });
  answer(json({ error: { code: "github-rate-limited", message: "x", retryAt: "soon" } }, 429));
  assert.deepEqual(await request("POST", "/api/investigations/x/run"), { ok: false, status: 429, code: "github-rate-limited" });
  answer(json({ error: { code: "github-unavailable", message: "x", retryAt: "2026-12-07T10:00:00.000Z" } }, 503));
  assert.deepEqual(await request("POST", "/api/investigations/x/run"), { ok: false, status: 503, code: "github-unavailable" });
});

const SHA = "ab".repeat(32);
function logAnswer(body: Uint8Array, headers: Record<string, string> = {}, contentType = "application/octet-stream") {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      [LOG_HEADERS.bytes]: String(body.byteLength),
      [LOG_HEADERS.sha256]: SHA,
      [LOG_HEADERS.extent]: "complete",
      [LOG_HEADERS.declaredBytes]: String(body.byteLength),
      [LOG_HEADERS.host]: "logs.example.test",
      [LOG_HEADERS.receivedAt]: "2026-12-07T10:00:00.000Z",
      [LOG_HEADERS.job]: "42",
      [LOG_HEADERS.tokenRevoked]: "yes",
      ...headers,
    },
  });
}

test("a log: POST with the CSRF token, the bytes back, and what the headers say of them", async () => {
  const body = new TextEncoder().encode("line one\nline two\n");
  const calls = answer(logAnswer(body));
  const r = await requestLog(`/api/investigations/${ID}/jobs/42/log`, "t".repeat(43));
  assert.equal(calls[0].input, `/api/investigations/${ID}/jobs/42/log`);
  assert.deepEqual(calls[0].init, {
    method: "POST",
    headers: { Accept: "application/octet-stream", "X-Aftergreen-CSRF": "t".repeat(43) },
    body: undefined,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
  });
  assert.ok(r.ok);
  assert.deepEqual([...r.data.bytes], [...body]);
  assert.deepEqual({ ...r.data, bytes: null }, {
    bytes: null,
    sha256: SHA,
    extent: "complete",
    declaredBytes: body.byteLength,
    host: "logs.example.test",
    receivedAt: "2026-12-07T10:00:00.000Z",
    jobId: 42,
    tokenRevoked: true,
  });
  answer(logAnswer(body, { [LOG_HEADERS.declaredBytes]: "none", [LOG_HEADERS.extent]: "partial", [LOG_HEADERS.tokenRevoked]: "no" }));
  const partial = await requestLog(`/api/investigations/${ID}/jobs/42/log`, "t");
  assert.ok(partial.ok);
  assert.equal(partial.data.declaredBytes, null);
  assert.equal(partial.data.extent, "partial");
  assert.equal(partial.data.tokenRevoked, false);
  // A prefix is exactly the limit, of a log declared longer or not at all.
  const limit = new Uint8Array(LIMITS.logBytesMax);
  for (const declaredBytes of [String(LIMITS.logBytesMax + 1), "none"]) {
    answer(logAnswer(limit, { [LOG_HEADERS.extent]: "prefix", [LOG_HEADERS.declaredBytes]: declaredBytes }));
    const prefix = await requestLog(`/api/investigations/${ID}/jobs/42/log`, "t");
    assert.ok(prefix.ok, declaredBytes);
    assert.equal(prefix.data.extent, "prefix");
  }
});

test("a log whose headers do not describe its body is refused", async () => {
  const body = new TextEncoder().encode("abc");
  const bad: [Record<string, string>, string?][] = [
    [{ [LOG_HEADERS.bytes]: "4" }],
    [{ [LOG_HEADERS.sha256]: "AB".repeat(32) }],
    [{ [LOG_HEADERS.sha256]: "ab" }],
    [{ [LOG_HEADERS.extent]: "whole" }],
    [{ [LOG_HEADERS.declaredBytes]: "-1" }],
    [{ [LOG_HEADERS.host]: "logs.example.test/x" }],
    [{ [LOG_HEADERS.receivedAt]: "yesterday" }],
    [{ [LOG_HEADERS.job]: "0" }],
    [{ [LOG_HEADERS.job]: "x" }],
    [{}, "text/html"],
    // Complete only when every declared byte arrived.
    [{ [LOG_HEADERS.declaredBytes]: "none" }],
    [{ [LOG_HEADERS.declaredBytes]: "4" }],
    [{ [LOG_HEADERS.declaredBytes]: "2" }],
    // A prefix only of exactly the limit.
    [{ [LOG_HEADERS.extent]: "prefix" }],
    [{ [LOG_HEADERS.tokenRevoked]: "" }],
    [{ [LOG_HEADERS.tokenRevoked]: "true" }],
  ];
  for (const [headers, type] of bad) {
    answer(logAnswer(body, headers, type));
    assert.deepEqual(await requestLog(`/api/investigations/${ID}/jobs/42/log`, "t"), { ok: false, status: 200, code: "unexpected" }, JSON.stringify(headers));
  }
  answer(json({ error: { code: "no-pending-read", message: "x" } }, 409));
  assert.deepEqual(await requestLog(`/api/investigations/${ID}/jobs/42/log`, "t"), { ok: false, status: 409, code: "no-pending-read" });
  answer(new TypeError("Failed to fetch"));
  assert.deepEqual(await requestLog(`/api/investigations/${ID}/jobs/42/log`, "t"), { ok: false, status: 0, code: "network" });
});
