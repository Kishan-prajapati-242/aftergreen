// The local end-to-end Worker, for npm run test:e2e (test/e2e/run.mjs) only:
// the real app (src/app.ts) with the real GitHub provider and reads, whose
// requests go to the GitHub stand-in (test/fake-github.ts) inside this
// Worker instead of the network. Its App client ID and secret are made-up
// constants, so no real credential is used even if one is set. It is never
// deployed, and scripts/check-bundles.mjs checks that the Worker bundle holds
// none of it.
//
// GET /__e2e/state gives the test what the stand-in recorded, its made-up
// secrets included, so that the test can look for them where they must not
// be, and the made-up logs' sizes and SHA-256, so that it can check what
// the page shows.
import { gitHubReads } from "../../src/actions.ts";
import { createApp, type Bindings } from "../../src/app.ts";
import { gitHubProvider } from "../../src/github.ts";
import { shapedLog } from "../../../web/scripts/shaped-log.ts";
import { FakeGitHub, sampleRun, type RunFixture } from "../fake-github.ts";

const CLIENT_ID = "Iv23liE2eTestOnly000";
const CLIENT_SECRET = "e2e-made-up-client-secret-not-a-credential";
const ORIGIN = "http://localhost:8790";
const USER = { id: 4242, login: "e2e-user", name: "E2E User" };

const fake = new FakeGitHub(CLIENT_ID, CLIENT_SECRET);
fake.derived = { user: USER, redirectUri: `${ORIGIN}/api/auth/callback` };
fake.addRun(sampleRun());
fake.addRun(longRun());
fake.addRun(shapedRun());
// Job 90013's log link is answered four seconds late, so that the test can
// leave the page while the read still holds its token (run.mjs, step 7).
const SLOW_JOB = 90013;
fake.overrides = [
  async (r) => {
    if (new URL(r.url).pathname.endsWith(`/actions/jobs/${SLOW_JOB}/logs`)) await new Promise((done) => setTimeout(done, 4000));
    return null;
  },
];

const app = createApp({
  provider: () => gitHubProvider({ GITHUB_CLIENT_ID: CLIENT_ID, GITHUB_CLIENT_SECRET: CLIENT_SECRET }, fake.fetch),
  reads: gitHubReads(fake.fetch),
  now: () => Date.now(),
});

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).pathname === "/__e2e/state") return Response.json(await state());
    return app.fetch(request, env, ctx);
  },
};

async function state() {
  const logs = [];
  for (const run of fake.runs.values()) {
    for (const attempt of run.attempts) {
      for (const job of attempt.jobs) {
        if (!job.log) continue;
        const digest = await crypto.subtle.digest("SHA-256", job.log.slice().buffer);
        logs.push({
          runId: run.runId,
          attempt: attempt.attempt,
          jobId: job.id,
          name: job.name,
          bytes: job.log.byteLength,
          sha256: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
        });
      }
    }
  }
  const tokens = fake.secrets.filter((s) => s.startsWith("ghu_"));
  const refresh = fake.secrets.filter((s) => s.startsWith("ghr_"));
  const holds = (r: (typeof fake.requests)[number], t: string) => r.url.includes(t) || r.body.includes(t) || Object.values(r.headers).some((v) => v.includes(t));
  return {
    user: USER,
    // Never anywhere outside the Worker: tokens, refresh tokens, signed log
    // addresses and their signatures.
    never: [...fake.secrets.filter((s) => s.startsWith("ghu_") || s.startsWith("ghr_") || s.startsWith("https://")), ...fake.signatures],
    // Only in the sign-in and read cookies, and the code also in GitHub's
    // callback address.
    verifiers: fake.exchanges.map((e) => e.codeVerifier),
    codes: fake.exchanges.map((e) => e.code),
    issued: tokens.length,
    live: tokens.filter((t) => fake.live(t)).length,
    revoked: fake.revoked.length,
    // Refresh tokens the stand-in issued, and requests that carried one.
    refreshIssued: refresh.length,
    refreshSent: fake.requests.filter((r) => refresh.some((t) => holds(r, t))).length,
    leakedToLogHost: fake.leakedToLogHost.length,
    // Method, host and path of each request the Worker sent, without the
    // query.
    requests: fake.requests.map((r) => {
      const u = new URL(r.url);
      return `${r.method} ${u.host}${u.host === "productionresultssa7.blob.core.windows.net" ? "/(signed path)" : u.pathname}`;
    }),
    logs,
  };
}

