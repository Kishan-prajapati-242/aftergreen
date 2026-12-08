// Sign-in with state and PKCE, sessions, expiry and sign-out, against the
// GitHub stand-in. None of this shows that sign-in works with GitHub itself.
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, test } from "vitest";
import { codeChallenge } from "../src/session.ts";
import type { Bindings } from "../src/app.ts";
import { ORIGIN, START, databaseText, harness, metered, newUser, parseSetCookie, sha256Hex } from "./helpers.ts";

const h = harness();
const DB = (env as unknown as Bindings).DB;
const DAY = 24 * 60 * 60 * 1000;

afterAll(() => {
  expect(h.expectNoSecrets()).toBeGreaterThan(40);
});

describe("signed out", () => {
  test("/api/me says signed out, and that sign-in is available", async () => {
    const b = h.browser();
    expect(await b.me()).toEqual({ signedIn: false, signIn: "available" });
  });

  test("without a configured App, /api/me says so and sign-in goes back to the account page", async () => {
    const none = harness({ provider: "none" });
    const b = none.browser();
    expect(await b.me()).toEqual({ signedIn: false, signIn: "not-configured" });
    const r = await b.get("/api/auth/login");
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe(`${ORIGIN}/#account/error/not-configured`);
    expect(r.headers.getSetCookie()).toEqual([]);
  });
});

