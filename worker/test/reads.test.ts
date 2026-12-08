// Reading a saved run and a failed job's log from GitHub (src/reads.ts),
// with the real provider and the real reads talking to FakeGitHub at the
// network (test/fake-github.ts). The runs, jobs and logs are made up; this
// shows what the Worker sends and does with documented answers, not what
// GitHub answers.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { LIMITS, LOG_HEADERS, type InvestigationDetail, type RunRead } from "../../contracts/ts/account-api-v0.ts";
import type { Bindings } from "../src/app.ts";
import { LOG_HOST, jobJson, runJson, sampleRun, type JobFixture, type Recorded } from "./fake-github.ts";
import { ORIGIN, START, databaseText, harness, newUser, parseSetCookie } from "./helpers.ts";
import type { GitHubUser } from "../src/provider.ts";

const h = harness({ provider: "network" });
const DB = (env as unknown as Bindings).DB;
type B = ReturnType<typeof h.browser>;
const RUN = sampleRun();
const RUN_URL = `https://github.com/${RUN.owner}/${RUN.repo}/actions/runs/${RUN.runId}`;
const LOG_80022 = RUN.attempts[1].jobs[1].log ?? new Uint8Array();
const LOG_80012 = RUN.attempts[0].jobs[1].log ?? new Uint8Array();

let alice: B;
let aliceUser: GitHubUser;

beforeAll(async () => {
  h.network.addRun(RUN);
  alice = h.browser();
  aliceUser = newUser("alice-reader");
  await alice.signIn(aliceUser);
});

// A test that moves the clock and fails part-way must not move it for the
// next.
afterEach(() => {
  h.clock.now = START;
  h.network.overrides = [];
  h.deps.tokenHoldMs = undefined;
});

afterAll(() => {
  expect(h.expectNoSecrets()).toBeGreaterThan(40);
  expect(h.network.leakedToLogHost).toEqual([]);
});

const sha = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
const tokensIssued = () => h.network.secrets.filter((s) => s.startsWith("ghu_"));

async function save(b: B, runUrl = RUN_URL, title = "Parser test fails"): Promise<string> {
  const r = await b.json("POST", "/api/investigations", { title, runUrl });
  expect(r.status).toBe(201);
  return ((await r.json()) as { investigation: { id: string } }).investigation.id;
}

// Steps 1 and 2: the link on the investigation page, GitHub's page
// (approved as `as`), and the callback.
async function authorize(b: B, path: string, as: GitHubUser = aliceUser): Promise<Response> {
  const start = await b.get(path, { site: "same-origin" });
  expect(start.status).toBe(302);
  const location = start.headers.get("Location") ?? "";
  expect(location.startsWith("https://github.com/login/oauth/authorize?")).toBe(true);
  return b.get("", { url: h.network.approve(location, as), site: "cross-site" });
}

async function readRun(b: B, id: string, as: GitHubUser = aliceUser): Promise<Response> {
  const back = await authorize(b, `/api/investigations/${id}/run/authorize`, as);
  expect(back.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/run/receive`);
  return b.request("POST", `/api/investigations/${id}/run`);
}

async function readLog(b: B, id: string, job: number, as: GitHubUser = aliceUser): Promise<Response> {
  const back = await authorize(b, `/api/investigations/${id}/jobs/${job}/log/authorize`, as);
  expect(back.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/jobs/${job}/log/receive`);
  return b.request("POST", `/api/investigations/${id}/jobs/${job}/log`);
}

async function detail(b: B, id: string): Promise<InvestigationDetail> {
  const r = await b.get(`/api/investigations/${id}`);
  expect(r.status).toBe(200);
  return ((await r.json()) as { investigation: InvestigationDetail }).investigation;
}

