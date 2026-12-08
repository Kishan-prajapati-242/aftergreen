// Saved investigation metadata: create, list, open and delete, scoped to the
// signed-in account, with every input bounded.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { LIMITS } from "../../contracts/ts/account-api-v0.ts";
import type { Bindings } from "../src/app.ts";
import { START, harness, metered, newUser } from "./helpers.ts";

const h = harness();
const DB = (env as unknown as Bindings).DB;
const alice = h.browser();
const bob = h.browser();
const RUN = "https://github.com/octo-org/web.app/actions/runs/47251252065";

type Item = {
  id: string;
  title: string;
  run: { owner: string; repo: string; runId: number; attempt: number | null; jobId: number | null; url: string };
  createdAt: string;
  selectedJobId: number | null;
};
// One investigation, opened: with what was read from GitHub, here nothing.
const unread = (item: Item) => ({ ...item, github: null, logs: [] });

async function create(b: ReturnType<typeof h.browser>, body: unknown) {
  return b.json("POST", "/api/investigations", body);
}

beforeAll(async () => {
  await alice.signIn(newUser("alice"));
  await bob.signIn(newUser("bob"));
});

afterAll(() => {
  expect(h.expectNoSecrets()).toBeGreaterThan(50);
});

describe("one account's investigations", () => {
  test("can be created, listed newest first, opened and deleted", async () => {
    const first = await create(alice, { title: "  Install fails on Node 22  ", runUrl: RUN });
    expect(first.status).toBe(201);
    const a = ((await first.json()) as { investigation: Item }).investigation;
    expect(a).toEqual({
      id: a.id,
      title: "Install fails on Node 22",
      run: { owner: "octo-org", repo: "web.app", runId: 47251252065, attempt: null, jobId: null, url: RUN },
      createdAt: new Date(START).toISOString(),
      selectedJobId: null,
    });
    expect(a.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    h.clock.now = START + 1000;
    const second = await create(alice, { title: "Attempt 2", runUrl: `${RUN}/attempts/2/job/128247912362?pr=7#step:4:12` });
    const b = ((await second.json()) as { investigation: Item }).investigation;
    // The attempt and the job are kept; the link is the job's page.
    expect(b.run).toEqual({ owner: "octo-org", repo: "web.app", runId: 47251252065, attempt: 2, jobId: 128247912362, url: `${RUN}/job/128247912362` });
    h.clock.now = START;

    const list = (await (await alice.get("/api/investigations")).json()) as { investigations: Item[]; limit: number };
    expect(list.limit).toBe(LIMITS.investigationsPerUser);
    expect(list.investigations.map((i) => i.id)).toEqual([b.id, a.id]);
    expect((await alice.me()).investigations).toEqual({ count: 2, limit: 50 });

    const opened = await alice.get(`/api/investigations/${a.id}`);
    expect(opened.status).toBe(200);
    expect(((await opened.json()) as { investigation: Item }).investigation).toEqual(unread(a));

    expect((await alice.request("DELETE", `/api/investigations/${a.id}`)).status).toBe(204);
    expect((await alice.get(`/api/investigations/${a.id}`)).status).toBe(404);
    expect((await alice.request("DELETE", `/api/investigations/${a.id}`)).status).toBe(404);
    expect(((await (await alice.get("/api/investigations")).json()) as { investigations: Item[] }).investigations.map((i) => i.id)).toEqual([b.id]);
    expect((await alice.request("DELETE", `/api/investigations/${b.id}`)).status).toBe(204);
  });

  test("store only the title and the run's parts, not the address as given", async () => {
    const r = await create(alice, { title: "parts", runUrl: `${RUN}?check_suite_focus=true#summary` });
    const item = ((await r.json()) as { investigation: Item }).investigation;
    const row = await DB.prepare("SELECT * FROM investigations WHERE id = ?1").bind(item.id).first<Record<string, unknown>>();
    expect(Object.keys(row ?? {}).sort()).toEqual(["created_at", "id", "run_attempt", "run_id", "run_job_id", "run_owner", "run_repo", "selected_job_id", "title", "user_id"]);
    expect(JSON.stringify(row).includes("check_suite_focus")).toBe(false);
    expect((await alice.request("DELETE", `/api/investigations/${item.id}`)).status).toBe(204);
  });
});

describe("another account", () => {
  test("cannot list, open or delete them: each is simply not found", async () => {
    const r = await create(alice, { title: "Alice's", runUrl: RUN });
    const item = ((await r.json()) as { investigation: Item }).investigation;
    const list = (await (await bob.get("/api/investigations")).json()) as { investigations: Item[] };
    expect(list.investigations).toEqual([]);
    const open = await bob.get(`/api/investigations/${item.id}`);
    expect(open.status).toBe(404);
    expect(await open.json()).toMatchObject({ error: { code: "not-found" } });
    expect((await bob.request("DELETE", `/api/investigations/${item.id}`)).status).toBe(404);
    // Bob's own CSRF token does not help him with Alice's investigation, and
    // Alice's token does not work in Bob's session.
    expect((await bob.request("DELETE", `/api/investigations/${item.id}`, { csrf: alice.csrf })).status).toBe(403);
    expect((await alice.get(`/api/investigations/${item.id}`)).status).toBe(200);
    expect((await bob.me()).investigations).toEqual({ count: 0, limit: 50 });
    expect((await alice.request("DELETE", `/api/investigations/${item.id}`)).status).toBe(204);
  });

  test("signed out, nothing is readable or writable", async () => {
    const r = await create(alice, { title: "private", runUrl: RUN });
    const item = ((await r.json()) as { investigation: Item }).investigation;
    const anon = h.browser();
    for (const [method, path] of [
      ["GET", "/api/investigations"],
      ["GET", `/api/investigations/${item.id}`],
      ["POST", "/api/investigations"],
      ["DELETE", `/api/investigations/${item.id}`],
      ["PATCH", "/api/profile"],
      ["POST", "/api/auth/logout"],
    ] as const) {
      const res = method === "GET" ? await anon.get(path) : await anon.json(method, path, {});
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "signed-out" } });
    }
    expect((await alice.request("DELETE", `/api/investigations/${item.id}`)).status).toBe(204);
  });
});

