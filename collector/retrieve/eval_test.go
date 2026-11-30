package retrieve

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"aftergreen/collector/github"
	"aftergreen/collector/logbundle"
	"aftergreen/collector/source"
)

// The inputs of the synthetic evaluation in eval/retrieval. They are built
// here by the Go producers from the invented logs and source files below, and
// stored so that the evaluator and check_ranking.py read the same bytes.
// The scenario IDs are neutral on purpose; the relevance labels live only in
// eval/retrieval/queries.json, which no product code reads. Run with
// -update-eval to rewrite the inputs.

var updateEval = flag.Bool("update-eval", false, "rewrite the inputs of eval/retrieval")

const evalDir = "../../eval/retrieval"

const (
	evalShaFailed   = "3333333333333333333333333333333333333333"
	evalShaBaseline = "4444444444444444444444444444444444444444"
)

var evalOpt = logbundle.Options{EvidenceClass: "simulated", Tool: "aftergreen-test", APIVersion: "2026-03-10",
	CreatedAt: time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)}

type scenario struct {
	id                     string
	run                    int64 // the runs' IDs are run*100+2 (failed) and run*100+1 (baseline)
	failedLog, baselineLog []string
	sources                map[string]map[string]string // side -> file -> text
}

func repeatLines(format string, from, to int) []string {
	var out []string
	for i := from; i <= to; i++ {
		out = append(out, fmt.Sprintf(format, i))
	}
	return out
}

