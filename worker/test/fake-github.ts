// A stand-in for GitHub at the network, for tests only: a fetch function
// that answers the requests the real provider (src/github.ts) and the real
// reads (src/actions.ts) send, the way GitHub's documentation says GitHub
// answers them. It is not GitHub, and nothing it does shows what GitHub
// does; it checks what the Worker sends (the App's credentials, one-time
// codes with PKCE S256, bearer tokens that revocation ends, no token sent to
// the log host) and records every secret it hands out so that tests can
// look for them where they must not be. Its runs, jobs and logs are made up.
//
// It runs in the Workers runtime: in the vitest pool, and in the local
// end-to-end Worker (test/e2e/worker.ts), where the browser cannot reach
// this object, so a one-time code can also be derived from the PKCE
// challenge ("derived codes"; see approveDerived).
import { codeChallenge, randomToken } from "../src/session.ts";
import type { GitHubUser } from "../src/provider.ts";

export const LOG_HOST = "productionresultssa7.blob.core.windows.net";

export type StepFixture = { number: number; name: string; conclusion: string | null };
export type JobFixture = {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  steps?: StepFixture[];
  // The log's bytes; a job without one answers 404 at the log endpoint.
  log?: Uint8Array;
};
export type AttemptFixture = { attempt: number; status: string; conclusion: string | null; jobs: JobFixture[] };
export type RunFixture = {
  owner: string;
  repo: string;
  runId: number;
  private?: boolean;
  title: string;
  workflowName: string;
  path: string;
  event: string;
  branch: string;
  headSha: string;
  attempts: AttemptFixture[];
};

type Grant = { user: GitHubUser; challenge: string; redirectUri: string; used: boolean };
export type Recorded = { method: string; url: string; headers: Record<string, string>; body: string };
// An answer that replaces the stand-in's own for a request it matches.
export type Override = (request: Recorded) => Response | null | Promise<Response | null>;

const AUTHORIZE = "https://github.com/login/oauth/authorize";
const TIME = "2026-12-05T10:00:00Z";

export class FakeGitHub {
  readonly clientId: string;
  readonly clientSecret: string;
  // Every request the Worker sent, in order.
  readonly requests: Recorded[] = [];
  // Everything secret it issued or received: codes, verifiers, tokens,
  // refresh tokens and signed log addresses.
  readonly secrets: string[] = [];
  readonly exchanges: { code: string; codeVerifier: string; redirectUri: string }[] = [];
  // The one-time codes it issued, and the signatures of the log addresses.
  readonly codes: string[] = [];
  readonly signatures: string[] = [];
  readonly revoked: string[] = [];
  // Requests to the log host that carried an Authorization header.
  readonly leakedToLogHost: string[] = [];
  readonly runs = new Map<string, RunFixture>();
  overrides: Override[] = [];
  // Who a derived code signs in, and the callback it must name (end-to-end
  // use only).
  derived: { user: GitHubUser; redirectUri: string } | null = null;
  #grants = new Map<string, Grant>();
  #tokens = new Map<string, GitHubUser>();
  #signed = new Map<string, number>();

