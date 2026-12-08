// The real GitHub provider (src/github.ts), with the network replaced by a
// recording fake: what it would send to GitHub, and how it reads GitHub's
// documented answers. This checks the requests against GitHub's
// documentation, not against GitHub; no App exists yet to try them with.
import { env, exports } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import worker from "../src/index.ts";
import { API_VERSION, gitHubProvider } from "../src/github.ts";
import { ProviderError } from "../src/provider.ts";

const CLIENT_ID = "Iv23liTestOnly00000";
const SECRET = "0123456789abcdef0123456789abcdef01234567";
const TOKEN = `ghu_${"A1b2".repeat(9)}`;

type Sent = { url: string; init: RequestInit; body: string };

function fake(...answers: (Response | Error)[]) {
  const sent: Sent[] = [];
  const fetcher = async (url: string, init: RequestInit) => {
    sent.push({ url, init, body: init.body === undefined ? "" : String(init.body) });
    const next = answers.shift();
    if (!next) throw new Error("no answer");
    if (next instanceof Error) throw next;
    return next;
  };
  return { sent, fetcher };
}

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

function provider(fetcher: ReturnType<typeof fake>["fetcher"]) {
  const p = gitHubProvider({ GITHUB_CLIENT_ID: CLIENT_ID, GITHUB_CLIENT_SECRET: SECRET }, fetcher);
  if (!p) throw new Error("not configured");
  return p;
}

async function failure(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ProviderError);
    const err = e as ProviderError;
    // A failure names a reason, never what was sent or received.
    for (const s of [SECRET, TOKEN, "the-code", "the-verifier"]) expect(err.message.includes(s)).toBe(false);
    return err;
  }
  throw new Error("expected a failure");
}

describe("configuration", () => {
  test("without a well-formed client ID and secret there is no provider", () => {
    for (const [id, secret] of [
      ["", SECRET],
      [undefined, SECRET],
      ["Ov23liOAuthAppId0000", SECRET],
      ["Iv23 spaces 000", SECRET],
      [CLIENT_ID, ""],
      [CLIENT_ID, undefined],
      [CLIENT_ID, "short"],
    ]) {
      expect(gitHubProvider({ GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret })).toBeNull();
    }
  });
});

describe("the authorize address", () => {
  test("is GitHub's, with the client ID, callback, state and an S256 challenge only", () => {
    const url = new URL(provider(fake().fetcher).authorizeUrl({ state: "s".repeat(43), codeChallenge: "c".repeat(43), redirectUri: "https://aftergreen.test/api/auth/callback" }));
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT_ID,
      redirect_uri: "https://aftergreen.test/api/auth/callback",
      state: "s".repeat(43),
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256",
    });
    expect(url.toString().includes(SECRET)).toBe(false);
  });
});

describe("the code exchange", () => {
  test("posts the code and verifier with the secret in the body, asks for JSON and follows no redirect", async () => {
    const f = fake(json({ access_token: TOKEN, expires_in: 28800, refresh_token: `ghr_${"x".repeat(76)}`, refresh_token_expires_in: 15897600, token_type: "bearer", scope: "" }));
    const token = await provider(f.fetcher).exchangeCode({ code: "the-code", codeVerifier: "the-verifier", redirectUri: "https://aftergreen.test/api/auth/callback" });
    expect(token).toBe(TOKEN);
    const [s] = f.sent;
    expect(s.url).toBe("https://github.com/login/oauth/access_token");
    expect(s.url.includes(SECRET)).toBe(false);
    expect(s.init.method).toBe("POST");
    expect(s.init.redirect).toBe("manual");
    expect(s.init.signal).toBeInstanceOf(AbortSignal);
    expect(s.init.headers).toEqual({ Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "aftergreen-worker" });
    expect(Object.fromEntries(new URLSearchParams(s.body))).toEqual({
      client_id: CLIENT_ID,
      client_secret: SECRET,
      code: "the-code",
      redirect_uri: "https://aftergreen.test/api/auth/callback",
      code_verifier: "the-verifier",
    });
  });

  test("reads GitHub's errors from the body, whatever the status", async () => {
    const p = () => ({ code: "the-code", codeVerifier: "the-verifier", redirectUri: "https://aftergreen.test/api/auth/callback" });
    const cases: [Response | Error, string][] = [
      [json({ error: "bad_verification_code", error_description: "The code passed is incorrect or expired." }), "code-rejected"],
      [json({ error: "incorrect_client_credentials", error_description: "The client_id and/or client_secret passed are incorrect." }), "exchange"],
      [json({ error: "redirect_uri_mismatch" }), "exchange"],
      [json({ access_token: TOKEN, token_type: "bearer" }, 401), "exchange"],
      [new Response(null, { status: 302, headers: { Location: "https://evil.test/" } }), "exchange"],
      [new Response("access_token=x&token_type=bearer", { status: 200 }), "exchange"],
      [json({ token_type: "bearer" }), "exchange"],
      [json({ access_token: "has spaces in it, not a token", token_type: "bearer" }), "exchange"],
      [json({ access_token: TOKEN, token_type: "mac" }), "exchange"],
      [json([TOKEN]), "exchange"],
      [new Response(`{"access_token":"${TOKEN}","token_type":"bearer","pad":"${"x".repeat(70_000)}"}`), "exchange"],
      [new Response(new Uint8Array([0x7b, 0xff, 0x7d])), "exchange"],
      [Object.assign(new Error("timed out"), { name: "TimeoutError" }), "timeout"],
      [new TypeError("network"), "exchange"],
    ];
    for (const [answer, reason] of cases) {
      const err = await failure(provider(fake(answer).fetcher).exchangeCode(p()));
      expect(err.reason).toBe(reason);
    }
  });

  test("a token of a type it does not use is refused, and revoked first: it was issued all the same", async () => {
    const f = fake(json({ access_token: TOKEN, token_type: "mac" }), new Response(null, { status: 204 }));
    const err = await failure(provider(f.fetcher).exchangeCode({ code: "the-code", codeVerifier: "the-verifier", redirectUri: "https://aftergreen.test/api/auth/callback" }));
    expect(err.reason).toBe("exchange");
    expect(f.sent.map((s) => `${s.init.method} ${s.url}`)).toEqual([
      "POST https://github.com/login/oauth/access_token",
      `DELETE https://api.github.com/applications/${CLIENT_ID}/token`,
    ]);
    expect(JSON.parse(f.sent[1].body)).toEqual({ access_token: TOKEN });
  });
});

