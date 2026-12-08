// What each API request costs in D1, as local D1 (the pinned Miniflare)
// counts it: queries sent (a batch is one) and rows read and written, index
// entries included. The figures below were observed by running this file and
// are pinned so that a change in cost shows up as a failure. Cloudflare's
// D1 bills rows read and written, but whether the hosted service counts
// exactly these numbers for these statements has not been checked.
import { env } from "cloudflare:workers";
import { afterAll, expect, test } from "vitest";
import { LIMITS } from "../../contracts/ts/account-api-v0.ts";
import type { Bindings } from "../src/app.ts";
import { SNAPSHOT_BYTES_MAX, jobsPage, runFacts, snapshot } from "../src/snapshot.ts";
import { sampleRun } from "./fake-github.ts";
import { harness, metered, newUser } from "./helpers.ts";

const counting = metered((env as unknown as Bindings).DB);
const h = harness({ bindings: { DB: counting.db } });
const RUN = "https://github.com/octo/repo/actions/runs/42";

afterAll(() => {
  expect(h.expectNoSecrets()).toBeGreaterThan(10);
});

type Cost = { queries: number; rowsRead: number; rowsWritten: number };

test("each request's D1 cost", async () => {
  const costs: Record<string, Cost> = {};
  const cost = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    counting.take();
    const out = await run();
    const m = counting.take();
    costs[name] = { queries: m.queries, rowsRead: m.rowsRead, rowsWritten: m.rowsWritten };
    return out;
  };
  const b = h.browser();
  const user = newUser();
  await cost("GET /api/me without a cookie", () => b.get("/api/me"));
  const start = await cost("GET /api/auth/login", () => b.get("/api/auth/login", { site: "same-origin" }));
  await cost("callback, first sign-in", () => b.get("", { url: h.github.approve(start.headers.get("Location") ?? "", user), site: "cross-site" }));
  const again = await b.get("/api/auth/login", { site: "same-origin" });
  await cost("callback, signing in again in the same browser", () => b.get("", { url: h.github.approve(again.headers.get("Location") ?? "", user), site: "cross-site" }));
  b.csrf = (await b.me()).csrfToken ?? "";
  await cost("GET /api/me, signed in, 0 investigations", () => b.get("/api/me"));
  await cost("GET /api/investigations, 0 saved", () => b.get("/api/investigations"));
  const made = await cost("POST /api/investigations", () => b.json("POST", "/api/investigations", { title: "t", runUrl: RUN }));
  const { id } = ((await made.json()) as { investigation: { id: string } }).investigation;
  await cost("GET /api/investigations/ID", () => b.get(`/api/investigations/${id}`));
  await cost("PATCH /api/profile", () => b.json("PATCH", "/api/profile", { displayName: "New name" }));
  await cost("DELETE /api/investigations/ID", () => b.request("DELETE", `/api/investigations/${id}`));
  for (let i = 0; i < LIMITS.investigationsPerUser; i++) expect((await b.json("POST", "/api/investigations", { title: `n${i}`, runUrl: RUN })).status).toBe(201);
  await cost("GET /api/me, signed in, 50 investigations", () => b.get("/api/me"));
  await cost("GET /api/investigations, 50 saved", () => b.get("/api/investigations"));
  await cost("POST /api/investigations, refused at the limit", () => b.json("POST", "/api/investigations", { title: "over", runUrl: RUN }));
  await cost("POST /api/auth/logout", () => b.request("POST", "/api/auth/logout"));
  // Observed with the pinned Miniflare (see the top of this file).
  expect(costs).toEqual({
    "GET /api/me without a cookie": { queries: 0, rowsRead: 0, rowsWritten: 0 },
    "GET /api/auth/login": { queries: 0, rowsRead: 0, rowsWritten: 0 },
    "callback, first sign-in": { queries: 1, rowsRead: 7, rowsWritten: 7 },
    "callback, signing in again in the same browser": { queries: 1, rowsRead: 8, rowsWritten: 6 },
    "GET /api/me, signed in, 0 investigations": { queries: 2, rowsRead: 3, rowsWritten: 0 },
    "GET /api/investigations, 0 saved": { queries: 2, rowsRead: 4, rowsWritten: 0 },
    "POST /api/investigations": { queries: 2, rowsRead: 5, rowsWritten: 3 },
    "GET /api/investigations/ID": { queries: 3, rowsRead: 5, rowsWritten: 0 },
    "PATCH /api/profile": { queries: 3, rowsRead: 5, rowsWritten: 1 },
    "DELETE /api/investigations/ID": { queries: 2, rowsRead: 5, rowsWritten: 1 },
    "GET /api/me, signed in, 50 investigations": { queries: 2, rowsRead: 53, rowsWritten: 0 },
    "GET /api/investigations, 50 saved": { queries: 2, rowsRead: 103, rowsWritten: 0 },
    "POST /api/investigations, refused at the limit": { queries: 2, rowsRead: 54, rowsWritten: 0 },
    "POST /api/auth/logout": { queries: 2, rowsRead: 4, rowsWritten: 1 },
  });
});