// The requests to GitHub since `from`, as method and address, with the
// query of a log address left out.
function sentSince(from: number): string[] {
  return h.network.requests.slice(from).map((r: Recorded) => `${r.method} ${new URL(r.url).host === LOG_HOST ? `https://${LOG_HOST}/...` : r.url}`);
}

describe("sign-in", () => {
  test("revokes its token once the user is read", async () => {
    const b = h.browser();
    const before = h.network.requests.length;
    await b.signIn(newUser("revoked-at-sign-in"));
    expect(sentSince(before)).toEqual([
      "POST https://github.com/login/oauth/access_token",
      "GET https://api.github.com/user",
      `DELETE https://api.github.com/applications/${h.network.clientId}/token`,
    ]);
    const token = tokensIssued().at(-1) ?? "";
    expect(h.network.revoked).toContain(token);
    expect(h.network.live(token)).toBe(false);
  });
});

describe("a whole read, from GitHub sign-in to the log's bytes", () => {
  test("the run, its latest attempt's jobs, the one failed job chosen, then that job's log", async () => {
    const id = await save(alice);
    // Step 1: the read cookie, and GitHub's authorize page for the signed-in
    // account, with a new state and challenge.
    const start = await alice.get(`/api/investigations/${id}/run/authorize`, { site: "same-origin" });
    expect(start.status).toBe(302);
    const authorizeUrl = new URL(start.headers.get("Location") ?? "");
    expect(Object.fromEntries(authorizeUrl.searchParams)).toEqual({
      client_id: h.network.clientId,
      redirect_uri: `${ORIGIN}/api/auth/callback`,
      state: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      code_challenge_method: "S256",
      login: aliceUser.login,
    });
    const cookie = start.headers.getSetCookie().map(parseSetCookie).find((c) => c.name === "__Host-aftergreen-read");
    expect(cookie?.value.startsWith(`authorizing.run.${id}.0.`)).toBe(true);
    expect(Object.fromEntries(cookie?.attributes ?? [])).toMatchObject({ "max-age": "600", path: "/", httponly: "", secure: "", samesite: "Lax" });
    // Step 2: the callback keeps the code, unexchanged, and sends the
    // browser to the page that finishes the read.
    const before = h.network.requests.length;
    const back = await alice.get("", { url: h.network.approve(authorizeUrl.toString(), aliceUser), site: "cross-site" });
    expect(back.status).toBe(302);
    expect(back.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/run/receive`);
    expect(sentSince(before)).toEqual([]);
    expect(alice.jar.get("__Host-aftergreen-read")?.startsWith(`authorized.run.${id}.0.`)).toBe(true);
    // Step 3.
    const r = await alice.request("POST", `/api/investigations/${id}/run`);
    expect(r.status).toBe(200);
    expect(alice.jar.has("__Host-aftergreen-read")).toBe(false);
    const path = `/repos/${RUN.owner}/${RUN.repo}/actions`;
    expect(sentSince(before)).toEqual([
      "POST https://github.com/login/oauth/access_token",
      "GET https://api.github.com/user",
      `GET https://api.github.com${path}/runs/${RUN.runId}`,
      `GET https://api.github.com${path}/runs/${RUN.runId}/attempts/2/jobs?per_page=100&page=1`,
      `DELETE https://api.github.com/applications/${h.network.clientId}/token`,
    ]);
    const token = tokensIssued().at(-1) ?? "";
    expect(h.network.live(token)).toBe(false);
    const answer = (await r.json()) as RunRead;
    expect(answer.tokenRevoked).toBe(true);
    const got = answer.investigation;
    expect(got.selectedJobId).toBe(80022);
    expect(got.logs).toEqual([]);
    expect(got.github).toEqual({
      readAt: new Date(START).toISOString(),
      attempt: 2,
      latestAttempt: 2,
      repositoryId: 99,
      repositoryFullName: `${RUN.owner}/${RUN.repo}`,
      workflowId: 1234,
      title: "Fix the parser",
      workflowName: "CI",
      workflowPath: ".github/workflows/ci.yml",
      event: "push",
      branch: "main",
      headSha: RUN.headSha,
      status: "completed",
      conclusion: "failure",
      startedAt: "2026-12-05T10:00:00.000Z",
      visibility: "public",
      jobs: [
        { id: 80021, name: "build", status: "completed", conclusion: "success", startedAt: "2026-12-05T10:00:00.000Z", completedAt: "2026-12-05T10:04:00.000Z", failedSteps: [], url: `${RUN_URL}/job/80021` },
        {
          id: 80022,
          name: "test (unit)",
          status: "completed",
          conclusion: "failure",
          startedAt: "2026-12-05T10:00:00.000Z",
          completedAt: "2026-12-05T10:04:00.000Z",
          failedSteps: [{ number: 4, name: "Run tests" }],
          url: `${RUN_URL}/job/80022`,
        },
      ],
      jobsTotal: 2,
    });
    expect(await detail(alice, id)).toEqual(got);

    // The log: the same three steps for the chosen job.
    h.clock.now = START + 5000;
    const logStart = h.network.requests.length;
    const log = await readLog(alice, id, 80022);
    expect(log.status).toBe(200);
    expect(log.headers.get("Content-Type")).toBe("application/octet-stream");
    const received = new Uint8Array(await log.arrayBuffer());
    expect(received).toEqual(LOG_80022);
    const digest = await sha(LOG_80022);
    expect(Object.fromEntries(Object.entries(LOG_HEADERS).map(([k, name]) => [k, log.headers.get(name)]))).toEqual({
      bytes: String(LOG_80022.byteLength),
      sha256: digest,
      extent: "complete",
      declaredBytes: String(LOG_80022.byteLength),
      host: LOG_HOST,
      receivedAt: new Date(START + 5000).toISOString(),
      job: "80022",
      tokenRevoked: "yes",
    });
    // The token is revoked before the download, which does not need it.
    expect(sentSince(logStart)).toEqual([
      "POST https://github.com/login/oauth/access_token",
      "GET https://api.github.com/user",
      `GET https://api.github.com${path}/runs/${RUN.runId}/attempts/2`,
      `GET https://api.github.com${path}/jobs/80022/logs`,
      `DELETE https://api.github.com/applications/${h.network.clientId}/token`,
      `GET https://${LOG_HOST}/...`,
    ]);
    // The token went to GitHub's API only; the log host got no
    // Authorization, and the log's address went nowhere but there.
    const download = h.network.requests.slice(logStart).find((q) => new URL(q.url).host === LOG_HOST);
    expect(download?.headers).toEqual({ "accept-encoding": "identity", "user-agent": "aftergreen-worker" });
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
    // Only a receipt is kept.
    expect((await detail(alice, id)).logs).toEqual([
      { jobId: 80022, receivedAt: new Date(START + 5000).toISOString(), bytes: LOG_80022.byteLength, sha256: digest, extent: "complete", declaredBytes: LOG_80022.byteLength },
    ]);
    const stored = await databaseText();
    expect(stored.includes("Process completed with exit code")).toBe(false);
    for (const s of h.network.secrets) expect(stored.includes(s), "a secret in D1").toBe(false);
    // A second POST finds nothing waiting: the code was used once.
    const again = await alice.request("POST", `/api/investigations/${id}/jobs/80022/log`);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: "no-pending-read" } });
    h.clock.now = START;
  });

  test("an address that names an attempt keeps it; the user chooses among its failed jobs; a later read keeps both", async () => {
    const id = await save(alice, `${RUN_URL}/attempts/1`);
    const first = ((await (await readRun(alice, id)).json()) as { investigation: InvestigationDetail }).investigation;
    expect(first.github?.attempt).toBe(1);
    expect(first.github?.latestAttempt).toBe(2);
    expect(first.github?.jobs.map((j) => [j.id, j.conclusion])).toEqual([
      [80011, "success"],
      [80012, "failure"],
      [80013, "failure"],
    ]);
    // Two failed jobs: none is chosen for the user.
    expect(first.selectedJobId).toBeNull();
    for (const [value, status, code] of [
      [80011, 409, "job-not-failed"],
      [80022, 409, "job-not-failed"],
      ["80013", 400, "invalid-job"],
      [0, 400, "invalid-job"],
      [1.5, 400, "invalid-job"],
      [null, 400, "invalid-job"],
    ] as const) {
      const r = await alice.json("PATCH", `/api/investigations/${id}`, { selectedJobId: value });
      expect(r.status, String(value)).toBe(status);
      expect(await r.json()).toMatchObject({ error: { code } });
    }
    expect((await alice.json("PATCH", `/api/investigations/${id}`, { other: 1 })).status).toBe(400);
    const chosen = await alice.json("PATCH", `/api/investigations/${id}`, { selectedJobId: 80013 });
    expect(chosen.status).toBe(200);
    expect(((await chosen.json()) as { investigation: InvestigationDetail }).investigation.selectedJobId).toBe(80013);
    const again = ((await (await readRun(alice, id)).json()) as { investigation: InvestigationDetail }).investigation;
    expect(again.github?.attempt).toBe(1);
    expect(again.selectedJobId).toBe(80013);
    // That job's log, which is attempt 1's.
    const log = await readLog(alice, id, 80012);
    expect(log.status).toBe(200);
    expect(new Uint8Array(await log.arrayBuffer())).toEqual(LOG_80012);
    // A job of another attempt, or one that passed, has no log to read here.
    const notFailed = await alice.get(`/api/investigations/${id}/jobs/80011/log/authorize`, { site: "same-origin" });
    expect(notFailed.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/job-not-failed`);
    const otherAttempt = await alice.get(`/api/investigations/${id}/jobs/80022/log/authorize`, { site: "same-origin" });
    expect(otherAttempt.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/job-not-failed`);
  });

  test("an address that names a job and no attempt reads the job's attempt, and chooses that job", async () => {
    const id = await save(alice, `${RUN_URL}/job/80012`);
    const before = h.network.requests.length;
    const got = ((await (await readRun(alice, id)).json()) as { investigation: InvestigationDetail }).investigation;
    const path = `/repos/${RUN.owner}/${RUN.repo}/actions`;
    expect(sentSince(before).slice(2, -1)).toEqual([
      `GET https://api.github.com${path}/runs/${RUN.runId}`,
      `GET https://api.github.com${path}/jobs/80012`,
      `GET https://api.github.com${path}/runs/${RUN.runId}/attempts/1`,
      `GET https://api.github.com${path}/runs/${RUN.runId}/attempts/1/jobs?per_page=100&page=1`,
    ]);
    expect(got.github?.attempt).toBe(1);
    expect(got.selectedJobId).toBe(80012);
  });

  test("a deleted investigation takes its snapshot and receipts with it", async () => {
    const id = await save(alice);
    expect((await readRun(alice, id)).status).toBe(200);
    expect((await readLog(alice, id, 80022)).status).toBe(200);
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM log_receipts WHERE investigation_id = ?1").bind(id).first("n")).toBe(1);
    expect((await alice.request("DELETE", `/api/investigations/${id}`)).status).toBe(204);
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM run_reads WHERE investigation_id = ?1").bind(id).first("n")).toBe(0);
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM log_receipts WHERE investigation_id = ?1").bind(id).first("n")).toBe(0);
  });
});

