// The token's use from exchange to revocation (src/provider.ts, withToken),
// with a stand-in provider that records the order of what happens.
import { describe, expect, test } from "vitest";
import { TOKEN_HOLD_MS, TokenHeldTooLong, withToken, type GitHubProvider } from "../src/provider.ts";

function recorder(revokes: boolean) {
  const order: string[] = [];
  const kept: Promise<unknown>[] = [];
  const provider: GitHubProvider = {
    authorizeUrl: () => "",
    exchangeCode: async () => "the-token",
    getUser: async () => ({ id: 1, login: "a", name: null }),
    revokeToken: async (t) => {
      order.push(`revoke ${t}`);
      return revokes;
    },
  };
  return { order, kept, provider, keep: (p: Promise<unknown>) => void kept.push(p) };
}

describe("withToken", () => {
  test("revokes once, when use() releases the token, and settles only after the revocation; the task is kept", async () => {
    const r = recorder(true);
    const result = await withToken(
      r.provider,
      async () => {
        r.order.push("exchange");
        return "t1";
      },
      async (token, release) => {
        r.order.push(`use ${token}`);
        release();
        release();
        r.order.push("after release");
        return 42;
      },
      r.keep,
    );
    expect(result).toEqual({ value: 42, revoked: true });
    expect(r.order).toEqual(["exchange", "use t1", "revoke t1", "after release"]);
    expect(r.kept.length).toBe(1);
  });

  test("revokes when use() ends without releasing, and reports a revocation GitHub did not confirm", async () => {
    const r = recorder(false);
    const result = await withToken(r.provider, async () => "t2", async () => "v", r.keep);
    expect(result).toEqual({ value: "v", revoked: false });
    expect(r.order).toEqual(["revoke t2"]);
  });

  test("a failing use() still revokes, before the failure is thrown", async () => {
    const r = recorder(true);
    const failing = withToken(
      r.provider,
      async () => "t3",
      async () => {
        throw new Error("read failed");
      },
      r.keep,
    );
    await expect(failing).rejects.toThrow("read failed");
    expect(r.order).toEqual(["revoke t3"]);
    // The kept task never rejects.
    await expect(r.kept[0]).resolves.toBe(undefined);
  });

  test("a failed exchange has no token to revoke", async () => {
    const r = recorder(true);
    await expect(
      withToken(
        r.provider,
        async () => {
          throw new Error("exchange failed");
        },
        async () => 1,
        r.keep,
      ),
    ).rejects.toThrow("exchange failed");
    expect(r.order).toEqual([]);
  });

  // A use() that waits too long: the token's revocation starts at the
  // deadline, use() is told to stop, and the task fails without waiting
  // for it.
  test("a use() still waiting at the deadline is abandoned: the revocation starts then, and the task fails", async () => {
    const r = recorder(true);
    let signal: AbortSignal | null = null;
    const start = Date.now();
    const slow = withToken(
      r.provider,
      async () => "t5",
      (_token, _release, s) => {
        signal = s;
        return new Promise((done) => setTimeout(() => done("too late"), 1500));
      },
      r.keep,
      60,
    );
    await expect(slow).rejects.toBeInstanceOf(TokenHeldTooLong);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(r.order).toEqual(["revoke t5"]);
    expect((signal as AbortSignal | null)?.aborted).toBe(true);
    await expect(r.kept[0]).resolves.toBe(undefined);
  });

  test("a token released before the deadline is not cut short by it: use() may go on, as a download does", async () => {
    const r = recorder(true);
    const result = await withToken(
      r.provider,
      async () => "t6",
      async (_token, release, signal) => {
        release();
        await new Promise((done) => setTimeout(done, 150));
        return signal.aborted ? "aborted" : "finished";
      },
      r.keep,
      40,
    );
    expect(result).toEqual({ value: "finished", revoked: true });
    expect(r.order).toEqual(["revoke t6"]);
  });

  test("the exchange's own time counts toward the deadline", async () => {
    const r = recorder(true);
    const start = Date.now();
    const slow = withToken(
      r.provider,
      () => new Promise<string>((done) => setTimeout(() => done("t7"), 300)),
      () => new Promise<never>(() => undefined),
      r.keep,
      400,
    );
    await expect(slow).rejects.toBeInstanceOf(TokenHeldTooLong);
    const took = Date.now() - start;
    expect(took).toBeGreaterThanOrEqual(350);
    expect(took).toBeLessThan(600);
    expect(r.order).toEqual(["revoke t7"]);
  });

  test("an exchange that takes the whole time leaves none: the token is revoked unused", async () => {
    const r = recorder(true);
    let used = false;
    const late = withToken(
      r.provider,
      () => new Promise<string>((done) => setTimeout(() => done("t8"), 200)),
      async () => {
        used = true;
        return 1;
      },
      r.keep,
      100,
    );
    await expect(late).rejects.toBeInstanceOf(TokenHeldTooLong);
    expect(used).toBe(false);
    expect(r.order).toEqual(["revoke t8"]);
  });

  // GitHub's answer to the revocation takes time: the task, and so the
  // request's answer and the waitUntil work, end only after it.
  test("the task settles only once its revocation has, whether use() fails or succeeds", async () => {
    const order: string[] = [];
    const provider: GitHubProvider = {
      ...recorder(true).provider,
      revokeToken: (t) => {
        order.push(`revoke ${t}`);
        return new Promise((done) =>
          setTimeout(() => {
            order.push(`revoked ${t}`);
            done(true);
          }, 100),
        );
      },
    };
    const failing = withToken(
      provider,
      async () => "t9",
      async () => {
        throw new Error("read failed");
      },
      () => undefined,
    ).catch((e: unknown) => {
      order.push("failed");
      throw e;
    });
    await expect(failing).rejects.toThrow("read failed");
    const value = await withToken(
      provider,
      async () => "t10",
      async (_token, release) => {
        release();
        return 1;
      },
      () => undefined,
    ).then((v) => {
      order.push("done");
      return v;
    });
    expect(value).toEqual({ value: 1, revoked: true });
    expect(order).toEqual(["revoke t9", "revoked t9", "failed", "revoke t10", "revoked t10", "done"]);
  });

  // The default leaves the revocation its own 10-second timeout within the
  // 30 seconds that waitUntil gives after the browser goes away.
  test("by default the revocation starts within 18 seconds of the task's start", () => {
    expect(TOKEN_HOLD_MS).toBe(18_000);
    expect(TOKEN_HOLD_MS + 10_000).toBeLessThan(30_000);
  });
});