describe("input bounds", () => {
  const cp = (n: number) => String.fromCodePoint(0x1f50d).repeat(n);

  test("a title is 1 to 120 code points, trimmed, without controls or direction overrides", async () => {
    const ok = [cp(LIMITS.titleMax), "x".repeat(LIMITS.titleMax), "é".repeat(LIMITS.titleMax), " t ", "tab inside"];
    for (const title of ok) {
      const r = await create(alice, { title, runUrl: RUN });
      expect(r.status, title).toBe(201);
      const { id } = ((await r.json()) as { investigation: Item }).investigation;
      expect((await alice.request("DELETE", `/api/investigations/${id}`)).status).toBe(204);
    }
    const controls = [0x00, 0x09, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x061c, 0x200e, 0x2028, 0x202e, 0x2066].map((c) => `a${String.fromCodePoint(c)}b`);
    const bad: unknown[] = ["", "   ", cp(LIMITS.titleMax + 1), "x".repeat(LIMITS.titleMax + 1), ...controls, `a${String.fromCharCode(0xd800)}b`, 7, null, ["t"], { t: 1 }, undefined];
    for (const title of bad) {
      const r = await create(alice, title === undefined ? { runUrl: RUN } : { title, runUrl: RUN });
      expect(r.status, JSON.stringify(title)).toBe(400);
      expect(await r.json()).toMatchObject({ error: { code: "invalid-title" } });
    }
  });

  test("a run address must be a github.com Actions run, and nothing else", async () => {
    const good: [string, number | null, number | null][] = [
      ["https://github.com/a/b/actions/runs/1", null, null],
      ["https://github.com/a/b/actions/runs/1/", null, null],
      ["https://GitHub.com/a/b/actions/runs/1", null, null],
      ["https://github.com/a-b/c_d.e/actions/runs/9007199254740991/attempts/999", 999, null],
      ["https://github.com/a/b/actions/runs/1/job/2", null, 2],
      ["https://github.com/a/b/actions/runs/1/attempts/3/job/9007199254740991", 3, 9007199254740991],
    ];
    for (const [runUrl, attempt, jobId] of good) {
      const r = await create(alice, { title: "ok", runUrl });
      expect(r.status, runUrl).toBe(201);
      const item = ((await r.json()) as { investigation: Item }).investigation;
      expect([item.run.attempt, item.run.jobId], runUrl).toEqual([attempt, jobId]);
      // What is read back is what was stored.
      const opened = ((await (await alice.get(`/api/investigations/${item.id}`)).json()) as { investigation: Item }).investigation;
      expect(opened).toEqual(unread(item));
      expect((await alice.request("DELETE", `/api/investigations/${item.id}`)).status).toBe(204);
    }
    const bad: unknown[] = [
      "",
      "github.com/a/b/actions/runs/1",
      "http://github.com/a/b/actions/runs/1",
      "https://www.github.com/a/b/actions/runs/1",
      "https://github.com.evil.test/a/b/actions/runs/1",
      "https://evil.test/github.com/a/b/actions/runs/1",
      "https://github.com:8443/a/b/actions/runs/1",
      "https://user:pw@github.com/a/b/actions/runs/1",
      "https://github.com/a/b/actions/runs/",
      "https://github.com/a/b/actions/runs/0",
      "https://github.com/a/b/actions/runs/01",
      "https://github.com/a/b/actions/runs/9007199254740993",
      "https://github.com/a/b/actions/runs/12345678901234567",
      "https://github.com/a/b/actions/runs/1/attempts/0",
      "https://github.com/a/b/actions/runs/1/attempts/1000",
      "https://github.com/a/b/actions/runs/1/job/",
      "https://github.com/a/b/actions/runs/1/job/0",
      "https://github.com/a/b/actions/runs/1/job/9007199254740993",
      "https://github.com/a/b/actions/runs/1/logs",
      "https://github.com/a/b/actions/workflows/ci.yml",
      "https://github.com/a/b/pull/1",
      "https://github.com/-a/b/actions/runs/1",
      "https://github.com/a/../actions/runs/1",
      "https://github.com/a/%2e%2e/actions/runs/1",
      "https://github.com/a/b%20c/actions/runs/1",
      `https://github.com/${"a".repeat(40)}/b/actions/runs/1`,
      `https://github.com/a/${"b".repeat(101)}/actions/runs/1`,
      `https://github.com/a/b/actions/runs/1?${"q".repeat(LIMITS.runUrlMax)}`,
      "javascript:alert(1)//https://github.com/a/b/actions/runs/1",
      12,
      null,
    ];
    for (const runUrl of bad) {
      const r = await create(alice, { title: "bad", runUrl });
      expect(r.status, String(runUrl)).toBe(400);
      expect(await r.json()).toMatchObject({ error: { code: "invalid-run-url" } });
    }
    expect((await alice.me()).investigations).toMatchObject({ count: 0 });
  });

  test("a body is a JSON object of at most 4096 bytes, with known fields once each", async () => {
    const big = JSON.stringify({ title: "x".repeat(LIMITS.bodyMax), runUrl: RUN });
    const tooLarge = await alice.json("POST", "/api/investigations", big);
    expect(tooLarge.status).toBe(413);
    // Without a Content-Length, the body is still cut off at the limit.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(new TextEncoder().encode("x".repeat(1000)));
        controller.close();
      },
    });
    const streamed = await h.send(
      new Request("https://aftergreen.test/api/investigations", {
        method: "POST",
        body: stream,
        headers: { Cookie: [...alice.jar].map(([k, v]) => `${k}=${v}`).join("; "), Origin: "https://aftergreen.test", "X-Aftergreen-CSRF": alice.csrf, "Content-Type": "application/json" },
        // @ts-expect-error: a streamed request body needs this in the Fetch standard
        duplex: "half",
      }),
    );
    expect(streamed.status).toBe(413);
    // A declared length is checked before the body is read: a short body
    // that declares too many bytes is refused for its declaration, and one
    // whose declaration is not a number is malformed.
    const declared = async (length: string) =>
      h.send(
        new Request("https://aftergreen.test/api/investigations", {
          method: "POST",
          body: JSON.stringify({ title: "short", runUrl: RUN }),
          headers: { Cookie: [...alice.jar].map(([k, v]) => `${k}=${v}`).join("; "), Origin: "https://aftergreen.test", "X-Aftergreen-CSRF": alice.csrf, "Content-Type": "application/json", "Content-Length": length },
        }),
      );
    for (const length of ["99999", "4097", "1".repeat(12)]) {
      const r = await declared(length);
      expect(r.status, length).toBe(413);
      expect(await r.json()).toMatchObject({ error: { code: "too-large" } });
    }
    for (const length of ["abc", "-1", "1e3", "12, 12"]) {
      const r = await declared(length);
      expect(r.status, length).toBe(400);
      expect(await r.json()).toMatchObject({ error: { code: "bad-request" } });
    }
    expect((await alice.me()).investigations).toMatchObject({ count: 0 });
    const cases: [string, number, string][] = [
      ["not json", 400, "invalid-json"],
      ['{"title": "a", "runUrl": ', 400, "invalid-json"],
      ["[]", 400, "bad-request"],
      ['"text"', 400, "bad-request"],
      ["null", 400, "bad-request"],
      [JSON.stringify({ title: "a", runUrl: RUN, owner: "x" }), 400, "unknown-field"],
      ['{"title": "a", "runUrl": "' + RUN + '", "__proto__": {"x": 1}}', 400, "unknown-field"],
      ['{"title": "a", "title": "b", "runUrl": "' + RUN + '"}', 400, "duplicate-field"],
      ['{"title": "a", "runUrl": "' + RUN + '", "runUrl": "' + RUN + '"}', 400, "duplicate-field"],
    ];
    for (const [body, status, code] of cases) {
      const r = await alice.json("POST", "/api/investigations", body);
      expect(r.status, body).toBe(status);
      if (code) expect(await r.json()).toMatchObject({ error: { code } });
      else {
        const { id } = ((await r.json()) as { investigation: Item }).investigation;
        expect((await alice.request("DELETE", `/api/investigations/${id}`)).status).toBe(204);
      }
    }
    // Bytes that are not UTF-8.
    const latin = await h.send(
      new Request("https://aftergreen.test/api/investigations", {
        method: "POST",
        body: new Uint8Array([0x7b, 0x22, 0x74, 0x22, 0x3a, 0x22, 0xe9, 0x22, 0x7d]),
        headers: { Cookie: [...alice.jar].map(([k, v]) => `${k}=${v}`).join("; "), Origin: "https://aftergreen.test", "X-Aftergreen-CSRF": alice.csrf, "Content-Type": "application/json" },
      }),
    );
    expect(latin.status).toBe(400);
    expect(await latin.json()).toMatchObject({ error: { code: "invalid-json" } });
  });

  test("a display name is 1 to 80 code points, without controls", async () => {
    for (const displayName of ["", " ", cp(81), `a${String.fromCodePoint(0)}b`, `a${String.fromCodePoint(0x202e)}b`, 5, null]) {
      const r = await alice.json("PATCH", "/api/profile", { displayName });
      expect(r.status, JSON.stringify(displayName)).toBe(400);
      expect(await r.json()).toMatchObject({ error: { code: "invalid-display-name" } });
    }
    const ok = await alice.json("PATCH", "/api/profile", { displayName: ` ${cp(80)} ` });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { user: { displayName: string } }).user.displayName).toBe(cp(80));
    expect((await alice.json("PATCH", "/api/profile", { displayName: "Alice", login: "x" })).status).toBe(400);
  });

  test("an ID that is not one is not found, without a database read", async () => {
    // The same browser, through a binding that counts statements: a
    // malformed ID costs the session's lookup and nothing more.
    const counting = metered(DB);
    const m = harness({ bindings: { DB: counting.db } });
    const b = m.browser();
    for (const [k, v] of alice.jar) b.jar.set(k, v);
    b.csrf = alice.csrf;
    for (const id of ["x", "A".repeat(21), "A".repeat(23), "A".repeat(21) + "!", "..%2F..", "%00".repeat(8)]) {
      counting.take();
      expect((await b.get(`/api/investigations/${id}`)).status, id).toBe(404);
      expect(counting.take().prepared.length, id).toBe(1);
      expect((await b.request("DELETE", `/api/investigations/${id}`)).status, id).toBe(404);
      expect(counting.take().prepared.length, id).toBe(1);
    }
    // A well-formed ID that names nothing is looked up.
    expect((await b.get(`/api/investigations/${"A".repeat(22)}`)).status).toBe(404);
    expect(counting.take().prepared.length).toBe(2);
  });

  test("an account keeps at most 50; the 51st is refused until one is deleted", async () => {
    const ids: string[] = [];
    for (let i = 0; i < LIMITS.investigationsPerUser; i++) {
      const r = await create(bob, { title: `n${i}`, runUrl: RUN });
      expect(r.status).toBe(201);
      ids.push(((await r.json()) as { investigation: Item }).investigation.id);
    }
    const over = await create(bob, { title: "one more", runUrl: RUN });
    expect(over.status).toBe(409);
    expect(await over.json()).toMatchObject({ error: { code: "limit-reached" } });
    expect((await bob.me()).investigations).toEqual({ count: 50, limit: 50 });
    // Alice is not affected by Bob's limit.
    const hers = await create(alice, { title: "hers", runUrl: RUN });
    expect(hers.status).toBe(201);
    expect((await bob.request("DELETE", `/api/investigations/${ids[0]}`)).status).toBe(204);
    expect((await create(bob, { title: "now fits", runUrl: RUN })).status).toBe(201);
    const list = (await (await bob.get("/api/investigations")).json()) as { investigations: Item[] };
    expect(list.investigations.length).toBe(50);
  });
});