// The reads from GitHub, with the real provider and reads against the
// network stand-in: one run of two attempts, its latest with two jobs.
test("each read's D1 cost", async () => {
  const meter = metered((env as unknown as Bindings).DB);
  const r = harness({ provider: "network", bindings: { DB: meter.db } });
  const run = sampleRun({ runId: 9100 });
  for (const a of run.attempts) for (const j of a.jobs) j.id += 20000;
  r.network.addRun(run);
  const b = r.browser();
  const user = newUser();
  await b.signIn(user);
  const made = await b.json("POST", "/api/investigations", { title: "t", runUrl: `https://github.com/${run.owner}/${run.repo}/actions/runs/${run.runId}` });
  const { id } = ((await made.json()) as { investigation: { id: string } }).investigation;
  const costs: Record<string, Cost> = {};
  const cost = async <T>(name: string, step: () => Promise<T>): Promise<T> => {
    meter.take();
    const out = await step();
    const m = meter.take();
    costs[name] = { queries: m.queries, rowsRead: m.rowsRead, rowsWritten: m.rowsWritten };
    return out;
  };
  const start = await cost("GET .../run/authorize", () => b.get(`/api/investigations/${id}/run/authorize`, { site: "same-origin" }));
  await cost("callback, a read", () => b.get("", { url: r.network.approve(start.headers.get("Location") ?? "", user), site: "cross-site" }));
  await cost("POST .../run", () => b.request("POST", `/api/investigations/${id}/run`));
  await cost("GET /api/investigations/ID, read", () => b.get(`/api/investigations/${id}`));
  const logStart = await cost("GET .../jobs/JOB/log/authorize", () => b.get(`/api/investigations/${id}/jobs/100022/log/authorize`, { site: "same-origin" }));
  await b.get("", { url: r.network.approve(logStart.headers.get("Location") ?? "", user), site: "cross-site" });
  const log = await cost("POST .../jobs/JOB/log", () => b.request("POST", `/api/investigations/${id}/jobs/100022/log`));
  expect(log.status).toBe(200);
  await cost("PATCH /api/investigations/ID", () => b.json("PATCH", `/api/investigations/${id}`, { selectedJobId: 100022 }));
  await cost("DELETE /api/investigations/ID, read", () => b.request("DELETE", `/api/investigations/${id}`));
  // Observed with the pinned Miniflare (see the top of this file).
  expect(costs).toEqual({
    "GET .../run/authorize": { queries: 2, rowsRead: 4, rowsWritten: 0 },
    "callback, a read": { queries: 0, rowsRead: 0, rowsWritten: 0 },
    "POST .../run": { queries: 5, rowsRead: 9, rowsWritten: 3 },
    "GET /api/investigations/ID, read": { queries: 3, rowsRead: 6, rowsWritten: 0 },
    "GET .../jobs/JOB/log/authorize": { queries: 2, rowsRead: 5, rowsWritten: 0 },
    "POST .../jobs/JOB/log": { queries: 3, rowsRead: 7, rowsWritten: 2 },
    "PATCH /api/investigations/ID": { queries: 5, rowsRead: 10, rowsWritten: 1 },
    "DELETE /api/investigations/ID, read": { queries: 2, rowsRead: 10, rowsWritten: 3 },
  });
  expect(r.expectNoSecrets()).toBeGreaterThan(5);
});

// The largest snapshot a read can keep: LIMITS.jobsListedMax jobs, all
// failed, each with LIMITS.failedStepsMax failed steps, and every name at its
// cut, made of quotation marks, which JSON writes as two bytes each. It must
// stay within the bound the code and migrations/0002 enforce (and so below
// D1's 2,000,000-byte row limit), so that no run GitHub can describe is
// refused for its size.
test("a run snapshot at every field's limit, for the most jobs listed, stays within the stored bound", () => {
  const target = { owner: "a".repeat(39), repo: "b".repeat(100), runId: 9_007_199_254_740_000 };
  const long = '"'.repeat(400);
  const time = "2026-12-05T02:03:16.123456789+05:30";
  const facts = runFacts(
    {
      id: target.runId,
      run_attempt: 999,
      repository: { full_name: `${target.owner}/${target.repo}`, private: false, visibility: "public" },
      head_sha: "f".repeat(40),
      status: "completed",
      conclusion: "failure",
      display_title: long,
      name: long,
      path: long,
      head_branch: long,
      event: "push",
      run_started_at: time,
    },
    target,
  );
  const jobs = [];
  for (let p = 0; p < LIMITS.jobsListedMax / 100; p++) {
    const page = jobsPage(
      {
        total_count: LIMITS.jobsListedMax,
        jobs: Array.from({ length: 100 }, (_, i) => ({
          id: 9_007_199_254_000_000 + p * 100 + i,
          run_id: target.runId,
          run_attempt: 999,
          name: long,
          status: "completed",
          conclusion: "failure",
          started_at: time,
          completed_at: time,
          steps: Array.from({ length: 50 }, (_, n) => ({ number: 99_999 - n, name: long, conclusion: "failure" })),
        })),
      },
      target,
      999,
    );
    jobs.push(...page.jobs);
  }
  expect(jobs.length).toBe(LIMITS.jobsListedMax);
  expect(jobs.every((j) => j.failedSteps.length === LIMITS.failedStepsMax)).toBe(true);
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot(Date.UTC(2026, 11, 7), facts, 999, jobs, 9_007_199_254_740_991))).byteLength;
  expect(bytes).toBeLessThanOrEqual(SNAPSHOT_BYTES_MAX);
  // Close to it: the case above is the largest, not a small one.
  expect(bytes).toBeGreaterThan(0.85 * SNAPSHOT_BYTES_MAX);
});