  constructor(clientId: string, clientSecret: string) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
  }

  addRun(run: RunFixture): void {
    this.runs.set(`${run.owner}/${run.repo}/${run.runId}`.toLowerCase(), run);
  }

  // What GitHub would do when the user approves: the callback address with
  // a new one-time code and the state, unchanged.
  approve(authorizeLocation: string, user: GitHubUser): string {
    const url = this.#checkAuthorize(authorizeLocation);
    const code = randomToken(10);
    this.secrets.push(code);
    this.codes.push(code);
    this.#grants.set(code, { user, challenge: url.searchParams.get("code_challenge") ?? "", redirectUri: url.searchParams.get("redirect_uri") ?? "", used: false });
    const back = new URL(url.searchParams.get("redirect_uri") ?? "");
    back.searchParams.set("code", code);
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    return back.toString();
  }

  // What GitHub would do when the user declines.
  decline(authorizeLocation: string): string {
    const url = this.#checkAuthorize(authorizeLocation);
    const back = new URL(url.searchParams.get("redirect_uri") ?? "");
    back.searchParams.set("error", "access_denied");
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    return back.toString();
  }

  #checkAuthorize(location: string): URL {
    const url = new URL(location);
    if (url.origin + url.pathname !== AUTHORIZE) throw new Error("not GitHub's authorize address");
    if (url.searchParams.get("client_id") !== this.clientId) throw new Error("another client ID");
    if (url.searchParams.get("code_challenge_method") !== "S256") throw new Error("PKCE S256 was not asked for");
    if (!/^[A-Za-z0-9_-]{43}$/.test(url.searchParams.get("code_challenge") ?? "")) throw new Error("no S256 code challenge");
    return url;
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = init.body === undefined || init.body === null ? "" : init.body instanceof URLSearchParams ? init.body.toString() : String(init.body);
    const recorded: Recorded = { method: init.method ?? "GET", url: input, headers, body };
    this.requests.push(recorded);
    if (init.redirect !== "manual") return new Response("the Worker must not follow redirects", { status: 599 });
    for (const override of this.overrides) {
      const answer = await override(recorded);
      if (answer) return answer;
    }
    return this.#answer(recorded);
  };

  async #answer(r: Recorded): Promise<Response> {
    const url = new URL(r.url);
    if (url.host === LOG_HOST) return this.#logFile(r, url);
    if (r.url === "https://github.com/login/oauth/access_token" && r.method === "POST") return this.#exchange(r);
    if (url.origin !== "https://api.github.com") return new Response("unknown host", { status: 599 });
    if (r.method === "DELETE" && url.pathname === `/applications/${this.clientId}/token`) return this.#revoke(r);
    const user = this.#bearer(r);
    if (!user) return json({ message: "Bad credentials" }, 401);
    if (r.method !== "GET") return json({ message: "Not Found" }, 404);
    if (url.pathname === "/user") return json({ login: user.login, id: user.id, name: user.name, type: "User", site_admin: false });
    return this.#actions(url);
  }

  async #exchange(r: Recorded): Promise<Response> {
    const form = new URLSearchParams(r.body);
    const p = { code: form.get("code") ?? "", codeVerifier: form.get("code_verifier") ?? "", redirectUri: form.get("redirect_uri") ?? "" };
    this.exchanges.push(p);
    this.secrets.push(p.codeVerifier);
    if (form.get("client_id") !== this.clientId || form.get("client_secret") !== this.clientSecret) return json({ error: "incorrect_client_credentials" });
    let grant = this.#grants.get(p.code);
    if (!grant && this.derived && /^e2e-[A-Za-z0-9_-]{43}$/.test(p.code)) {
      // A derived code: "e2e-" and the challenge it stands for. Once used,
      // it is refused like any other.
      grant = { user: this.derived.user, challenge: p.code.slice(4), redirectUri: this.derived.redirectUri, used: false };
      this.#grants.set(p.code, grant);
    }
    if (!grant || grant.used) return json({ error: "bad_verification_code" });
    grant.used = true;
    if (p.redirectUri !== grant.redirectUri) return json({ error: "redirect_uri_mismatch" });
    if ((await codeChallenge(p.codeVerifier)) !== grant.challenge) return json({ error: "bad_verification_code" });
    const token = `ghu_${randomToken(27).replace(/[-_]/g, "x")}`;
    const refresh = `ghr_${randomToken(54).replace(/[-_]/g, "x")}`;
    this.secrets.push(token, refresh);
    this.#tokens.set(token, grant.user);
    return json({ access_token: token, expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600, token_type: "bearer", scope: "" });
  }

  #revoke(r: Recorded): Response {
    if (r.headers.authorization !== `Basic ${btoa(`${this.clientId}:${this.clientSecret}`)}`) return json({ message: "Requires authentication" }, 401);
    let token: unknown;
    try {
      token = (JSON.parse(r.body) as Record<string, unknown>).access_token;
    } catch {
      return json({ message: "Problems parsing JSON" }, 400);
    }
    if (typeof token !== "string" || !this.#tokens.delete(token)) return json({ message: "Validation Failed" }, 422);
    this.revoked.push(token);
    return new Response(null, { status: 204 });
  }

  #bearer(r: Recorded): GitHubUser | null {
    const auth = r.headers.authorization ?? "";
    return auth.startsWith("Bearer ") ? (this.#tokens.get(auth.slice(7)) ?? null) : null;
  }

  #actions(url: URL): Response {
    const m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/(.+)$/.exec(url.pathname);
    if (!m) return json({ message: "Not Found" }, 404);
    const [, owner, repo, rest] = m;
    let parts: RegExpExecArray | null;
    if ((parts = /^runs\/([0-9]+)$/.exec(rest))) {
      const run = this.#run(owner, repo, Number(parts[1]));
      return run ? json(runJson(run, run.attempts[run.attempts.length - 1])) : json({ message: "Not Found" }, 404);
    }
    if ((parts = /^runs\/([0-9]+)\/attempts\/([0-9]+)$/.exec(rest))) {
      const run = this.#run(owner, repo, Number(parts[1]));
      const attempt = run?.attempts.find((a) => a.attempt === Number(parts?.[2]));
      return run && attempt ? json(runJson(run, attempt)) : json({ message: "Not Found" }, 404);
    }
    if ((parts = /^runs\/([0-9]+)\/attempts\/([0-9]+)\/jobs$/.exec(rest))) {
      const run = this.#run(owner, repo, Number(parts[1]));
      const attempt = run?.attempts.find((a) => a.attempt === Number(parts?.[2]));
      if (!run || !attempt) return json({ message: "Not Found" }, 404);
      const perPage = Math.min(100, Number(url.searchParams.get("per_page") ?? "30"));
      const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
      const jobs = attempt.jobs.slice((page - 1) * perPage, page * perPage).map((j) => jobJson(run, attempt, j));
      return json({ total_count: attempt.jobs.length, jobs });
    }
    if ((parts = /^jobs\/([0-9]+)(\/logs)?$/.exec(rest))) {
      const id = Number(parts[1]);
      for (const run of this.runs.values()) {
        if (run.owner.toLowerCase() !== owner.toLowerCase() || run.repo.toLowerCase() !== repo.toLowerCase()) continue;
        for (const attempt of run.attempts) {
          const job = attempt.jobs.find((j) => j.id === id);
          if (!job) continue;
          if (!parts[2]) return json(jobJson(run, attempt, job));
          if (!job.log) return json({ message: "Not Found" }, 404);
          // The signed address of the log file: a credential for a minute.
          const sig = randomToken(24);
          const location = `https://${LOG_HOST}/actions-results/${randomToken(12)}/logs/job/job-logs.txt?rsct=text%2Fplain&se=2026-12-05T10%3A01%3A00Z&sig=${sig}&sp=r&spr=https&sr=b&sv=2025-01-05`;
          this.secrets.push(location, sig);
          this.signatures.push(sig);
          this.#signed.set(sig, id);
          return new Response(null, { status: 302, headers: { Location: location } });
        }
      }
      return json({ message: "Not Found" }, 404);
    }
    return json({ message: "Not Found" }, 404);
  }

  // A private repository's run is answered too, as it would be for a
  // collaborator's token, so that the Worker's own refusal is what is
  // tested.
  #run(owner: string, repo: string, runId: number): RunFixture | null {
    return this.runs.get(`${owner}/${repo}/${runId}`.toLowerCase()) ?? null;
  }

  #logFile(r: Recorded, url: URL): Response {
    if (r.headers.authorization !== undefined) {
      this.leakedToLogHost.push(r.headers.authorization);
      return new Response("<Error><Code>InvalidAuthenticationInfo</Code></Error>", { status: 400 });
    }
    const id = this.#signed.get(url.searchParams.get("sig") ?? "");
    const log = id === undefined ? undefined : this.#findJob(id)?.log;
    if (!log) return new Response("<Error><Code>AuthenticationFailed</Code></Error>", { status: 403 });
    return new Response(log.slice(), { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Content-Length": String(log.byteLength) } });
  }

  #findJob(id: number): JobFixture | undefined {
    for (const run of this.runs.values()) for (const a of run.attempts) for (const j of a.jobs) if (j.id === id) return j;
    return undefined;
  }

  // Whether a token can still read (it was issued and not revoked).
  live(token: string): boolean {
    return this.#tokens.has(token);
  }
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}