// A made-up run whose first attempt has two failed jobs with logs long
// enough to need more than one page of lines. Every line is invented.
function longRun(): RunFixture {
  const esc = String.fromCharCode(0x1b);
  const check = String.fromCodePoint(0x2713);
  const override = String.fromCodePoint(0x202e);
  const encoder = new TextEncoder();
  const log = (seed: number, failures: string[]) => {
    const lines: string[] = [];
    const add = (s: string) => {
      const i = lines.length;
      lines.push(`2026-12-05T10:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.${String(i % 1000).padStart(3, "0")}0000Z ${s}`);
    };
    add("##[group]Run actions/checkout@v4");
    add("Syncing repository: example-org/example-repo");
    add("##[endgroup]");
    add("##[group]Run npm ci");
    add("added 812 packages, and audited 813 packages in 14s");
    add("##[endgroup]");
    add("##[group]Run npm test");
    add("> example@1.0.0 test");
    add("> node --test");
    for (let n = 1; n <= 1180; n++) add(`  ${check} parser case ${n + seed} (${(n * 7) % 13} ms)`);
    for (const f of failures) add(f);
    add(`${esc}[31mError: 1 test failed${esc}[0m`);
    add(`A made-up line holding a right-to-left override: ${override}abc`);
    add(`A made-up long line: ${"lorem ipsum dolor sit amet ".repeat(12).trim()}`);
    add("##[error]Process completed with exit code 1.");
    return encoder.encode(lines.join("\n") + "\n");
  };
  return sampleRun({
    runId: 7002,
    title: "Tokenize quoted strings",
    attempts: [
      {
        attempt: 1,
        status: "completed",
        conclusion: "failure",
        jobs: [
          { id: 90011, name: "lint", status: "completed", conclusion: "success" },
          {
            id: 90012,
            name: "test (node 22)",
            status: "completed",
            conclusion: "failure",
            steps: [
              { number: 1, name: "Set up job", conclusion: "success" },
              { number: 4, name: "Run npm test", conclusion: "failure" },
            ],
            log: log(0, ["not ok 1181 - tokenizer splits a quoted string", "  expected: 3", "  actual: 2", "# fail 1", "npm error code 1"]),
          },
          {
            id: 90013,
            name: "test (node 20)",
            status: "completed",
            conclusion: "failure",
            steps: [{ number: 4, name: "Run npm test", conclusion: "failure" }],
            log: log(5000, ["FAIL src/tokenizer.test.js", "TypeError: Cannot read properties of undefined (reading 'length')"]),
          },
          { id: 90014, name: "deploy", status: "completed", conclusion: "skipped" },
        ],
      },
    ],
  });
}

// A made-up run whose one failed job has a log shaped like a real one
// (web/scripts/shaped-log.ts): about the size and line count of a real
// Playwright job's log, every line invented, with invented secrets.
function shapedRun(): RunFixture {
  return sampleRun({
    runId: 7003,
    title: "Navigate without a reload",
    attempts: [
      {
        attempt: 1,
        status: "completed",
        conclusion: "failure",
        jobs: [
          { id: 90020, name: "lint", status: "completed", conclusion: "success" },
          {
            id: 90021,
            name: "test (chromium)",
            status: "completed",
            conclusion: "failure",
            steps: [{ number: 6, name: "Run npm run test -- --project=chromium", conclusion: "failure" }],
            log: shapedLog(1),
          },
        ],
      },
    ],
  });
}