describe("sign-in", () => {
  test("starts with a fresh state and an S256 challenge of a verifier kept in a short-lived cookie", async () => {
    const b = h.browser();
    const r = await b.get("/api/auth/login");
    expect(r.status).toBe(302);
    const location = new URL(r.headers.get("Location") ?? "");
    expect([...location.searchParams.keys()].sort()).toEqual(["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "state"]);
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback`);
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    const cookies = r.headers.getSetCookie().map(parseSetCookie);
    expect(cookies.map((c) => c.name)).toEqual(["__Host-aftergreen-sign-in"]);
    const [cookie] = cookies;
    expect(Object.fromEntries(cookie.attributes)).toEqual({ "max-age": "600", path: "/", httponly: "", secure: "", samesite: "Lax" });
    // Without a session in this browser, the cookie holds the state and
    // the verifier only.
    expect(cookie.value.split(".").length).toBe(2);
    const [state, verifier] = cookie.value.split(".");
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get("state")).toBe(state);
    expect(location.searchParams.get("code_challenge")).toBe(await codeChallenge(verifier));
    // A second start gives a different state and verifier.
    const again = parseSetCookie((await h.browser().get("/api/auth/login")).headers.getSetCookie()[0]);
    expect(again.value).not.toBe(cookie.value);
  });

  test("starts only from this site's page or an address the user opened: another site's link goes to the account page, with nothing set", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const b = h.browser();
      const r = await b.get("/api/auth/login", { headers: { "Sec-Fetch-Site": site } });
      expect(r.status, site).toBe(302);
      expect(r.headers.get("Location"), site).toBe(`${ORIGIN}/#account`);
      expect(r.headers.getSetCookie(), site).toEqual([]);
    }
    // This site's own link, an address typed or bookmarked, and a browser
    // that does not send Sec-Fetch-Site all start it.
    for (const site of ["same-origin", "none", undefined] as const) {
      const r = await h.browser().get("/api/auth/login", { site });
      expect(new URL(r.headers.get("Location") ?? "").pathname, String(site)).toBe("/login/oauth/authorize");
      expect(r.headers.getSetCookie().map((c) => parseSetCookie(c).name), String(site)).toEqual(["__Host-aftergreen-sign-in"]);
    }
  });

  test("writes nothing to the database before GitHub answers", async () => {
    const before = await databaseText();
    for (let i = 0; i < 5; i++) await h.browser().get("/api/auth/login");
    expect(await databaseText()).toBe(before);
  });

  test("a matching state signs in: one session, found by its token's hash, in a Strict __Host- cookie", async () => {
    const b = h.browser();
    const user = newUser("octo-cat");
    const start = await b.get("/api/auth/login");
    const back = await b.get("", { url: h.github.approve(start.headers.get("Location") ?? "", user) });
    expect(back.status).toBe(302);
    expect(back.headers.get("Location")).toBe(`${ORIGIN}/#investigations`);
    const cookies = back.headers.getSetCookie().map(parseSetCookie);
    // The sign-in cookie is cleared and the session cookie set.
    expect(cookies.map((c) => [c.name, c.attributes.get("max-age")])).toEqual([
      ["__Host-aftergreen-sign-in", "0"],
      ["__Host-aftergreen-session", String(7 * 24 * 60 * 60)],
    ]);
    const session = cookies[1];
    expect(Object.fromEntries(session.attributes)).toEqual({ "max-age": "604800", path: "/", httponly: "", secure: "", samesite: "Strict" });
    expect(session.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // The exchange used the verifier from the cookie and the registered
    // callback address; the stand-in checked it against the challenge.
    const exchange = h.github.exchanges.at(-1);
    expect(exchange?.redirectUri).toBe(`${ORIGIN}/api/auth/callback`);
    const rows = await DB.prepare("SELECT s.token_hash, s.expires_at, s.created_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.github_id = ?1").bind(user.id).all();
    expect(rows.results).toEqual([{ token_hash: await sha256Hex(session.value), expires_at: START + 7 * DAY, created_at: START }]);
    // The token itself, and GitHub's token, are nowhere in the database.
    const text = await databaseText();
    expect(text.includes(session.value)).toBe(false);
    for (const s of h.github.secrets) expect(text.includes(s)).toBe(false);
    const me = await b.me();
    expect(me).toMatchObject({
      signedIn: true,
      user: { githubId: user.id, login: "octo-cat", displayName: "Test octo-cat", createdAt: new Date(START).toISOString() },
      sessionExpiresAt: new Date(START + 7 * DAY).toISOString(),
      investigations: { count: 0, limit: 50 },
    });
    expect(me.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  test("a state that does not match this browser's cookie is refused, and the cookie is cleared", async () => {
    const victim = h.browser();
    const attacker = h.browser();
    const user = newUser();
    // The attacker's own approved callback, opened in the victim's browser.
    const start = await attacker.get("/api/auth/login");
    await victim.get("/api/auth/login");
    const callback = h.github.approve(start.headers.get("Location") ?? "", user);
    const r = await victim.get("", { url: callback });
    expect(r.headers.get("Location")).toBe(`${ORIGIN}/#account/error/expired`);
    expect(victim.jar.has("__Host-aftergreen-session")).toBe(false);
    expect(victim.jar.has("__Host-aftergreen-sign-in")).toBe(false);
    expect((await victim.me()).signedIn).toBe(false);
  });

  test("a callback without a sign-in cookie, state or code, or with a malformed one, is refused before any exchange", async () => {
    const exchanges = h.github.exchanges.length;
    const b = h.browser();
    const start = await b.get("/api/auth/login");
    const good = new URL(h.github.approve(start.headers.get("Location") ?? "", newUser()));
    const variants = [
      (u: URL) => u.searchParams.delete("state"),
      (u: URL) => u.searchParams.delete("code"),
      (u: URL) => u.searchParams.set("code", "x".repeat(257)),
      (u: URL) => u.searchParams.set("code", "a b"),
      (u: URL) => u.searchParams.set("state", `${u.searchParams.get("state")}x`),
    ];
    for (const change of variants) {
      const u = new URL(good);
      change(u);
      const fresh = h.browser();
      fresh.jar.set("__Host-aftergreen-sign-in", b.jar.get("__Host-aftergreen-sign-in") ?? "");
      const r = await fresh.get("", { url: u.toString() });
      expect(r.headers.get("Location")).toBe(`${ORIGIN}/#account/error/expired`);
    }
    const noCookie = await h.browser().get("", { url: good.toString() });
    expect(noCookie.headers.get("Location")).toBe(`${ORIGIN}/#account/error/expired`);
    const kept = b.jar.get("__Host-aftergreen-sign-in") ?? "";
    for (const value of ["not-a-state", `${kept}.not-a-hash`, `${kept}.${"A".repeat(64)}`, `${kept}.${"a".repeat(64)}.${"a".repeat(64)}`, `${kept}.`]) {
      const forged = h.browser();
      forged.jar.set("__Host-aftergreen-sign-in", value);
      expect((await forged.get("", { url: good.toString() })).headers.get("Location"), value).toBe(`${ORIGIN}/#account/error/expired`);
    }
    expect(h.github.exchanges.length).toBe(exchanges);
  });

  test("a verifier that is not the one challenged fails the exchange (PKCE)", async () => {
    const b = h.browser();
    const start = await b.get("/api/auth/login");
    const callback = h.github.approve(start.headers.get("Location") ?? "", newUser());
    const [state] = (b.jar.get("__Host-aftergreen-sign-in") ?? "").split(".");
    b.jar.set("__Host-aftergreen-sign-in", `${state}.${"A".repeat(43)}`);
    const r = await b.get("", { url: callback });
    expect(r.headers.get("Location")).toBe(`${ORIGIN}/#account/error/failed`);
    expect((await b.me()).signedIn).toBe(false);
  });

  test("a code is good once: the same callback again is refused", async () => {
    const b = h.browser();
    const start = await b.get("/api/auth/login");
    const cookie = b.jar.get("__Host-aftergreen-sign-in") ?? "";
    const callback = h.github.approve(start.headers.get("Location") ?? "", newUser());
    expect((await b.get("", { url: callback })).headers.get("Location")).toBe(`${ORIGIN}/#investigations`);
    // Even with the old sign-in cookie put back, the code was used.
    const other = h.browser();
    other.jar.set("__Host-aftergreen-sign-in", cookie);
    expect((await other.get("", { url: callback })).headers.get("Location")).toBe(`${ORIGIN}/#account/error/failed`);
  });

  test("a refusal at GitHub, another error from it, or a failed exchange or user read, signs no one in", async () => {
    const b = h.browser();
    await b.get("/api/auth/login");
    const [state] = (b.jar.get("__Host-aftergreen-sign-in") ?? "").split(".");
    const denied = await b.get("", { url: `${ORIGIN}/api/auth/callback?error=access_denied&error_description=The+user+denied&state=${state}` });
    expect(denied.headers.get("Location")).toBe(`${ORIGIN}/#account/error/denied`);
    // Only access_denied means the user declined.
    for (const error of ["redirect_uri_mismatch", "application_suspended", ""]) {
      const c = h.browser();
      await c.get("/api/auth/login");
      const r = await c.get("", { url: `${ORIGIN}/api/auth/callback?error=${error}&state=${state}` });
      expect(r.headers.get("Location"), error).toBe(`${ORIGIN}/#account/error/failed`);
    }
    for (const failure of ["exchange", "user"] as const) {
      const c = h.browser();
      const start = await c.get("/api/auth/login");
      const callback = h.github.approve(start.headers.get("Location") ?? "", newUser());
      h.github.failNext = failure;
      expect((await c.get("", { url: callback })).headers.get("Location")).toBe(`${ORIGIN}/#account/error/failed`);
      expect((await c.me()).signedIn).toBe(false);
    }
  });

  test("signing in again in the same browser ends the session it had, though GitHub's redirect back does not carry its cookie", async () => {
    const b = h.browser();
    const user = newUser();
    await b.signIn(user);
    const first = b.jar.get("__Host-aftergreen-session") ?? "";
    expect(b.strict.has("__Host-aftergreen-session")).toBe(true);
    // Starting from this site's page sends the Strict session cookie, and
    // the sign-in cookie notes that session's hash.
    const start = await b.get("/api/auth/login", { site: "same-origin" });
    const parts = (b.jar.get("__Host-aftergreen-sign-in") ?? "").split(".");
    expect(parts.length).toBe(3);
    expect(parts[2]).toBe(await sha256Hex(first));
    // The callback, a cross-site navigation, arrives without the session
    // cookie, and the new session still ends the old one.
    const back = await b.get("", { url: h.github.approve(start.headers.get("Location") ?? "", user), site: "cross-site" });
    expect(back.headers.get("Location")).toBe(`${ORIGIN}/#investigations`);
    const second = b.jar.get("__Host-aftergreen-session") ?? "";
    expect(second).not.toBe(first);
    const hashes = (await DB.prepare("SELECT token_hash FROM sessions").all<{ token_hash: string }>()).results.map((r) => r.token_hash);
    expect(hashes).toContain(await sha256Hex(second));
    expect(hashes).not.toContain(await sha256Hex(first));
    const old = h.browser();
    old.jar.set("__Host-aftergreen-session", first);
    expect((await old.me()).signedIn).toBe(false);
  });

  test("a session cookie that is malformed is not noted at sign-in; one that names no session is noted and ends nothing else", async () => {
    const malformed = h.browser();
    malformed.jar.set("__Host-aftergreen-session", "short");
    await malformed.get("/api/auth/login", { site: "same-origin" });
    expect((malformed.jar.get("__Host-aftergreen-sign-in") ?? "").split(".").length).toBe(2);
    const before = (await DB.prepare("SELECT COUNT(*) AS n FROM sessions").first<number>("n")) ?? 0;
    const unknown = h.browser();
    unknown.jar.set("__Host-aftergreen-session", "B".repeat(43));
    await unknown.signIn(newUser());
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM sessions").first<number>("n")).toBe(before + 1);
  });

  test("a database failure while storing the session ends on the account page, signed out", async () => {
    const failing = metered(DB, { fail: "batch" });
    const f = harness({ bindings: { DB: failing.db } });
    const b = f.browser();
    const start = await b.get("/api/auth/login", { site: "same-origin" });
    const back = await b.get("", { url: f.github.approve(start.headers.get("Location") ?? "", newUser()), site: "cross-site" });
    expect(back.status).toBe(302);
    expect(back.headers.get("Location")).toBe(`${ORIGIN}/#account/error/failed`);
    // Only the sign-in cookie's clearing; no session cookie.
    expect(back.headers.getSetCookie().map((c) => [parseSetCookie(c).name, parseSetCookie(c).attributes.get("max-age")])).toEqual([["__Host-aftergreen-sign-in", "0"]]);
    expect(failing.take().queries).toBe(1);
  });

  test("an account keeps at most 10 sessions; the oldest end first", async () => {
    const user = newUser();
    const browsers = [];
    for (let i = 0; i < 12; i++) {
      h.clock.now = START + i * 1000;
      const b = h.browser();
      await b.signIn(user);
      browsers.push(b);
    }
    h.clock.now = START;
    const count = await DB.prepare("SELECT COUNT(*) AS n FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.github_id = ?1").bind(user.id).first<number>("n");
    expect(count).toBe(10);
    expect((await browsers[0].me()).signedIn).toBe(false);
    expect((await browsers[1].me()).signedIn).toBe(false);
    expect((await browsers[2].me()).signedIn).toBe(true);
    expect((await browsers[11].me()).signedIn).toBe(true);
  });

  test("the login and the display name follow GitHub; a changed name is kept once edited", async () => {
    const b = h.browser();
    const user = newUser("first-login");
    await b.signIn({ ...user, name: null });
    expect((await b.me()).user).toMatchObject({ login: "first-login", displayName: "first-login" });
    await b.signIn({ ...user, login: "renamed", name: "Someone" });
    // The login is refreshed; the profile's display name was set at the
    // first sign-in and stays.
    expect((await b.me()).user).toMatchObject({ githubId: user.id, login: "renamed", displayName: "first-login" });
  });
});

describe("sessions", () => {
  test("expire 7 days after sign-in: the session is deleted and its cookie cleared", async () => {
    const b = h.browser();
    await b.signIn(newUser());
    const token = b.jar.get("__Host-aftergreen-session") ?? "";
    h.clock.now = START + 7 * DAY - 1;
    expect((await b.me()).signedIn).toBe(true);
    h.clock.now = START + 7 * DAY;
    const r = await b.get("/api/me");
    expect(await r.json()).toEqual({ signedIn: false, signIn: "available" });
    const cleared = r.headers.getSetCookie().map(parseSetCookie);
    expect(cleared.map((c) => [c.name, c.value, c.attributes.get("max-age")])).toEqual([["__Host-aftergreen-session", "", "0"]]);
    const row = await DB.prepare("SELECT 1 AS x FROM sessions WHERE token_hash = ?1").bind(await sha256Hex(token)).first();
    expect(row).toBeNull();
    // An expired cookie sent again changes nothing and opens nothing.
    const again = h.browser();
    again.jar.set("__Host-aftergreen-session", token);
    expect((await again.get("/api/investigations")).status).toBe(401);
    h.clock.now = START;
  });

  test("an expired session cannot change anything, even with its CSRF token", async () => {
    const b = h.browser();
    await b.signIn(newUser());
    h.clock.now = START + 8 * DAY;
    const r = await b.json("POST", "/api/investigations", { title: "late", runUrl: "https://github.com/o/r/actions/runs/1" });
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ error: { code: "signed-out" } });
    h.clock.now = START;
  });

  test("a cookie that names no session, or is malformed, is cleared", async () => {
    for (const value of ["A".repeat(43), "short", "x".repeat(400)]) {
      const b = h.browser();
      b.jar.set("__Host-aftergreen-session", value);
      const r = await b.get("/api/me");
      expect(await r.json()).toEqual({ signedIn: false, signIn: "available" });
      expect(r.headers.getSetCookie().map((c) => parseSetCookie(c).attributes.get("max-age"))).toEqual(["0"]);
    }
  });

  test("a session cookie without the __Host- prefix is not read", async () => {
    const b = h.browser();
    await b.signIn(newUser());
    const token = b.jar.get("__Host-aftergreen-session") ?? "";
    const plain = h.browser();
    plain.jar.set("aftergreen-session", token);
    expect((await plain.me()).signedIn).toBe(false);
  });

  test("signing out deletes the session and clears the cookie", async () => {
    const b = h.browser();
    await b.signIn(newUser());
    const token = b.jar.get("__Host-aftergreen-session") ?? "";
    const r = await b.request("POST", "/api/auth/logout");
    expect(r.status).toBe(204);
    expect(r.headers.getSetCookie().map((c) => parseSetCookie(c).attributes.get("max-age"))).toEqual(["0"]);
    expect(await DB.prepare("SELECT 1 FROM sessions WHERE token_hash = ?1").bind(await sha256Hex(token)).first()).toBeNull();
    const replay = h.browser();
    replay.jar.set("__Host-aftergreen-session", token);
    expect((await replay.me()).signedIn).toBe(false);
  });
});

describe("configuration", () => {
  test("a request under another host than APP_ORIGIN is refused", async () => {
    const b = h.browser();
    const r = await b.get("", { url: "https://other.test/api/me" });
    expect(r.status).toBe(421);
    expect(await r.json()).toMatchObject({ error: { code: "wrong-origin" } });
  });

  test("a malformed APP_ORIGIN fails closed", async () => {
    for (const origin of ["", "https://aftergreen.test/", "https://aftergreen.test/app", "http://aftergreen.test", "ftp://aftergreen.test", "https://user@aftergreen.test"]) {
      const m = harness({ bindings: { APP_ORIGIN: origin } });
      const r = await m.browser().get("/api/me");
      expect(r.status, origin).toBe(500);
      expect(await r.json()).toMatchObject({ error: { code: "misconfigured" } });
      expect((await m.browser().get("/api/auth/login")).status).toBe(500);
    }
  });

  test("every response carries the security headers and no CORS header", async () => {
    const b = h.browser();
    await b.signIn(newUser());
    const responses = [await b.get("/api/me"), await b.get("/api/nope"), await b.request("OPTIONS", "/api/investigations", { headers: { "Access-Control-Request-Method": "POST" } }), await b.get("/elsewhere")];
    for (const r of responses) {
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(r.headers.get("Content-Security-Policy")).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      expect(r.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect([...r.headers.keys()].filter((k) => k.startsWith("access-control-"))).toEqual([]);
    }
    expect(responses.map((r) => r.status)).toEqual([200, 404, 404, 404]);
  });
});