// GitHub's run object, with more fields than the Worker reads.
export function runJson(run: RunFixture, attempt: AttemptFixture): Record<string, unknown> {
  const repoUrl = `https://api.github.com/repos/${run.owner}/${run.repo}`;
  return {
    id: run.runId,
    name: run.workflowName,
    node_id: "WFR_fixture",
    head_branch: run.branch,
    head_sha: run.headSha,
    path: run.path,
    display_title: run.title,
    run_number: 7,
    event: run.event,
    status: attempt.status,
    conclusion: attempt.conclusion,
    workflow_id: 1234,
    url: `${repoUrl}/actions/runs/${run.runId}`,
    html_url: `https://github.com/${run.owner}/${run.repo}/actions/runs/${run.runId}`,
    created_at: TIME,
    updated_at: TIME,
    run_attempt: attempt.attempt,
    run_started_at: TIME,
    jobs_url: `${repoUrl}/actions/runs/${run.runId}/jobs`,
    logs_url: `${repoUrl}/actions/runs/${run.runId}/logs`,
    repository: {
      id: 99,
      name: run.repo,
      full_name: `${run.owner}/${run.repo}`,
      private: run.private === true,
      visibility: run.private ? "private" : "public",
      owner: { login: run.owner, id: 98, type: "Organization" },
      html_url: `https://github.com/${run.owner}/${run.repo}`,
    },
    head_repository: { id: 99, full_name: `${run.owner}/${run.repo}`, private: run.private === true },
  };
}