describe("a read can be finished only by the page, session and read that started it", () => {
  test("the start refuses another site, a signed-out browser, and a log before its run", async () => {
    const id = await save(alice);
    const cross = await alice.get(`/api/investigations/${id}/run/authorize`, { site: "cross-site" });
    expect(cross.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/refused`);
    expect(cross.headers.getSetCookie()).toEqual([]);
    const anon = await h.browser().get(`/api/investigations/${id}/run/authorize`, { site: "same-origin" });
    expect(anon.headers.get("Location")).toBe(`${ORIGIN}/#account`);
    const unread = await alice.get(`/api/investigations/${id}/jobs/80022/log/authorize`, { site: "same-origin" });
    expect(unread.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/run-not-read`);
    // A job ID that is not one goes through the same checks, in the same
    // order.
    const badJob = () => alice.get(`/api/investigations/${id}/jobs/0x1/log/authorize`, { site: "same-origin" });
    expect((await badJob()).headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/run-not-read`);
    const crossBad = await alice.get(`/api/investigations/${id}/jobs/0x1/log/authorize`, { site: "cross-site" });
    expect(crossBad.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/refused`);
    const anonBad = await h.browser().get(`/api/investigations/${id}/jobs/0x1/log/authorize`, { site: "same-origin" });
    expect(anonBad.headers.get("Location")).toBe(`${ORIGIN}/#account`);
    const junk = await alice.get(`/api/investigations/x%0d%0ay/jobs/0x1/log/authorize`, { site: "same-origin" });
    expect(junk.headers.get("Location")).toBe(`${ORIGIN}/#investigations`);
    expect((await readRun(alice, id)).status).toBe(200);
    const read = await badJob();
    expect(read.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/job-not-failed`);
    expect(read.headers.getSetCookie()).toEqual([]);
    const bob = h.browser();
    await bob.signIn(newUser("bob-reader"));
    const notHis = await bob.get(`/api/investigations/${id}/run/authorize`, { site: "same-origin" });
    expect(notHis.headers.get("Location")).toBe(`${ORIGIN}/#investigations`);
    expect(notHis.headers.getSetCookie()).toEqual([]);
  });

  test("the finishing POST needs the CSRF token, this session, this investigation and job, within ten minutes", async () => {
    const id = await save(alice);
    const other = await save(alice, RUN_URL, "another");
    const toReceive = async () => {
      const back = await authorize(alice, `/api/investigations/${id}/run/authorize`);
      expect(back.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/run/receive`);
    };
    await toReceive();
    expect((await alice.request("POST", `/api/investigations/${id}/run`, { csrf: null })).status).toBe(403);
    expect((await alice.request("POST", `/api/investigations/${id}/run`, { origin: "https://evil.test" })).status).toBe(403);
    // Another investigation, or a log: nothing waiting for it, and the read
    // is used up.
    const wrong = await alice.request("POST", `/api/investigations/${other}/run`);
    expect(await wrong.json()).toMatchObject({ error: { code: "no-pending-read" } });
    expect((await alice.request("POST", `/api/investigations/${id}/run`)).status).toBe(409);
    await toReceive();
    expect((await alice.request("POST", `/api/investigations/${id}/jobs/80022/log`)).status).toBe(409);
    // Another session in a browser that holds the cookie: Bob cannot finish
    // Alice's read, even with it.
    await toReceive();
    const bob = h.browser();
    await bob.signIn(newUser("bob-finisher"));
    bob.jar.set("__Host-aftergreen-read", alice.jar.get("__Host-aftergreen-read") ?? "");
    expect(await (await bob.request("POST", `/api/investigations/${id}/run`)).json()).toMatchObject({ error: { code: "no-pending-read" } });
    // Too late.
    await toReceive();
    h.clock.now = START + 601_000;
    expect(await (await alice.request("POST", `/api/investigations/${id}/run`)).json()).toMatchObject({ error: { code: "no-pending-read" } });
    h.clock.now = START;
    // Nothing was exchanged for any of them, so no token was made.
    expect(await detail(alice, id)).toMatchObject({ github: null });
  });

  test("a callback that comes back late, declined or without a code goes back to the page, with the cookie cleared", async () => {
    const id = await save(alice);
    const start = async () => (await alice.get(`/api/investigations/${id}/run/authorize`, { site: "same-origin" })).headers.get("Location") ?? "";
    let location = await start();
    const declined = await alice.get("", { url: h.network.decline(location), site: "cross-site" });
    expect(declined.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/denied`);
    expect(alice.jar.has("__Host-aftergreen-read")).toBe(false);
    location = await start();
    h.clock.now = START + 601_000;
    const late = await alice.get("", { url: h.network.approve(location, aliceUser), site: "cross-site" });
    expect(late.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/expired`);
    h.clock.now = START;
    location = await start();
    const state = new URL(location).searchParams.get("state") ?? "";
    const noCode = await alice.get("", { url: `${ORIGIN}/api/auth/callback?state=${state}`, site: "cross-site" });
    expect(noCode.headers.get("Location")).toBe(`${ORIGIN}/#investigations/${id}/github/failed`);
    // A callback whose state is not the read's is a sign-in, as before.
    await start();
    const signIn = await alice.get("", { url: `${ORIGIN}/api/auth/callback?code=abc&state=${"s".repeat(43)}`, site: "cross-site" });
    expect(signIn.headers.get("Location")).toBe(`${ORIGIN}/#account/error/expired`);
    expect(alice.jar.has("__Host-aftergreen-read")).toBe(true);
  });

  test("GitHub authorizing another account reads nothing, and that account's token is revoked", async () => {
    const id = await save(alice);
    const before = h.network.requests.length;
    const r = await readRun(alice, id, newUser("mallory"));
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: { code: "github-other-account" } });
    expect(sentSince(before)).toEqual(["POST https://github.com/login/oauth/access_token", "GET https://api.github.com/user", `DELETE https://api.github.com/applications/${h.network.clientId}/token`]);
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
    expect(await detail(alice, id)).toMatchObject({ github: null });
  });
});

describe("what GitHub refuses, limits or lacks is reported as such, and nothing is kept", () => {
  // Each case answers one request in its own way.
  async function failing(match: (r: Recorded) => boolean, answer: () => Response | Promise<Response>, read: (id: string) => Promise<Response>, runUrl = RUN_URL) {
    const id = await save(alice, runUrl);
    h.network.overrides = [(r) => (match(r) ? answer() : null)];
    try {
      const r = await read(id);
      return { id, r, body: (await r.clone().json().catch(() => null)) as { error?: { code: string; retryAt?: string } } | null };
    } finally {
      h.network.overrides = [];
      expect(h.network.live(tokensIssued().at(-1) ?? ""), "the token is revoked").toBe(false);
    }
  }
  const runRequest = (r: Recorded) => new URL(r.url).pathname === `/repos/${RUN.owner}/${RUN.repo}/actions/runs/${RUN.runId}`;
  const json = (value: unknown, status: number, headers: Record<string, string> = {}) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json", ...headers } });

  test("missing, refused, rate-limited and unavailable runs", async () => {
    const reset = Math.floor(START / 1000) + 600;
    const cases: [() => Response | Promise<Response>, number, string, string | undefined][] = [
      [() => json({ message: "Not Found" }, 404), 404, "github-not-found", undefined],
      [() => json({ message: "Bad credentials" }, 401), 502, "github-refused", undefined],
      [() => json({ message: "Resource not accessible by integration" }, 403), 502, "github-refused", undefined],
      // A 403 that spent the last request says none remain, with another
      // message: a refusal, not a limit.
      [() => json({ message: "Resource not accessible by integration" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), 502, "github-refused", undefined],
      [() => json({ message: "API rate limit exceeded for user ID 1." }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }), 429, "github-rate-limited", new Date(reset * 1000).toISOString()],
      [() => new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } }), 429, "github-rate-limited", new Date(reset * 1000).toISOString()],
      [() => json({ message: "You have exceeded a secondary rate limit." }, 403), 429, "github-rate-limited", undefined],
      [() => json({ message: "slow down" }, 429, { "retry-after": "60" }), 429, "github-rate-limited", new Date(START + 60_000).toISOString()],
      // Both a reset and Retry-After: the later of the two.
      [
        () => json({ message: "API rate limit exceeded for user ID 1." }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(START / 1000) + 10), "retry-after": "60" }),
        429,
        "github-rate-limited",
        new Date(START + 60_000).toISOString(),
      ],
      [
        () => json({ message: "API rate limit exceeded for user ID 1." }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset), "retry-after": "60" }),
        429,
        "github-rate-limited",
        new Date(reset * 1000).toISOString(),
      ],
      [() => json({ message: "Server Error" }, 502), 503, "github-unavailable", undefined],
      [() => Promise.reject(new Error("network down")), 503, "github-unavailable", undefined],
      [() => new Response("<html>not json</html>", { status: 200 }), 502, "github-unexpected", undefined],
      [() => json({ id: 1 }, 200), 502, "github-unexpected", undefined],
      [() => new Response(null, { status: 301, headers: { Location: "https://api.github.com/repositories/1/actions/runs/7001" } }), 502, "github-unexpected", undefined],
    ];
    for (const [answer, status, code, retryAt] of cases) {
      const { id, r, body } = await failing(runRequest, answer, (i) => readRun(alice, i));
      expect(r.status, code).toBe(status);
      expect(body?.error?.code).toBe(code);
      expect(body?.error?.retryAt).toBe(retryAt);
      expect(JSON.stringify(body)).not.toContain("API rate limit exceeded");
      expect(await detail(alice, id)).toMatchObject({ github: null, selectedJobId: null });
    }
  });

  test("a private repository is not read", async () => {
    h.network.addRun({ ...sampleRun(), repo: "private-repo", private: true });
    const id = await save(alice, `https://github.com/${RUN.owner}/private-repo/actions/runs/${RUN.runId}`);
    const r = await readRun(alice, id);
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ error: { code: "private-repository" } });
    expect(await detail(alice, id)).toMatchObject({ github: null });
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
  });

  test("a code GitHub refuses at the exchange", async () => {
    const id = await save(alice);
    const back = await authorize(alice, `/api/investigations/${id}/run/authorize`);
    expect(back.status).toBe(302);
    const [phase, purpose, inv, job, , verifier, hash, started] = (alice.jar.get("__Host-aftergreen-read") ?? "").split(".");
    alice.jar.set("__Host-aftergreen-read", [phase, purpose, inv, job, "not-a-real-code", verifier, hash, started].join("."));
    const r = await alice.request("POST", `/api/investigations/${id}/run`);
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ error: { code: "github-failed" } });
  });

  test("a log that is gone, missing, sent from an untrusted host, or not served", async () => {
    const id = await save(alice);
    expect((await readRun(alice, id)).status).toBe(200);
    const logPath = (r: Recorded) => new URL(r.url).pathname.endsWith("/jobs/80022/logs");
    const atHost = (r: Recorded) => new URL(r.url).host === LOG_HOST;
    const cases: [(r: Recorded) => boolean, () => Response, number, string][] = [
      [logPath, () => json({ message: "Not Found" }, 404), 404, "log-not-found"],
      [logPath, () => json({ message: "Gone" }, 410), 410, "log-gone"],
      [logPath, () => json({ message: "Must have admin rights to Repository." }, 403), 502, "github-refused"],
      [logPath, () => new Response("log text", { status: 200 }), 502, "github-unexpected"],
      [logPath, () => new Response(null, { status: 302, headers: { Location: "https://evil.test/log.txt" } }), 502, "log-redirect-rejected"],
      [logPath, () => new Response(null, { status: 302, headers: { Location: `http://${LOG_HOST}/log.txt` } }), 502, "log-redirect-rejected"],
      [logPath, () => new Response(null, { status: 302 }), 502, "log-redirect-rejected"],
      [atHost, () => new Response("<Error/>", { status: 403 }), 502, "log-download-failed"],
      [atHost, () => new Response(null, { status: 302, headers: { Location: "https://evil.test/" } }), 502, "log-download-failed"],
    ];
    for (const [match, answer, status, code] of cases) {
      const before = h.network.requests.length;
      h.network.overrides = [(r) => (match(r) ? answer() : null)];
      const r = await readLog(alice, id, 80022);
      h.network.overrides = [];
      expect(r.status, code).toBe(status);
      expect(await r.json()).toMatchObject({ error: { code } });
      // Nothing was sent anywhere but GitHub and the one allowed host.
      for (const q of h.network.requests.slice(before)) expect(["api.github.com", "github.com", LOG_HOST], q.url).toContain(new URL(q.url).host);
      expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
    }
    expect((await detail(alice, id)).logs).toEqual([]);
  });

  test("a log past the limit is received in part: its first two MiB, marked as a prefix", async () => {
    const big = new Uint8Array(LIMITS.logBytesMax + 1000).fill(0x61);
    for (let i = 99; i < big.length; i += 100) big[i] = 0x0a;
    // GitHub's job IDs are unique across runs; this run's are its own.
    const run = sampleRun({ runId: 7002 });
    for (const a of run.attempts) for (const j of a.jobs) j.id += 10000;
    run.attempts[1].jobs[1].log = big;
    h.network.addRun(run);
    const id = await save(alice, `https://github.com/${run.owner}/${run.repo}/actions/runs/7002`);
    expect((await readRun(alice, id)).status).toBe(200);
    const r = await readLog(alice, id, 90022);
    expect(r.status).toBe(200);
    const got = new Uint8Array(await r.arrayBuffer());
    expect(got.byteLength).toBe(LIMITS.logBytesMax);
    expect(got).toEqual(big.subarray(0, LIMITS.logBytesMax));
    expect(r.headers.get(LOG_HEADERS.extent)).toBe("prefix");
    expect(r.headers.get(LOG_HEADERS.declaredBytes)).toBe(String(big.byteLength));
    expect(r.headers.get(LOG_HEADERS.sha256)).toBe(await sha(got));
    expect((await detail(alice, id)).logs[0]).toMatchObject({ extent: "prefix", bytes: LIMITS.logBytesMax, declaredBytes: big.byteLength });
    // Reading it again replaces the receipt; it is still one per job.
    h.clock.now = START + 9000;
    expect((await readLog(alice, id, 90022)).status).toBe(200);
    h.clock.now = START;
    expect((await detail(alice, id)).logs).toEqual([expect.objectContaining({ jobId: 90022, receivedAt: new Date(START + 9000).toISOString() })]);
  });

  test("a log whose length the host did not declare is received, but not called complete", async () => {
    const id = await save(alice);
    expect((await readRun(alice, id)).status).toBe(200);
    h.network.overrides = [(r) => (new URL(r.url).host === LOG_HOST ? new Response(new Blob([LOG_80022]).stream(), { status: 200 }) : null)];
    const r = await readLog(alice, id, 80022);
    h.network.overrides = [];
    expect(r.status).toBe(200);
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(LOG_80022);
    expect(r.headers.get(LOG_HEADERS.extent)).toBe("partial");
    expect(r.headers.get(LOG_HEADERS.declaredBytes)).toBe("none");
  });
});

