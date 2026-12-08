// A stand-in for GitHub, for tests only. It is not GitHub and nothing about
// it shows that sign-in works with GitHub: it checks what the Worker sends
// the way GitHub's documentation says GitHub does (one-time codes, the
// redirect address, PKCE S256), and it records every secret it hands out so
// that the tests can look for them where they must not be.
import { codeChallenge, randomToken } from "../src/session.ts";
import { ProviderError, type GitHubProvider, type GitHubUser } from "../src/provider.ts";

const AUTHORIZE = "https://mock-github.invalid/login/oauth/authorize";

type Grant = { user: GitHubUser; challenge: string; redirectUri: string; used: boolean };

export class MockGitHub implements GitHubProvider {
  // Everything secret it issued or received: codes, verifiers and tokens.
  readonly secrets: string[] = [];
  readonly exchanges: { code: string; codeVerifier: string; redirectUri: string }[] = [];
  // The tokens the Worker asked to revoke, in order.
  readonly revoked: string[] = [];
  #grants = new Map<string, Grant>();
  #tokens = new Map<string, GitHubUser>();
  // When set, the next exchange or user read fails this way.
  failNext: "exchange" | "user" | null = null;

  authorizeUrl({ state, codeChallenge, redirectUri, login }: { state: string; codeChallenge: string; redirectUri: string; login?: string }): string {
    const url = new URL(AUTHORIZE);
    url.searchParams.set("client_id", "Iv23liTestOnly00000");
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (login !== undefined) url.searchParams.set("login", login);
    return url.toString();
  }

  // What GitHub would do when the user approves: the callback address with
  // a new one-time code and the state, unchanged.
  approve(authorizeLocation: string, user: GitHubUser): string {
    const url = new URL(authorizeLocation);
    if (url.origin + url.pathname !== AUTHORIZE) throw new Error("not this stand-in's authorize address");
    if (url.searchParams.get("code_challenge_method") !== "S256") throw new Error("PKCE S256 was not asked for");
    const challenge = url.searchParams.get("code_challenge") ?? "";
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error("no S256 code challenge");
    const redirectUri = url.searchParams.get("redirect_uri") ?? "";
    const code = randomToken(10);
    this.secrets.push(code);
    this.#grants.set(code, { user, challenge, redirectUri, used: false });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    return back.toString();
  }

  async exchangeCode(p: { code: string; codeVerifier: string; redirectUri: string }): Promise<string> {
    this.exchanges.push(p);
    this.secrets.push(p.codeVerifier);
    if (this.failNext === "exchange") {
      this.failNext = null;
      throw new ProviderError("exchange");
    }
    const grant = this.#grants.get(p.code);
    if (!grant || grant.used) throw new ProviderError("code-rejected");
    grant.used = true;
    if (p.redirectUri !== grant.redirectUri) throw new ProviderError("exchange");
    if ((await codeChallenge(p.codeVerifier)) !== grant.challenge) throw new ProviderError("exchange");
    const token = `ghu_${randomToken(27).replace(/[-_]/g, "x")}`;
    this.secrets.push(token);
    this.#tokens.set(token, grant.user);
    return token;
  }

  async getUser(accessToken: string): Promise<GitHubUser> {
    if (this.failNext === "user") {
      this.failNext = null;
      throw new ProviderError("user");
    }
    const user = this.#tokens.get(accessToken);
    if (!user) throw new ProviderError("user");
    return user;
  }

  // A revoked token reads nothing afterwards.
  async revokeToken(accessToken: string): Promise<boolean> {
    this.revoked.push(accessToken);
    return this.#tokens.delete(accessToken);
  }
}
