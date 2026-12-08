// What sign-in, and the authorization each read from GitHub asks for, need
// from GitHub. github.ts implements it against GitHub itself; the tests use
// stand-ins (test/mock-github.ts, and test/fake-github.ts at the network)
// that are never part of the Worker that runs.

export type GitHubUser = {
  // GitHub's durable user ID.
  id: number;
  login: string;
  name: string | null;
};

export interface GitHubProvider {
  // Where to send the browser to ask the user for a code. login, when
  // given, suggests the account to use (GitHub's login parameter).
  authorizeUrl(p: { state: string; codeChallenge: string; redirectUri: string; login?: string }): string;
  // Exchanges the code for a user access token. The token is used within
  // the one request that obtained it, to read the user and, for a read, the
  // run or the log's address; then the server asks GitHub to revoke it
  // (withToken, below) and drops it: it is never stored, logged or sent to
  // the browser.
  exchangeCode(p: { code: string; codeVerifier: string; redirectUri: string }): Promise<string>;
  getUser(accessToken: string): Promise<GitHubUser>;
  // Asks GitHub to revoke the token. Best effort: it never throws, and
  // reports whether GitHub confirmed (true) or the outcome is not known.
  revokeToken(accessToken: string): Promise<boolean>;
}

// One token's use, from the code's exchange to its revocation, as a single
// task that is given to keep (the request's waitUntil). Cloudflare may
// cancel a request's unfinished work when the browser disconnects, except
// work passed to ctx.waitUntil(), which can run for up to 30 seconds more,
// after which it is canceled ("Context (ctx)" and "Limits",
// developers.cloudflare.com, checked 2026-12-07): a browser that goes away
// mid-read should not leave a token unrevoked.
//
// The revocation starts as soon as use() calls release(), at the latest when
// use() ends or fails, and in any case once holdMs have passed since the task
// began, the exchange included. Then use() is abandoned: its signal is
// aborted, so that it sends no further request (the reads check it before
// each one; one already sent is left to finish, and its answer is ignored),
// and the task fails with TokenHeldTooLong. An exchange that itself took
// holdMs leaves no time: the token is revoked without use() being called.
// Each GitHub request has its own 10-second timeout, so without this bound a
// slow GitHub could keep a read waiting past the 30 seconds before its
// revocation was sent. With it, the revocation starts within holdMs of the
// task's start and has its own 10 seconds.
//
// The task settles only once GitHub has answered the revocation (or it
// failed), and says whether GitHub confirmed it. An exchange or use()
// failure is thrown after that.
export const TOKEN_HOLD_MS = 18_000;

export class TokenHeldTooLong extends Error {
  constructor() {
    super("A read held its token too long; the token's revocation was started");
    this.name = "TokenHeldTooLong";
  }
}

export async function withToken<T>(
  provider: GitHubProvider,
  exchange: () => Promise<string>,
  use: (token: string, release: () => void, signal: AbortSignal) => Promise<T>,
  keep: (task: Promise<unknown>) => void,
  holdMs: number = TOKEN_HOLD_MS,
): Promise<{ value: T; revoked: boolean }> {
  const started = Date.now();
  const task = (async () => {
    const token = await exchange();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revocation: Promise<boolean> | undefined;
    const release = () => {
      clearTimeout(timer);
      return (revocation ??= provider.revokeToken(token));
    };
    const left = holdMs - (Date.now() - started);
    if (left <= 0) {
      await release();
      throw new TokenHeldTooLong();
    }
    const stop = new AbortController();
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void release();
        stop.abort(new TokenHeldTooLong());
        reject(new TokenHeldTooLong());
      }, left);
    });
    late.catch(() => undefined);
    try {
      const using = use(token, release, stop.signal);
      // An abandoned use() may still fail later; that is not this task's.
      using.catch(() => undefined);
      const value = await Promise.race([using, late]);
      return { value, revoked: await release() };
    } catch (e) {
      await release();
      throw e;
    }
  })();
  keep(task.catch(() => undefined));
  return task;
}

// A failure that names only a fixed reason: never a response body, a code
// or a token.
export type ProviderFailure = "exchange" | "code-rejected" | "user" | "timeout";
export class ProviderError extends Error {
  readonly reason: ProviderFailure;
  constructor(reason: ProviderFailure) {
    super(`GitHub sign-in failed: ${reason}`);
    this.name = "ProviderError";
    this.reason = reason;
  }
}

// GitHub's account names: letters, digits and hyphens, at most 39, not
// starting with a hyphen. (New names also may not end with one or hold two in
// a row; older accounts can.)
export const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
