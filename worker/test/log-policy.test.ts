// The log redirect and download rules (src/log-policy.ts), and the checks
// on GitHub's run and job answers (src/snapshot.ts). Pure functions, so
// nothing here talks to anything.
import { describe, expect, test } from "vitest";
import { MAX_LOCATION, allowedLogHost, checkLogRedirect, readBounded } from "../src/log-policy.ts";
import { enumWord, isoTime, jobsPage, runFacts, safeText, storedSnapshot } from "../src/snapshot.ts";

const TOKEN = `ghu_${"Ab3d".repeat(9)}`;
const GOOD = "https://productionresultssa7.blob.core.windows.net/actions-results/abc/logs/job/job-logs.txt?sig=x%2By&se=2026-12-05T10%3A01%3A00Z";

describe("the log hosts", () => {
  test("are exactly productionresultssa0-19, 30-49 and 100-199 under blob.core.windows.net", () => {
    for (const n of [0, 7, 19, 30, 49, 100, 150, 199]) expect(allowedLogHost(`productionresultssa${n}.blob.core.windows.net`), String(n)).toBe(true);
    for (const n of ["20", "29", "50", "99", "200", "999", "1000", "00", "07", "-1", "", "1a", "+1"]) expect(allowedLogHost(`productionresultssa${n}.blob.core.windows.net`), n).toBe(false);
    for (const host of [
      "productionresultssa7.blob.core.windows.net.evil.test",
      "evilproductionresultssa7.blob.core.windows.net",
      "productionresultssa7.blob.core.windows.com",
      "x.productionresultssa7.blob.core.windows.net",
      "results-receiver.actions.githubusercontent.com",
      "pipelines.actions.githubusercontent.com",
      "blob.core.windows.net",
    ]) {
      expect(allowedLogHost(host), host).toBe(false);
    }
  });
});

describe("the log redirect", () => {
  test("is followed only to an allowed host over HTTPS on the default port, without user information", () => {
    const ok = checkLogRedirect(GOOD, TOKEN);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.host).toBe("productionresultssa7.blob.core.windows.net");
    // Uppercase in the host is the same host.
    expect(checkLogRedirect(GOOD.replace("productionresultssa7", "ProductionResultsSA7"), TOKEN).ok).toBe(true);
    const cases: [string | null, string][] = [
      [null, "no-location"],
      ["", "no-location"],
      ["/relative/path", "not-absolute"],
      ["//productionresultssa7.blob.core.windows.net/x", "not-absolute"],
      [GOOD.replace("https:", "http:"), "not-https"],
      [GOOD.replace("https://", "https://user:pw@"), "user-info"],
      [GOOD.replace("https://", "https://user@"), "user-info"],
      [GOOD.replace(".net/", ".net:443/"), "port"],
      [GOOD.replace(".net/", ".net:8443/"), "port"],
      [GOOD.replace("productionresultssa7", "productionresultssa20"), "host"],
      [GOOD.replace("productionresultssa7.", "productionresultssa7%2E"), "host"],
      [GOOD.replace(".net/", ".net./"), "host"],
      [GOOD.replace("https://", "https:"), "not-absolute"],
      [GOOD.replace("https://", "https:/"), "not-absolute"],
      [GOOD.replace(".net/", ".net" + String.fromCharCode(0x5c)), "not-absolute"],
      ["https://127.0.0.1/x", "host"],
      ["https://[::1]/x", "host"],
      ["https://evil.test/?h=productionresultssa7.blob.core.windows.net", "host"],
      [`${GOOD} x`, "not-printable"],
      [`${GOOD}\tx`, "not-printable"],
      [`${GOOD}${String.fromCharCode(0xe9)}`, "not-printable"],
      [`${GOOD}&a=${"x".repeat(MAX_LOCATION)}`, "too-long"],
      [`${GOOD}&t=${TOKEN}`, "holds-token"],
      [`${GOOD}&t=${TOKEN.slice(8, 24)}`, "holds-token"],
      // The collector's rule: any 12 characters after the prefix, in any case.
      [`${GOOD}&t=${TOKEN.slice(4, 16)}`, "holds-token"],
      [`${GOOD}&t=${TOKEN.slice(-12)}`, "holds-token"],
      [`${GOOD}&t=${TOKEN.slice(10, 22).toLowerCase()}`, "holds-token"],
      [`${GOOD}&t=${TOKEN.slice(10, 22).toUpperCase()}`, "holds-token"],
    ];
    for (const [location, reason] of cases) {
      const r = checkLogRedirect(location, TOKEN);
      expect(r, String(location).slice(0, 80)).toEqual({ ok: false, reason });
    }
  });

  test("is not refused for the token's public prefix or a piece shorter than 12", () => {
    expect(checkLogRedirect(`${GOOD}&p=ghu_`, TOKEN).ok).toBe(true);
    expect(checkLogRedirect(`${GOOD}&t=${TOKEN.slice(4, 15)}`, TOKEN).ok).toBe(true);
  });
});