func joinLines(parts ...[]string) []string {
	var out []string
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

var checkoutHead = []string{
	"Current runner version: '2.329.0'",
	"##[group]Run actions/checkout@v4",
	"with:",
	"  repository: example-org/example-repo",
	"##[endgroup]",
}

var cleanupTail = []string{
	"Post job cleanup.",
	"[command]/usr/bin/git version",
	"git version 2.47.1",
	"Temporarily overriding HOME='/home/runner/work/_temp/9c1f' before making global git config changes",
	"Adding repository directory to the temporary git global config as a safe directory",
	"[command]/usr/bin/git config --global --add safe.directory /home/runner/work/example-repo/example-repo",
	"Cleaning up orphan processes",
}

func workflowWith(lines ...string) string {
	return "name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/checkout@v4\n" + strings.Join(lines, "\n") + "\n"
}

func scenarios() []scenario {
	manifest := func(ts string) string {
		return "{\n  \"name\": \"example-app\",\n  \"version\": \"1.0.0\",\n  \"scripts\": {\n    \"build\": \"tsc -p tsconfig.json\",\n    \"test\": \"node --test\"\n  },\n  \"devDependencies\": {\n    \"typescript\": \"" + ts + "\"\n  }\n}\n"
	}
	lock := func(v string) string {
		return "{\n  \"name\": \"example-app\",\n  \"version\": \"1.0.0\",\n  \"lockfileVersion\": 3,\n  \"requires\": true,\n  \"packages\": {\n    \"\": {\n      \"name\": \"example-app\",\n      \"version\": \"1.0.0\"\n    },\n    \"node_modules/typescript\": {\n      \"version\": \"" + v + "\",\n      \"resolved\": \"https://registry.npmjs.org/typescript/-/typescript-" + v + ".tgz\",\n      \"integrity\": \"sha512-EXAMPLE-typescript-" + strings.ReplaceAll(v, ".", "") + "\",\n      \"dev\": true\n    }\n  }\n}\n"
	}
	return []scenario{
		{
			id:  "case-a",
			run: 91,
			failedLog: joinLines(checkoutHead, []string{
				"##[group]Run actions/setup-node@v4",
				"with:",
				"  node-version: 18",
				"##[endgroup]",
				"Attempting to download 18.x...",
				"Acquiring 18.20.4 - x64 from https://github.com/actions/node-versions/releases/download/18.20.4-11111/node-18.20.4-linux-x64.tar.gz",
				"Extracting ...",
				"Adding to the cache ...",
				"Environment details",
				"  node: v18.20.4",
				"  npm: 10.7.0",
				"##[group]Run npm ci",
				"npm ci",
				"shell: /usr/bin/bash -e {0}",
				"##[endgroup]",
			}, repeatLines("npm http fetch GET 200 https://registry.npmjs.org/package-%02d 15ms (cache hit)", 21, 40), []string{
				"npm error code EBADENGINE",
				"npm error engine Unsupported engine",
				"npm error engine Not compatible with your version of node/npm: example-lib@3.0.0",
				"npm error notsup Not compatible with your version of node/npm: example-lib@3.0.0",
				"npm error notsup Required: {\"node\":\">=20\"}",
				"npm error notsup Actual:   {\"npm\":\"10.7.0\",\"node\":\"v18.20.4\"}",
				"npm error A complete log of this run can be found in: /home/runner/.npm/_logs/debug-0.log",
				"##[error]Process completed with exit code 1.",
			}, cleanupTail, repeatLines("cleanup step %d done", 56, 60)),
			baselineLog: joinLines(checkoutHead, []string{
				"##[group]Run actions/setup-node@v4",
				"with:",
				"  node-version: 20",
				"##[endgroup]",
				"Attempting to download 20.x...",
				"Acquiring 20.11.0 - x64 from https://github.com/actions/node-versions/releases/download/20.11.0-22222/node-20.11.0-linux-x64.tar.gz",
				"Extracting ...",
				"Adding to the cache ...",
				"Environment details",
				"  node: v20.11.0",
				"  npm: 10.2.4",
				"##[group]Run npm ci",
				"npm ci",
				"shell: /usr/bin/bash -e {0}",
				"##[endgroup]",
				"added 812 packages, and audited 813 packages in 12s",
				"found 0 vulnerabilities",
			}, cleanupTail),
			sources: map[string]map[string]string{
				"failed":   {"workflow.yml": workflowWith("      - uses: actions/setup-node@v4", "        with:", "          node-version: 18", "      - run: npm ci")},
				"baseline": {"workflow.yml": workflowWith("      - uses: actions/setup-node@v4", "        with:", "          node-version: 20", "      - run: npm ci")},
			},
		},
		{
			id:  "case-b",
			run: 92,
			failedLog: joinLines(checkoutHead, []string{
				"##[group]Run npm ci",
				"npm ci",
				"shell: /usr/bin/bash -e {0}",
				"##[endgroup]",
				"added 905 packages, and audited 906 packages in 11s",
				"found 0 vulnerabilities",
				"##[group]Run npm run build",
				"npm run build",
				"shell: /usr/bin/bash -e {0}",
				"##[endgroup]",
				"> example-app@1.0.0 build",
				"> tsc -p tsconfig.json",
				"src/routes/users.ts(42,17): error TS2345: Argument of type 'string | undefined' is not assignable to parameter of type 'string'.",
				"src/routes/users.ts(57,9): error TS2322: Type 'number' is not assignable to type 'string'.",
				"Found 2 errors in the same file, starting at: src/routes/users.ts:42",
				"##[error]Process completed with exit code 2.",
			}, cleanupTail),
			baselineLog: joinLines(checkoutHead, []string{
				"##[group]Run npm ci",
				"npm ci",
				"shell: /usr/bin/bash -e {0}",
				"##[endgroup]",
				"added 905 packages, and audited 906 packages in 11s",
				"found 0 vulnerabilities",
				"##[group]Run npm run build",
				"npm run build",
				"shell: /usr/bin/bash -e {0}",
				"##[endgroup]",
				"> example-app@1.0.0 build",
				"> tsc -p tsconfig.json",
				"##[group]Run npm test",
				"npm test",
				"# tests 120",
				"# pass 120",
				"# fail 0",
			}, cleanupTail),
			sources: map[string]map[string]string{
				"failed":   {"workflow.yml": workflowWith("      - run: npm ci", "      - run: npm run build", "      - run: npm test"), "package.json": manifest("~5.6.2"), "package-lock.json": lock("5.6.2")},
				"baseline": {"workflow.yml": workflowWith("      - run: npm ci", "      - run: npm run build", "      - run: npm test"), "package.json": manifest("~5.4.5"), "package-lock.json": lock("5.4.5")},
			},
		},
		{
			id:  "case-c",
			run: 93,
			failedLog: joinLines(checkoutHead, []string{
				"##[group]Run npm test",
				"npm test",
				"shell: /usr/bin/bash -e {0}",
				"env:",
				"  NODE_OPTIONS: --max-old-space-size=2048",
				"##[endgroup]",
				"> example-app@1.0.0 test",
				"> node --test",
			}, repeatLines("ok %d - suite case passed", 14, 29), []string{
				"-----BEGIN OPENSSH PRIVATE KEY-----",
				"b3BlbnNzaC1rZXktdjEAAAAinvented",
				"-----END OPENSSH PRIVATE KEY-----",
			}, repeatLines("ok %d - suite case passed", 33, 69), []string{
				"<--- Last few GCs --->",
				"[2121:0x7f] 52000 ms: Mark-Compact 2040.1 (2083.4) -> 2039.8 (2083.6) MB, 1530.2 / 0.0 ms allocation failure",
				"FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory",
				" 1: 0xb8a2e0 node::Abort() [node]",
				" 2: 0xa96834  [node]",
				"debug hook: Authorization: Bearer abc123def",
			}, repeatLines("worker %d still running", 76, 118), []string{
				"Aborted (core dumped)",
				"##[error]Process completed with exit code 134.",
			}, cleanupTail, repeatLines("cleanup step %d done", 128, 130)),
			baselineLog: joinLines(checkoutHead, []string{
				"##[group]Run npm test",
				"npm test",
				"shell: /usr/bin/bash -e {0}",
				"env:",
				"  NODE_OPTIONS: --max-old-space-size=4096",
				"##[endgroup]",
				"> example-app@1.0.0 test",
				"> node --test",
				"# tests 120",
				"# pass 120",
				"# fail 0",
			}, []string{
				// A key block among included lines, after every labeled
				// line, so that it is withheld between two included lines.
				"-----BEGIN OPENSSH PRIVATE KEY-----",
				"b3BlbnNzaC1rZXktdjEAAAAbaseline",
				"-----END OPENSSH PRIVATE KEY-----",
			}, cleanupTail),
			sources: map[string]map[string]string{
				"failed":   {"workflow.yml": workflowWith("      - run: npm test", "        env:", "          NODE_OPTIONS: --max-old-space-size=2048")},
				"baseline": {"workflow.yml": workflowWith("      - run: npm test", "        env:", "          NODE_OPTIONS: --max-old-space-size=4096")},
			},
		},
	}
}

func evalStamped(day string, lines []string) []byte {
	var b strings.Builder
	for i, l := range lines {
		fmt.Fprintf(&b, "%sT10:%02d:%02d.0000000Z %s\n", day, i/60, i%60, l)
	}
	return []byte(b.String())
}

func evalLog(raw []byte) logbundle.Log {
	sum := sha256.Sum256(raw)
	return logbundle.Log{Obtained: true, Extent: "complete", Authentication: "gh_cli", Bytes: raw,
		ReceivedBytes: int64(len(raw)), SHA256: hex.EncodeToString(sum[:])}
}

// evalInputs builds one scenario's failed bundle, baseline and supplement.
func evalInputs(t *testing.T, s scenario) (failed, baseline, supplement []byte) {
	t.Helper()
	fr, br := s.run*100+2, s.run*100+1
	fin := logbundle.Input{RepoID: 4242, FullName: "example-org/example-repo", Public: true, WorkflowID: 77,
		WorkflowPath: ".github/workflows/ci.yml", RunID: fr, RunAttempt: 1, AttemptStartedAt: "2026-11-02T10:00:05Z",
		Event: "push", Branch: "main", HeadSHA: evalShaFailed, JobID: fr*10 + 1, JobName: "test", JobConclusion: "failure",
		JobStartedAt: "2026-11-02T10:00:10Z", JobCompletedAt: "2026-11-02T10:04:00Z", JobLabels: []string{"ubuntu-latest"},
		Log: evalLog(evalStamped("2026-11-02", s.failedLog))}
	bin := logbundle.SuccessInput{
		Input: logbundle.Input{RepoID: 4242, FullName: "example-org/example-repo", Public: true, WorkflowID: 77,
			WorkflowPath: ".github/workflows/ci.yml", RunID: br, RunAttempt: 1, AttemptStartedAt: "2026-11-01T09:00:03Z",
			Event: "push", Branch: "main", HeadSHA: evalShaBaseline, JobID: br*10 + 1, JobName: "test", JobConclusion: "success",
			JobStartedAt: "2026-11-01T09:00:10Z", JobCompletedAt: "2026-11-01T09:06:00Z", JobLabels: []string{"ubuntu-latest"},
			Log: evalLog(evalStamped("2026-11-01", s.baselineLog))},
		RunCreatedAt: "2026-11-01T09:00:00Z",
		Failed: logbundle.FailedRef{RepoID: 4242, RunID: fr, RunAttempt: 1, JobID: fr*10 + 1,
			CreatedAt: "2026-11-02T10:00:00Z", AttemptStartedAt: "2026-11-02T10:00:05Z"},
		Completion: logbundle.RunCompletion{JobsListed: 1, JobsCompleted: 1,
			LatestJobCompletedAt: "2026-11-01T09:06:00Z", RunUpdatedAt: "2026-11-01T09:06:10Z"},
	}
	var err error
	if failed, _, err = logbundle.Build(fin, evalOpt); err != nil {
		t.Fatalf("%s: the failed bundle: %v", s.id, err)
	}
	if baseline, _, err = logbundle.BuildSuccess(bin, evalOpt); err != nil {
		t.Fatalf("%s: the baseline: %v", s.id, err)
	}
	in, err := source.Bind(failed, baseline)
	if err != nil {
		t.Fatalf("%s: binding: %v", s.id, err)
	}
	paths := map[string]string{}
	fetch := &github.SourceFetch{RepositoryChecked: true, Requests: []*github.Request{}}
	for _, side := range []string{"failed", "baseline"} {
		res := github.SourceSideResult{Name: side, Commit: map[string]string{"failed": evalShaFailed, "baseline": evalShaBaseline}[side],
			Tree: strings.Repeat(map[string]string{"failed": "5", "baseline": "6"}[side], 40), Revision: "resolved"}
		for _, r := range []struct{ role, file, path string }{
			{"workflow", "workflow.yml", in.FailedWorkflow}, {"manifest", "package.json", "package.json"}, {"lockfile", "package-lock.json", "package-lock.json"},
		} {
			text, ok := s.sources[side][r.file]
			if !ok {
				res.Files = append(res.Files, github.SourceFile{Role: r.role, Status: "not_requested"})
				continue
			}
			if r.role != "workflow" {
				paths[r.role] = r.path
			}
			data := []byte(text)
			res.Files = append(res.Files, github.SourceFile{Role: r.role, Path: r.path, Status: "fetched", Mode: "100644", BlobSHA: gitBlobID(data), Size: int64(len(data)), Bytes: data})
		}
		fetch.Sides = append(fetch.Sides, res)
	}
	if _, supplement, err = source.Build(in, paths["manifest"], paths["lockfile"], fetch, evalOpt.CreatedAt); err != nil {
		t.Fatalf("%s: the supplement: %v", s.id, err)
	}
	return failed, baseline, supplement
}

func TestEvalInputs(t *testing.T) {
	for _, s := range scenarios() {
		f, b, sup := evalInputs(t, s)
		for name, raw := range map[string][]byte{s.id + "-failed.json": f, s.id + "-baseline.json": b, s.id + "-supplement.json": sup} {
			path := filepath.Join(evalDir, "inputs", name)
			if *updateEval {
				if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, raw, 0o644); err != nil {
					t.Fatal(err)
				}
				continue
			}
			stored, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("%s: %v (run with -update-eval to create it)", name, err)
			}
			if !bytes.Equal(stored, raw) {
				t.Errorf("%s differs from the producers' output", name)
			}
		}
	}
}