describe("reading the user", () => {
  test("sends the token as a bearer token with the API version, and keeps the durable ID", async () => {
    const f = fake(json({ id: 583231, login: "octocat", name: "The Octocat", email: "x@example.com" }));
    expect(await provider(f.fetcher).getUser(TOKEN)).toEqual({ id: 583231, login: "octocat", name: "The Octocat" });
    const [s] = f.sent;
    expect(s.url).toBe("https://api.github.com/user");
    expect(s.init.method).toBe("GET");
    expect(s.init.redirect).toBe("manual");
    expect(s.init.headers).toEqual({ Accept: "application/vnd.github+json", Authorization: `Bearer ${TOKEN}`, "X-GitHub-Api-Version": API_VERSION, "User-Agent": "aftergreen-worker" });
  });

  test("refuses anything but a 200 with a positive integer ID and a GitHub login", async () => {
    const cases = [
      json({ message: "Bad credentials" }, 401),
      json({ id: "583231", login: "octocat" }),
      json({ id: 0, login: "octocat" }),
      json({ id: 1.5, login: "octocat" }),
      json({ id: 2 ** 53, login: "octocat" }),
      json({ id: 1, login: "" }),
      json({ id: 1, login: "-octocat" }),
      json({ id: 1, login: "octo cat" }),
      json({ id: 1, login: "o".repeat(40) }),
      json({ id: 1 }),
      new Response("not json"),
    ];
    for (const answer of cases) expect((await failure(provider(fake(answer).fetcher).getUser(TOKEN))).reason).toBe("user");
    expect(await provider(fake(json({ id: 7, login: "a", name: 12 })).fetcher).getUser(TOKEN)).toEqual({ id: 7, login: "a", name: null });
  });
});

describe("the Worker that runs (src/index.ts)", () => {
  test("uses the real provider: sign-in starts at github.com with the configured client ID", async () => {
    const r = await worker.fetch(new Request("https://aftergreen.test/api/auth/login", { redirect: "manual" }), env, {} as ExecutionContext);
    expect(r.status).toBe(302);
    const url = new URL(r.headers.get("Location") ?? "");
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe("https://aftergreen.test/api/auth/callback");
  });

  test("with the shipped empty client ID, says sign-in is not set up", async () => {
    const r = await worker.fetch(new Request("https://aftergreen.test/api/me"), { ...env, GITHUB_CLIENT_ID: "" }, {} as ExecutionContext);
    expect(await r.json()).toEqual({ signedIn: false, signIn: "not-configured" });
  });

  test("through the runtime's own entry point, an unknown path is a 404 and the API answers", async () => {
    const missing = await exports.default.fetch("https://aftergreen.test/nothing-here");
    expect(missing.status).toBe(404);
    const me = await exports.default.fetch("https://aftergreen.test/api/me");
    expect(await me.json()).toEqual({ signedIn: false, signIn: "available" });
  });
});