function streamOf(chunks: Uint8Array[], options: { failAfter?: number } = {}) {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.failAfter !== undefined && i === options.failAfter) {
        controller.error(new Error("connection reset"));
        return;
      }
      if (i === chunks.length) controller.close();
      else controller.enqueue(chunks[i++]);
    },
  });
}

const bytes = (n: number, fill = 0x61) => new Uint8Array(n).fill(fill);

describe("the log body", () => {
  test("is complete only when it ends at the declared length, without an encoding", async () => {
    const r = await readBounded(new Response(streamOf([bytes(5), bytes(5)]), { headers: { "Content-Length": "10" } }), 100);
    expect(r).toMatchObject({ ok: true, extent: "complete", declaredBytes: 10 });
    if (r.ok) expect(r.bytes.byteLength).toBe(10);
    // No declared length, another one, or an encoding: its end is not known.
    expect(await readBounded(new Response(streamOf([bytes(10)])), 100)).toMatchObject({ ok: true, extent: "partial", declaredBytes: null });
    expect(await readBounded(new Response(streamOf([bytes(10)]), { headers: { "Content-Length": "12" } }), 100)).toMatchObject({ ok: true, extent: "partial", declaredBytes: 12 });
    expect(await readBounded(new Response(streamOf([bytes(10)]), { headers: { "Content-Length": "10", "Content-Encoding": "gzip" } }), 100)).toMatchObject({
      ok: true,
      extent: "partial",
    });
    // An empty log that says it is empty is complete.
    expect(await readBounded(new Response(streamOf([]), { headers: { "Content-Length": "0" } }), 100)).toMatchObject({ ok: true, extent: "complete", declaredBytes: 0 });
  });

  test("past the limit, keeps the first bytes, reads no further and is a prefix", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(bytes(40, 0x62));
      },
    });
    const r = await readBounded(new Response(endless, { headers: { "Content-Length": "999999" } }), 100);
    expect(r).toMatchObject({ ok: true, extent: "prefix", declaredBytes: 999999 });
    if (r.ok) {
      expect(r.bytes.byteLength).toBe(100);
      expect(r.bytes.every((b) => b === 0x62)).toBe(true);
    }
    expect(pulled).toBeLessThanOrEqual(4);
  });

  test("a transfer that fails part way is partial; one that fails before any byte gives nothing", async () => {
    const r = await readBounded(new Response(streamOf([bytes(30), bytes(30)], { failAfter: 1 }), { headers: { "Content-Length": "60" } }), 100);
    expect(r).toMatchObject({ ok: true, extent: "partial" });
    if (r.ok) expect(r.bytes.byteLength).toBe(30);
    expect(await readBounded(new Response(streamOf([bytes(30)], { failAfter: 0 })), 100)).toEqual({ ok: false, reason: "transfer-failed" });
  });
});