export function jobJson(run: RunFixture, attempt: AttemptFixture, job: JobFixture): Record<string, unknown> {
  const repoUrl = `https://api.github.com/repos/${run.owner}/${run.repo}`;
  return {
    id: job.id,
    run_id: run.runId,
    run_url: `${repoUrl}/actions/runs/${run.runId}`,
    run_attempt: attempt.attempt,
    node_id: "CR_fixture",
    head_sha: run.headSha,
    url: `${repoUrl}/actions/jobs/${job.id}`,
    html_url: `https://github.com/${run.owner}/${run.repo}/actions/runs/${run.runId}/job/${job.id}`,
    status: job.status,
    conclusion: job.conclusion,
    created_at: TIME,
    started_at: TIME,
    completed_at: job.status === "completed" ? "2026-12-05T10:04:00Z" : null,
    name: job.name,
    steps: (job.steps ?? []).map((s) => ({ name: s.name, status: "completed", conclusion: s.conclusion, number: s.number, started_at: TIME, completed_at: TIME })),
    check_run_url: `${repoUrl}/check-runs/${job.id}`,
    labels: ["ubuntu-latest"],
    runner_id: 1,
    runner_name: "GitHub Actions 1",
    workflow_name: run.workflowName,
    head_branch: run.branch,
  };
}

// A small made-up run: attempt 1 with two failed jobs and one that passed,
// attempt 2 (the latest) with one failed job. The logs are made up too.
export function sampleRun(overrides: Partial<RunFixture> = {}): RunFixture {
  const encoder = new TextEncoder();
  const log = (lines: string[]) => encoder.encode(lines.join("\n") + "\n");
  return {
    owner: "example-org",
    repo: "example-repo",
    runId: 7001,
    title: "Fix the parser",
    workflowName: "CI",
    path: ".github/workflows/ci.yml",
    event: "push",
    branch: "main",
    headSha: "0123456789abcdef0123456789abcdef01234567",
    attempts: [
      {
        attempt: 1,
        status: "completed",
        conclusion: "failure",
        jobs: [
          { id: 80011, name: "build", status: "completed", conclusion: "success", steps: [{ number: 1, name: "Set up job", conclusion: "success" }] },
          {
            id: 80012,
            name: "test (unit)",
            status: "completed",
            conclusion: "failure",
            steps: [
              { number: 1, name: "Set up job", conclusion: "success" },
              { number: 4, name: "Run tests", conclusion: "failure" },
              { number: 5, name: "Upload report", conclusion: "skipped" },
            ],
            log: log([
              "2026-12-05T10:00:01.0000000Z ##[group]Run npm test",
              "2026-12-05T10:00:02.0000000Z > example@1.0.0 test",
              "2026-12-05T10:00:03.0000000Z FAIL src/parser.test.js",
              "2026-12-05T10:00:03.1000000Z   expected 3 tokens, got 2",
              "2026-12-05T10:00:04.0000000Z ##[error]Process completed with exit code 1.",
            ]),
          },
          { id: 80013, name: "test (integration)", status: "completed", conclusion: "failure", steps: [{ number: 3, name: "Run integration tests", conclusion: "failure" }], log: log(["2026-12-05T10:00:01.0000000Z ##[error]Timed out"]) },
        ],
      },
      {
        attempt: 2,
        status: "completed",
        conclusion: "failure",
        jobs: [
          { id: 80021, name: "build", status: "completed", conclusion: "success" },
          {
            id: 80022,
            name: "test (unit)",
            status: "completed",
            conclusion: "failure",
            steps: [{ number: 4, name: "Run tests", conclusion: "failure" }],
            log: log(["2026-12-05T10:10:01.0000000Z FAIL src/parser.test.js", "2026-12-05T10:10:02.0000000Z ##[error]Process completed with exit code 1."]),
          },
        ],
      },
    ],
    ...overrides,
  };
}