describe("the requests stay bounded, and nothing is guessed or claimed beyond GitHub's answers", () => {
  const jobsPath = `/repos/${RUN.owner}/${RUN.repo}/actions/runs/${RUN.runId}/attempts/2/jobs`;
  const isJobs = (r: Recorded) => new URL(r.url).pathname === jobsPath;
  // Made-up jobs 1 to n of attempt 2; job 5 failed, the rest succeeded.
  const many = (n: number): JobFixture[] =>
    Array.from({ length: n }, (_, i) => ({ id: 500_000 + i, name: `shard ${i + 1}`, status: "completed", conclusion: i === 4 ? "failure" : "success" }));
  const page = (jobs: JobFixture[], total: number) =>
    new Response(JSON.stringify({ total_count: total, jobs: jobs.map((j) => jobJson(RUN, RUN.attempts[1], j)) }), { status: 200, headers: { "Content-Type": "application/json" } });
  const jobsAsked = (from: number) => h.network.requests.slice(from).filter(isJobs).length;

  test("a page GitHub repeats ends the list: nothing is asked for again, and the one failed job listed is not chosen", async () => {
    const id = await save(alice);
    const first = many(100);
    h.network.overrides = [(r) => (isJobs(r) ? page(first, 1000) : null)];
    const before = h.network.requests.length;
    const r = await readRun(alice, id);
    expect(r.status).toBe(200);
    expect(jobsAsked(before)).toBe(2);
    const got = ((await r.json()) as RunRead).investigation;
    expect(got.github?.jobs.length).toBe(100);
    expect(got.github?.jobsTotal).toBe(1000);
    // One failed job among the hundred listed, of a thousand: another may
    // have failed among the rest.
    expect(got.selectedJobId).toBe(null);
  });

  test("at most three pages of a hundred are asked for, and the list is marked as cut", async () => {
    const id = await save(alice);
    const all = many(350);
    h.network.overrides = [
      (r) => {
        if (!isJobs(r)) return null;
        const n = Number(new URL(r.url).searchParams.get("page"));
        return page(all.slice((n - 1) * 100, n * 100), all.length);
      },
    ];
    const before = h.network.requests.length;
    const r = await readRun(alice, id);
    expect(r.status).toBe(200);
    expect(jobsAsked(before)).toBe(3);
    const got = ((await r.json()) as RunRead).investigation;
    expect(got.github?.jobs.length).toBe(LIMITS.jobsListedMax);
    expect(got.github?.jobsTotal).toBe(350);
    expect(got.selectedJobId).toBe(null);
  });

  test("a job count that changes between pages is refused, and nothing is kept", async () => {
    const all = many(150);
    const id2 = await save(alice);
    h.network.overrides = [
      (q) => {
        if (!isJobs(q)) return null;
        const n = Number(new URL(q.url).searchParams.get("page"));
        return n === 1 ? page(all.slice(0, 100), 150) : page(all.slice(100), 151);
      },
    ];
    const r2 = await readRun(alice, id2);
    h.network.overrides = [];
    expect(r2.status).toBe(502);
    expect(await r2.json()).toMatchObject({ error: { code: "github-unexpected" } });
    expect(await detail(alice, id2)).toMatchObject({ github: null });
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
  });

  test("a log read whose attempt GitHub answers as another attempt is refused, and no receipt is kept", async () => {
    const id = await save(alice);
    expect((await readRun(alice, id)).status).toBe(200);
    const attemptPath = `/repos/${RUN.owner}/${RUN.repo}/actions/runs/${RUN.runId}/attempts/2`;
    h.network.overrides = [
      (r) =>
        new URL(r.url).pathname === attemptPath
          ? new Response(JSON.stringify({ ...runJson(RUN, RUN.attempts[1]), run_attempt: 3 }), { status: 200, headers: { "Content-Type": "application/json" } })
          : null,
    ];
    const before = h.network.requests.length;
    const r = await readLog(alice, id, 80022);
    h.network.overrides = [];
    expect(r.status).toBe(502);
    expect(await r.json()).toMatchObject({ error: { code: "github-unexpected" } });
    expect(sentSince(before).some((x) => x.includes("/logs"))).toBe(false);
    expect((await detail(alice, id)).logs).toEqual([]);
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
  });

  // GitHub answering slowly: each request is within its own timeout, but
  // together they would hold the token past the time a browser that went
  // away leaves the Worker. The read is abandoned at the deadline (here
  // shortened), its token revoked then, and nothing is kept.
  test("a read still waiting on GitHub at the deadline is abandoned: the token is revoked then, and nothing is kept", async () => {
    const id = await save(alice);
    h.deps.tokenHoldMs = 150;
    h.network.overrides = [(r) => (isJobs(r) ? new Promise<null>((done) => setTimeout(() => done(null), 1200)) : null)];
    const started = Date.now();
    const r = await readRun(alice, id);
    const took = Date.now() - started;
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: { code: "github-unavailable" } });
    expect(took).toBeLessThan(1100);
    expect(await detail(alice, id)).toMatchObject({ github: null });
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
    // The abandoned read's own request still finishes in the background.
    await new Promise((done) => setTimeout(done, 1300));
  });

  // The reads check the deadline before each request: a token whose answer
  // comes after it is used for nothing more.
  test("a run GitHub answers only after the deadline: no further request is sent with the token", async () => {
    const id = await save(alice);
    h.deps.tokenHoldMs = 150;
    const runPath = `/repos/${RUN.owner}/${RUN.repo}/actions/runs/${RUN.runId}`;
    const body = JSON.stringify(runJson(RUN, RUN.attempts[RUN.attempts.length - 1]));
    h.network.overrides = [
      (r) =>
        new URL(r.url).pathname === runPath
          ? new Promise<Response>((done) => setTimeout(() => done(new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })), 600))
          : null,
    ];
    const before = h.network.requests.length;
    const r = await readRun(alice, id);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: { code: "github-unavailable" } });
    await new Promise((done) => setTimeout(done, 900));
    const sent = sentSince(before);
    expect(sent.some((x) => x.includes(runPath))).toBe(true);
    expect(sent.some((x) => x.includes("/jobs"))).toBe(false);
    expect(await detail(alice, id)).toMatchObject({ github: null });
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
  });

  test("a user GitHub answers only after the deadline: the token reads nothing", async () => {
    const id = await save(alice);
    h.deps.tokenHoldMs = 150;
    const user = JSON.stringify({ login: aliceUser.login, id: aliceUser.id, name: aliceUser.name, type: "User", site_admin: false });
    h.network.overrides = [
      (r) =>
        r.method === "GET" && r.url === "https://api.github.com/user"
          ? new Promise<Response>((done) => setTimeout(() => done(new Response(user, { status: 200, headers: { "Content-Type": "application/json" } })), 400))
          : null,
    ];
    const before = h.network.requests.length;
    const r = await readRun(alice, id);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: { code: "github-unavailable" } });
    await new Promise((done) => setTimeout(done, 700));
    expect(sentSince(before).some((x) => x.includes("/repos/"))).toBe(false);
    expect(await detail(alice, id)).toMatchObject({ github: null });
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
  });

  test("a log read still waiting on GitHub at the deadline downloads nothing", async () => {
    const id = await save(alice);
    expect((await readRun(alice, id)).status).toBe(200);
    h.deps.tokenHoldMs = 150;
    const logsPath = `/repos/${RUN.owner}/${RUN.repo}/actions/jobs/80022/logs`;
    // GitHub accepted the token, but sends the log's redirect only after the
    // deadline: a redirect the rules accept, which must not be followed.
    const late = `https://${LOG_HOST}/actions-results/late/logs/job/job-logs.txt?sig=late`;
    h.network.overrides = [
      (r) =>
        new URL(r.url).pathname === logsPath
          ? new Promise<Response>((done) => setTimeout(() => done(new Response(null, { status: 302, headers: { Location: late } })), 600))
          : null,
    ];
    const before = h.network.requests.length;
    const r = await readLog(alice, id, 80022);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ error: { code: "github-unavailable" } });
    await new Promise((done) => setTimeout(done, 900));
    // The redirect arrived after the deadline, and was not followed.
    expect(h.network.requests.slice(before).some((q) => new URL(q.url).host === LOG_HOST)).toBe(false);
    expect((await detail(alice, id)).logs).toEqual([]);
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(false);
  });

  test("a revocation GitHub does not confirm is reported as such, for a run and for a log", async () => {
    const id = await save(alice);
    const refuse = (r: Recorded) => (r.method === "DELETE" ? new Response(JSON.stringify({ message: "Validation Failed" }), { status: 422 }) : null);
    h.network.overrides = [refuse];
    const run = await readRun(alice, id);
    expect(run.status).toBe(200);
    expect(((await run.json()) as RunRead).tokenRevoked).toBe(false);
    // The stand-in did not revoke it, so it is still live there: the
    // server kept no copy, and says it could not confirm.
    expect(h.network.live(tokensIssued().at(-1) ?? "")).toBe(true);
    const log = await readLog(alice, id, 80022);
    h.network.overrides = [];
    expect(log.status).toBe(200);
    expect(log.headers.get(LOG_HEADERS.tokenRevoked)).toBe("no");
  });
});
