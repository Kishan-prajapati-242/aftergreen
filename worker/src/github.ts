// GitHub App sign-in through GitHub itself: the web application flow with
// PKCE (S256), as GitHub documents it for a GitHub App's user access tokens
// (docs.github.com, "Generating a user access token for a GitHub App",
// checked 2026-12-04). The App asks for no permission: reading the signed-in
// user needs none, and neither does reading a public repository's Actions
// data. Sign-in with a registered App worked locally on 2026-12-07 (the job-log
// diagnostic). Every token is revoked once its request is done ("Delete an app
// token", REST API endpoints for OAuth authorizations, checked 2026-12-07);
// that request, and the login hint, had not been sent to GitHub when this
// was written. The tests replace the network (test/github.test.ts).
import { GITHUB_API_VERSION } from "../../contracts/ts/account-api-v0.ts";
import { CLIENT_ID } from "./config.ts";
import { LOGIN, ProviderError, type GitHubProvider, type GitHubUser } from "./provider.ts";

const AUTHORIZE = "https://github.com/login/oauth/authorize";
const ACCESS_TOKEN = "https://github.com/login/oauth/access_token";
const USER = "https://api.github.com/user";
const APPLICATIONS = "https://api.github.com/applications";
// The REST API version these requests were written against, as the account
// API contract gives it to the web build.
export const API_VERSION = GITHUB_API_VERSION;
const USER_AGENT = "aftergreen-worker";
const TIMEOUT_MS = 10_000;
// The largest response body read from either endpoint; GitHub's are far
// smaller.
const MAX_RESPONSE = 64 * 1024;

type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

// The provider for these bindings, or null if the App's client ID or secret
// is not set (then the site says sign-in is not set up).
export function gitHubProvider(env: { GITHUB_CLIENT_ID?: unknown; GITHUB_CLIENT_SECRET?: unknown }, fetcher: Fetcher = (u, i) => fetch(u, i)): GitHubProvider | null {
  const clientId = env.GITHUB_CLIENT_ID;
  const clientSecret = env.GITHUB_CLIENT_SECRET;
  if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) return null;
  if (typeof clientSecret !== "string" || clientSecret.length < 20 || clientSecret.length > 200) return null;

  async function send(url: string, init: RequestInit): Promise<Response> {
    try {
      // A redirect is not followed: neither endpoint should send one.
      return await fetcher(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new ProviderError(e instanceof Error && e.name === "TimeoutError" ? "timeout" : url === USER ? "user" : "exchange");
    }
  }

  // DELETE /applications/CLIENT_ID/token with the token in the body and
  // the App's client ID and secret as Basic authentication. GitHub
  // documents 204 when it is revoked and 422 when it cannot be (for
  // example, it already was). True only for 204; nothing of the answer is
  // kept.
  const revokeToken = async (accessToken: string): Promise<boolean> => {
    try {
      const response = await fetcher(`${APPLICATIONS}/${encodeURIComponent(clientId)}/token`, {
        method: "DELETE",
        redirect: "manual",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify({ access_token: accessToken }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      try {
        await response.body?.cancel();
      } catch {
        // Nothing to release.
      }
      return response.status === 204;
    } catch {
      return false;
    }
  };

  return {
    authorizeUrl({ state, codeChallenge, redirectUri, login }) {
      const url = new URL(AUTHORIZE);
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", codeChallenge);
      url.searchParams.set("code_challenge_method", "S256");
      if (login !== undefined && LOGIN.test(login)) url.searchParams.set("login", login);
      return url.toString();
    },

    async exchangeCode({ code, codeVerifier, redirectUri }) {
      // The client secret goes in the request body, never in an address.
      const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri, code_verifier: codeVerifier });
      const response = await send(ACCESS_TOKEN, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
        body,
      });
      const json = await readJson(response, "exchange");
      // GitHub reports a refused code in the body (for example
      // bad_verification_code), so the body is checked whatever the status.
      if (typeof json.error === "string") throw new ProviderError(json.error === "bad_verification_code" ? "code-rejected" : "exchange");
      const token = json.access_token;
      if (typeof token !== "string" || !/^[A-Za-z0-9_]{20,255}$/.test(token)) throw new ProviderError("exchange");
      if (typeof json.token_type !== "string" || json.token_type.toLowerCase() !== "bearer") {
        // A token of another type is not used, but it was issued.
        await revokeToken(token);
        throw new ProviderError("exchange");
      }
      return token;
    },

    async getUser(accessToken) {
      const response = await send(USER, {
        method: "GET",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${accessToken}`,
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": USER_AGENT,
        },
      });
      const json = await readJson(response, "user");
      const { id, login, name } = json;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new ProviderError("user");
      if (typeof login !== "string" || !LOGIN.test(login)) throw new ProviderError("user");
      const user: GitHubUser = { id, login, name: typeof name === "string" && name.length <= 255 ? name : null };
      return user;
    },

    revokeToken,
  };
}

// A JSON object from a 200 response of at most MAX_RESPONSE bytes. Anything
// else fails with a fixed reason; the body is never kept or repeated.
async function readJson(response: Response, reason: "exchange" | "user"): Promise<Record<string, unknown>> {
  const stream = response.body;
  if (response.status !== 200 || !stream) {
    await stream?.cancel();
    throw new ProviderError(reason);
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array>;
    try {
      next = await reader.read();
    } catch {
      throw new ProviderError(reason);
    }
    if (next.done) break;
    size += next.value.byteLength;
    if (size > MAX_RESPONSE) {
      await reader.cancel();
      throw new ProviderError(reason);
    }
    chunks.push(next.value);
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
    throw new ProviderError(reason);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ProviderError(reason);
  return parsed as Record<string, unknown>;
}
