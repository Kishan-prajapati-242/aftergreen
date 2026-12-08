// A test harness: the app with a GitHub stand-in and a clock the test
// moves, and "browsers" that keep cookies the way a browser would for this
// one origin, SameSite=Strict included. Every response is recorded, so that a
// test file can check that no secret appeared where it must not.
//
// The stand-in is the provider-level MockGitHub, or with provider "network"
// the real provider and the real reads (src/github.ts, src/actions.ts)
// talking to FakeGitHub at the network.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { gitHubReads } from "../src/actions.ts";
import { createApp, type Bindings, type Dependencies } from "../src/app.ts";
import { gitHubProvider } from "../src/github.ts";
import type { GitHubUser } from "../src/provider.ts";
import { FakeGitHub } from "./fake-github.ts";
import { MockGitHub } from "./mock-github.ts";

export const ORIGIN = "https://aftergreen.test";
export const START = Date.UTC(2026, 11, 4, 12, 0, 0);

export type Seen = { request: string; status: number; headers: [string, string][]; body: string };

export type SetCookie = { name: string; value: string; attributes: Map<string, string> };

export function parseSetCookie(header: string): SetCookie {
  const [pair, ...rest] = header.split(";").map((s) => s.trim());
  const at = pair.indexOf("=");
  const attributes = new Map<string, string>();
  for (const a of rest) {
    const eq = a.indexOf("=");
    attributes.set((eq < 0 ? a : a.slice(0, eq)).toLowerCase(), eq < 0 ? "" : a.slice(eq + 1));
  }
  return { name: pair.slice(0, at), value: pair.slice(at + 1), attributes };
}