describe("GitHub's text", () => {
  test("is shown safely: invisible and direction-changing characters named, cut at 200 bytes", () => {
    const rlo = String.fromCodePoint(0x202e);
    const zwsp = String.fromCodePoint(0x200b);
    const bell = String.fromCodePoint(7);
    expect(safeText(`build ${rlo}gnp.exe`)).toBe("build [U+202E]gnp.exe");
    expect(safeText(`a${zwsp}b${bell}c`)).toBe("a[U+200B]b[U+0007]c");
    expect(safeText(`x${String.fromCharCode(0xd800)}y`)).toBe(`x${String.fromCharCode(0xfffd)}y`);
    expect(safeText("   ")).toBeNull();
    expect(safeText(12)).toBeNull();
    const long = safeText("é".repeat(150));
    expect(long?.endsWith("[cut]")).toBe(true);
    expect(new TextEncoder().encode(long?.replace("[cut]", "") ?? "").byteLength).toBe(200);
    expect(enumWord("completed")).toBe("completed");
    expect(enumWord("Completed")).toBe("unrecognized");
    expect(enumWord(null)).toBeNull();
    expect(isoTime("2026-12-05T10:00:00Z")).toBe("2026-12-05T10:00:00.000Z");
    expect(isoTime("yesterday")).toBeNull();
  });

  test("a run must be the one asked for, in the repository asked for, with a commit", () => {
    const target = { owner: "o", repo: "r", runId: 5 };
    const run = { id: 5, run_attempt: 2, head_sha: "a".repeat(40), status: "completed", conclusion: "failure", repository: { full_name: "O/R", private: false, visibility: "public" } };
    expect(runFacts(run, target)).toMatchObject({ attempt: 2, public: true, status: "completed", conclusion: "failure" });
    // The IDs and GitHub's own spelling of the name, kept for a bundle; null
    // when GitHub gives none in the expected form.
    expect(runFacts(run, target)).toMatchObject({ repositoryId: null, repositoryFullName: "O/R", workflowId: null });
    expect(runFacts({ ...run, workflow_id: 77, repository: { ...run.repository, id: 66 } }, target)).toMatchObject({ repositoryId: 66, workflowId: 77 });
    for (const [id, workflowId] of [[0, -1], ["66", "77"], [1.5, 2 ** 53]]) {
      expect(runFacts({ ...run, workflow_id: workflowId, repository: { ...run.repository, id } }, target)).toMatchObject({ repositoryId: null, workflowId: null });
    }
    expect(runFacts({ ...run, repository: { full_name: "o/r", private: true, visibility: "private" } }, target).public).toBe(false);
    expect(runFacts({ ...run, repository: { full_name: "o/r", private: false, visibility: "internal" } }, target).public).toBe(false);
    for (const bad of [
      { ...run, id: 6 },
      { ...run, run_attempt: 0 },
      { ...run, head_sha: "nope" },
      { ...run, repository: { full_name: "o/other", private: false } },
      { ...run, repository: { full_name: "o/r" } },
      { ...run, status: 3 },
      [],
      null,
    ]) {
      expect(() => runFacts(bad, target)).toThrow(/expected form/);
    }
  });

  test("a snapshot stored before the IDs were kept reads back without them, and a kept null stays null", () => {
    const old = { readAt: "2026-12-05T10:00:00.000Z", attempt: 1, latestAttempt: 1, headSha: "a".repeat(40), jobs: [], jobsTotal: 0 };
    const back = storedSnapshot(JSON.stringify(old));
    expect(back).toEqual(old);
    expect(Object.keys(JSON.parse(JSON.stringify(back)))).not.toContain("repositoryId");
    const kept = { ...old, repositoryId: 66, repositoryFullName: "O/R", workflowId: 77 };
    expect(storedSnapshot(JSON.stringify(kept))).toEqual(kept);
    const notGiven = { ...old, repositoryId: null, repositoryFullName: "O/R", workflowId: null };
    expect(storedSnapshot(JSON.stringify(notGiven))).toEqual(notGiven);
    expect(storedSnapshot("not json")).toBeNull();
    expect(storedSnapshot(JSON.stringify({ jobs: "none" }))).toBeNull();
  });

  test("every listed job must belong to the run and the attempt", () => {
    const target = { owner: "o", repo: "r", runId: 5 };
    const job = { id: 9, run_id: 5, run_attempt: 2, status: "completed", conclusion: "failure", name: "test", steps: [{ number: 3, name: "Run", conclusion: "failure" }] };
    const page = jobsPage({ total_count: 1, jobs: [job] }, target, 2);
    expect(page.jobs[0]).toEqual({
      id: 9,
      name: "test",
      status: "completed",
      conclusion: "failure",
      startedAt: null,
      completedAt: null,
      failedSteps: [{ number: 3, name: "Run" }],
      url: "https://github.com/o/r/actions/runs/5/job/9",
    });
    expect(() => jobsPage({ total_count: 1, jobs: [{ ...job, run_id: 6 }] }, target, 2)).toThrow();
    expect(() => jobsPage({ total_count: 1, jobs: [{ ...job, run_attempt: 1 }] }, target, 2)).toThrow();
    expect(() => jobsPage({ total_count: 1, jobs: [{ ...job, id: 0 }] }, target, 2)).toThrow();
    expect(() => jobsPage({ total_count: -1, jobs: [] }, target, 2)).toThrow();
    // Only a failed job keeps failed steps, at most five.
    const steps = Array.from({ length: 8 }, (_, i) => ({ number: i + 1, name: `s${i}`, conclusion: "failure" }));
    expect(jobsPage({ total_count: 1, jobs: [{ ...job, steps }] }, target, 2).jobs[0].failedSteps).toHaveLength(5);
    expect(jobsPage({ total_count: 1, jobs: [{ ...job, conclusion: "cancelled", steps }] }, target, 2).jobs[0].failedSteps).toEqual([]);
  });
});