export function harness(options: { provider?: "mock" | "none" | "network"; bindings?: Partial<Bindings> } = {}) {
  const github = new MockGitHub();
  const clock = { now: START };
  const bindings = { ...(env as unknown as Bindings), ...options.bindings };
  const network = new FakeGitHub(String(bindings.GITHUB_CLIENT_ID), String(bindings.GITHUB_CLIENT_SECRET));
  const provider = options.provider === "none" ? () => null : options.provider === "network" ? (e: Bindings) => gitHubProvider(e, network.fetch) : () => github;
  // The routes read deps when a request arrives, so a test can change
  // tokenHoldMs and set it back.
  const deps: Dependencies = { provider, reads: gitHubReads(network.fetch), now: () => clock.now };
  const app = createApp(deps);
  // Whoever answers the authorize page.
  const approver = options.provider === "network" ? network : github;
  const seen: Seen[] = [];
  // Session tokens, as they appear in Set-Cookie headers.
  const sessionTokens: string[] = [];

  async function send(request: Request): Promise<Response> {
    const ctx = createExecutionContext();
    const response = await app.fetch(request, bindings, ctx);
    await waitOnExecutionContext(ctx);
    // As text, however it is sent: a log is application/octet-stream.
    const body = new TextDecoder().decode(await response.clone().arrayBuffer());
    seen.push({ request: `${request.method} ${new URL(request.url).pathname}`, status: response.status, headers: [...response.headers], body });
    for (const h of response.headers.getSetCookie()) {
      const c = parseSetCookie(h);
      if (c.name === "__Host-aftergreen-session" && c.value) sessionTokens.push(c.value);
    }
    return response;
  }

  class Browser {
    readonly jar = new Map<string, string>();
    // The cookies in the jar that were set SameSite=Strict.
    readonly strict = new Set<string>();
    csrf = "";

    // site: what a current browser says about who started the request, in
    // Sec-Fetch-Site. A cross-site request does not carry Strict cookies.
    // Without it, the request is sent as an older browser would: every
    // cookie, no Sec-Fetch-Site.
    async request(
      method: string,
      path: string,
      init: { body?: string; headers?: Record<string, string>; origin?: string | null; csrf?: string | null; url?: string; site?: "same-origin" | "cross-site" | "none" } = {},
    ): Promise<Response> {
      const headers = new Headers(init.headers);
      if (init.site !== undefined) headers.set("Sec-Fetch-Site", init.site);
      const sent = [...this.jar].filter(([k]) => !(init.site === "cross-site" && this.strict.has(k)));
      if (sent.length) headers.set("Cookie", sent.map(([k, v]) => `${k}=${v}`).join("; "));
      if (method !== "GET" && method !== "HEAD") {
        const origin = init.origin === undefined ? ORIGIN : init.origin;
        if (origin !== null) headers.set("Origin", origin);
        const csrf = init.csrf === undefined ? this.csrf : init.csrf;
        if (csrf !== null) headers.set("X-Aftergreen-CSRF", csrf);
        if (init.body !== undefined && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
      }
      const response = await send(new Request(init.url ?? `${ORIGIN}${path}`, { method, headers, body: init.body, redirect: "manual" }));
      for (const h of response.headers.getSetCookie()) {
        const c = parseSetCookie(h);
        if (c.attributes.get("max-age") === "0" || c.value === "") {
          this.jar.delete(c.name);
          this.strict.delete(c.name);
        } else {
          this.jar.set(c.name, c.value);
          if (c.attributes.get("samesite")?.toLowerCase() === "strict") this.strict.add(c.name);
          else this.strict.delete(c.name);
        }
      }
      return response;
    }

    get(path: string, init?: { headers?: Record<string, string>; url?: string; site?: "same-origin" | "cross-site" | "none" }) {
      return this.request("GET", path, init);
    }

    json(method: string, path: string, body: unknown, init: { origin?: string | null; csrf?: string | null; headers?: Record<string, string> } = {}) {
      return this.request(method, path, { ...init, body: typeof body === "string" ? body : JSON.stringify(body) });
    }

    async me() {
      const r = await this.get("/api/me");
      expect(r.status).toBe(200);
      return (await r.json()) as Record<string, unknown> & { signedIn: boolean; csrfToken?: string };
    }

    // The whole sign-in, as a current browser makes it when the user
    // approves on GitHub's page: from this site's own link to the stand-in's
    // authorize page, approved as this user, back to the callback by a
    // navigation that page started, so without the Strict session cookie,
    // then /api/me for the CSRF token.
    async signIn(user: GitHubUser) {
      const start = await this.get("/api/auth/login", { site: "same-origin" });
      expect(start.status).toBe(302);
      const back = await this.get("", { url: approver.approve(start.headers.get("Location") ?? "", user), site: "cross-site" });
      expect(back.status).toBe(302);
      expect(back.headers.get("Location")).toBe(`${ORIGIN}/#investigations`);
      const me = await this.me();
      expect(me.signedIn).toBe(true);
      this.csrf = me.csrfToken ?? "";
      return me;
    }
  }

  // No response holds the App's client secret, a GitHub access or refresh
  // token, or a log's signed address or its signature, anywhere. GitHub's
  // one-time codes and the PKCE verifiers appear only in the Set-Cookie of
  // the sign-in or read cookie that holds them, and a session token only in
  // the Set-Cookie that gives it to its browser.
  function expectNoSecrets() {
    const secret = String(bindings.GITHUB_CLIENT_SECRET);
    expect(secret.length).toBeGreaterThan(20);
    const verifiers = [...github.exchanges, ...network.exchanges].map((e) => e.codeVerifier);
    const codes = [...github.exchanges.map((e) => e.code), ...network.codes, ...network.exchanges.map((e) => e.code), ...github.secrets.filter((s) => !s.startsWith("ghu_") && !verifiers.includes(s))];
    const everywhere = [secret, ...[...github.secrets, ...network.secrets].filter((s) => !codes.includes(s) && !verifiers.includes(s))];
    const inCookie = (name: string, value: string, allowed: string[]) => {
      if (name !== "set-cookie") return false;
      const cookie = parseSetCookie(value).name;
      return allowed.includes(cookie);
    };
    for (const r of seen) {
      for (const s of everywhere) {
        expect(r.body.includes(s), `${r.request}: a secret in the body`).toBe(false);
        for (const [name, value] of r.headers) expect(value.includes(s), `${r.request}: a secret in ${name}`).toBe(false);
      }
      for (const s of [...codes, ...verifiers]) {
        expect(r.body.includes(s), `${r.request}: a code or verifier in the body`).toBe(false);
        for (const [name, value] of r.headers) {
          if (value.includes(s)) expect(inCookie(name, value, ["__Host-aftergreen-sign-in", "__Host-aftergreen-read"]), `${r.request}: a code or verifier in ${name}`).toBe(true);
        }
      }
      for (const s of sessionTokens) {
        expect(r.body.includes(s), `${r.request}: a session token in the body`).toBe(false);
        for (const [name, value] of r.headers) if (value.includes(s)) expect(inCookie(name, value, ["__Host-aftergreen-session"]), `${r.request}: a session token in ${name}`).toBe(true);
      }
    }
    return seen.length;
  }

  return { github, network, clock, app, deps, bindings, seen, sessionTokens, send, browser: () => new Browser(), expectNoSecrets };
}

// A D1 binding that counts what goes through it: each statement prepared,
// each query sent (a batch is one), and the rows that local D1 reports read
// and written. first() is sent as all(), whose result carries those counts;
// it returns the same row. With fail, every batch is refused, as D1 would
// refuse one when it is unavailable or out of its daily allowance.
export type Meter = { prepared: string[]; queries: number; rowsRead: number; rowsWritten: number };

export function metered(db: D1Database, options: { fail?: "batch" } = {}) {
  const meter: Meter = { prepared: [], queries: 0, rowsRead: 0, rowsWritten: 0 };
  const add = (meta: D1Meta) => {
    meter.rowsRead += meta.rows_read;
    meter.rowsWritten += meta.rows_written;
  };
  const real = new WeakMap<object, D1PreparedStatement>();
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      async run() {
        meter.queries++;
        const r = await statement.run();
        add(r.meta);
        return r;
      },
      async all() {
        meter.queries++;
        const r = await statement.all();
        add(r.meta);
        return r;
      },
      async first(column?: string) {
        meter.queries++;
        const r = await statement.all<Record<string, unknown>>();
        add(r.meta);
        const row = r.results[0] ?? null;
        return column === undefined ? row : (row?.[column] ?? null);
      },
      raw() {
        throw new Error("raw() is not metered");
      },
    } as unknown as D1PreparedStatement;
    real.set(wrapped, statement);
    return wrapped;
  };
  const binding = {
    prepare(sql: string) {
      meter.prepared.push(sql);
      return wrap(db.prepare(sql));
    },
    async batch(statements: D1PreparedStatement[]) {
      meter.queries++;
      if (options.fail === "batch") throw new Error("D1 refused the batch");
      const results = await db.batch(statements.map((st) => real.get(st) ?? st));
      for (const r of results) add(r.meta);
      return results;
    },
    exec() {
      throw new Error("exec() is not metered");
    },
  } as unknown as D1Database;
  // The counts since the last call, which starts a new count.
  const take = (): Meter => {
    const m = { ...meter, prepared: [...meter.prepared] };
    Object.assign(meter, { prepared: [], queries: 0, rowsRead: 0, rowsWritten: 0 });
    return m;
  };
  return { db: binding, take };
}

let nextId = 1000;
export function newUser(login = `user${nextId}`): GitHubUser {
  nextId += 1;
  return { id: nextId, login, name: `Test ${login}` };
}

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Every text value in the database's own tables.
export async function databaseText(): Promise<string> {
  const db = (env as unknown as Bindings).DB;
  const out: string[] = [];
  for (const table of ["users", "profiles", "sessions", "investigations", "run_reads", "log_receipts"]) {
    const { results } = await db.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
    for (const row of results) out.push(JSON.stringify(row));
  }
  return out.join("\n");
}
