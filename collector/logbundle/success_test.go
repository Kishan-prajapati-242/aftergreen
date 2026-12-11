package logbundle

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"aftergreen/contracts/bundle"
)

// Synthetic tests for BuildSuccess and CheckSuccess. The successful run is
// 3000 (job 4000) and the failed one 3001 (job 4001), in the repository and
// workflow of logInput.

var successOpt = Options{EvidenceClass: "simulated", Tool: "aftergreen-baseline", APIVersion: "2026-03-10",
	CreatedAt: time.Date(2026, 11, 16, 12, 0, 0, 0, time.UTC)}

func successInput(raw []byte) SuccessInput {
	in := logInput(raw)
	in.RunID, in.JobID, in.JobConclusion = 3000, 4000, "success"
	in.AttemptStartedAt = "2026-11-08T10:00:00Z"
	in.JobStartedAt, in.JobCompletedAt = "2026-11-08T10:00:05Z", "2026-11-08T10:03:00Z"
	return SuccessInput{
		Input:        in,
		RunCreatedAt: "2026-11-08T09:59:58Z",
		Failed: FailedRef{RepoID: 1001, RunID: 3001, RunAttempt: 1, JobID: 4001,
			CreatedAt: "2026-11-09T09:59:58Z", AttemptStartedAt: "2026-11-09T10:00:00Z"},
		Completion: RunCompletion{JobsListed: 3, JobsCompleted: 3,
			LatestJobCompletedAt: "2026-11-08T10:04:00Z", RunUpdatedAt: "2026-11-08T10:04:10Z"},
	}
}

// passingLog has 200 lines:
//   - step headers at lines 50, 90 and 130;
//   - a GitHub token at 92, right after the second header;
//   - a private-key block at 100-102;
//   - an over-long line at 131, right after the third header;
//   - an error-shaped line at 150, far from any header.
func passingLog() []string {
	lines := make([]string, 200)
	for i := range lines {
		lines[i] = fmt.Sprintf("2026-11-08T10:00:%02d.0000000Z output line %d", i%60, i+1)
	}
	lines[49] = "2026-11-08T10:00:50.0000000Z ##[group]Run npm ci"
	lines[89] = "2026-11-08T10:01:30.0000000Z ##[group]Run npm test"
	lines[91] = "using " + fakeGitHubToken + " for the registry"
	lines[99] = "-----BEGIN OPENSSH PRIVATE KEY-----"
	lines[100] = fakeKeyBody
	lines[101] = "-----END OPENSSH PRIVATE KEY-----"
	lines[129] = "2026-11-08T10:02:10.0000000Z ##[group]Run npm run report"
	lines[130] = strings.Repeat("x", 2100)
	lines[149] = "Error: an expected failure in a test that is supposed to fail"
	return lines
}

// successFate is what aftergreen.success-selection.1 must do with
// passingLog: the first 40 and last 20 lines, each step header and the 3
// lines after it, except what redaction withholds or what is too long.
func successFate(n int64) string {
	switch {
	case n >= 100 && n <= 102:
		return "redacted"
	case n == 131:
		return "line_too_long"
	case n <= 40, n >= 181, n >= 50 && n <= 53, n >= 90 && n <= 93, n >= 130 && n <= 133:
		return "included"
	}
	return "outside_selected_span"
}

type successOut struct {
	Schema          string `json:"schema"`
	Status          string `json:"status"`
	Selection       string `json:"selection"`
	FailedReference struct {
		RepositoryID     int64  `json:"repository_id"`
		RunID            int64  `json:"run_id"`
		RunAttempt       int64  `json:"run_attempt"`
		JobID            int64  `json:"job_id"`
		CreatedAt        string `json:"created_at"`
		AttemptStartedAt string `json:"attempt_started_at"`
	} `json:"failed_reference"`
	Run struct {
		Role      string `json:"role"`
		RunID     int64  `json:"run_id"`
		CreatedAt string `json:"created_at"`
		Job       struct {
			ID         int64  `json:"id"`
			Conclusion string `json:"conclusion"`
		} `json:"job"`
		Checkout struct {
			Status string `json:"status"`
		} `json:"checkout"`
		Matrix struct {
			Status string `json:"status"`
		} `json:"matrix"`
	} `json:"run"`
	RunCompletion struct {
		Status               string `json:"status"`
		JobsListed           int64  `json:"jobs_listed"`
		JobsCompleted        int64  `json:"jobs_completed"`
		LatestJobCompletedAt string `json:"latest_job_completed_at"`
		RunUpdatedAt         string `json:"run_updated_at"`
	} `json:"run_completion"`
	Sources []struct {
		ID            string `json:"id"`
		Kind          string `json:"kind"`
		RunRole       string `json:"run_role"`
		Status        string `json:"status"`
		MissingReason string `json:"missing_reason"`
		jobLogOut
	} `json:"sources"`
}

func mustBuildSuccess(t *testing.T, in SuccessInput, opt Options) ([]byte, *Summary, successOut) {
	t.Helper()
	raw, sum, err := BuildSuccess(in, opt)
	if err != nil {
		t.Fatalf("BuildSuccess: %v", err)
	}
	if r := bundle.ValidateSuccessV0(raw); !r.Accepted() || r.EvidenceSHA256 != sum.EvidenceSHA256 {
		t.Fatalf("the artifact does not validate: %s at %s (%s)", r.Code, r.Pointer, r.Detail)
	}
	if len(raw) > bundle.MaxInputBytes || sum.Bytes != len(raw) {
		t.Fatalf("artifact is %d bytes (summary says %d)", len(raw), sum.Bytes)
	}
	var doc successOut
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	return raw, sum, doc
}

func TestBuildSuccessSelectsPassingContext(t *testing.T) {
	raw, sum, doc := mustBuildSuccess(t, successInput(joinLines(passingLog())), successOpt)
	if doc.Schema != "aftergreen.success.v0" || doc.Status != "provisional" || doc.Selection != "aftergreen.success-selection.1" {
		t.Errorf("schema %q, status %q, selection %q", doc.Schema, doc.Status, doc.Selection)
	}
	if doc.Run.Role != "baseline" || doc.Run.RunID != 3000 || doc.Run.Job.ID != 4000 || doc.Run.Job.Conclusion != "success" ||
		doc.Run.CreatedAt != "2026-11-08T09:59:58Z" || doc.Run.Checkout.Status != "unresolved" || doc.Run.Matrix.Status != "unresolved" {
		t.Errorf("run %+v", doc.Run)
	}
	fr := doc.FailedReference
	if fr.RepositoryID != 1001 || fr.RunID != 3001 || fr.RunAttempt != 1 || fr.JobID != 4001 ||
		fr.CreatedAt != "2026-11-09T09:59:58Z" || fr.AttemptStartedAt != "2026-11-09T10:00:00Z" {
		t.Errorf("failed reference %+v", fr)
	}
	rc := doc.RunCompletion
	if rc.Status != "unresolved" || rc.JobsListed != 3 || rc.JobsCompleted != 3 ||
		rc.LatestJobCompletedAt != "2026-11-08T10:04:00Z" || rc.RunUpdatedAt != "2026-11-08T10:04:10Z" {
		t.Errorf("run completion %+v", rc)
	}
	var ids []string
	for _, s := range doc.Sources {
		ids = append(ids, s.ID+"/"+s.Kind+"/"+s.RunRole+"/"+s.Status+"/"+s.MissingReason)
	}
	want := []string{"baseline.job_log/job_log/baseline/present/", "baseline.lockfile/lockfile/baseline/missing/not_collected",
		"baseline.manifest/manifest/baseline/missing/not_collected", "baseline.workflow/workflow_file/baseline/missing/not_collected"}
	if strings.Join(ids, " ") != strings.Join(want, " ") {
		t.Errorf("sources %v; want %v", ids, want)
	}
	j := doc.Sources[0].jobLogOut
	if j.Extent != "complete" || j.LineCount != 200 {
		t.Errorf("extent %q, line_count %d", j.Extent, j.LineCount)
	}
	for n, got := range account(t, j) {
		if want := successFate(n); got != want {
			t.Errorf("line %d: %s; want %s", n, got, want)
		}
	}
	if l := leaked(raw); len(l) > 0 {
		t.Errorf("the artifact holds sentinels %q", l)
	}
	if !bytes.Contains(raw, []byte("[REDACTED:github-token]")) || j.Redactions != 1 || sum.JobLog.Redactions["github-token"] != 1 {
		t.Errorf("redactions %d, by rule %v", j.Redactions, sum.JobLog.Redactions)
	}
	if sum.JobLog.IncludedLines != 71 || sum.JobLog.OmittedLines["redacted"] != 3 || sum.JobLog.OmittedLines["line_too_long"] != 1 {
		t.Errorf("included %d, omitted %v", sum.JobLog.IncludedLines, sum.JobLog.OmittedLines)
	}
	if bytes.Contains(raw, []byte("an expected failure")) {
		t.Error("an error-shaped line far from any step header was included: the failure selector was used")
	}
}

// Each of these inputs must give no artifact and an error wrapping
// ErrIncomplete that names what was refused: a log that was not received
// completely, a job that did not succeed, and timestamps that contradict the
// pairing (the pointers the success validator's cross-checks report). CheckSuccess,
// which never looks at the log, must give the same error for every refusal
// that is not about the log, and none for the others.
func TestBuildSuccessRefuses(t *testing.T) {
	for _, tc := range []struct {
		name  string
		edit  func(*SuccessInput)
		want  string // in the error text
		isLog bool
	}{
		{"log not obtained", func(in *SuccessInput) { in.Log = Log{MissingReason: "access_denied", Authentication: "gh_cli"} },
			"the job log was not obtained (access_denied)", true},
		{"log cut at the byte limit", func(in *SuccessInput) { in.Log.Extent = "prefix" }, "not received completely (prefix)", true},
		{"log end not verified", func(in *SuccessInput) { in.Log.Extent = "partial" }, "not received completely (partial)", true},
		{"job did not succeed", func(in *SuccessInput) { in.JobConclusion = "failure" }, "(schema_violation at /run/job/conclusion)", false},
		{"repository not public", func(in *SuccessInput) { in.Public = false }, "not shown to be public", false},
		{"job completed when the failed attempt started", func(in *SuccessInput) { in.JobCompletedAt = in.Failed.AttemptStartedAt },
			"(schema_violation at /run/job/completed_at)", false},
		{"job started before its attempt", func(in *SuccessInput) { in.JobStartedAt = "2026-11-08T09:59:59Z" },
			"(schema_violation at /run/job/started_at)", false},
		{"run created in the failed run's second", func(in *SuccessInput) { in.RunCreatedAt = in.Failed.CreatedAt },
			"(schema_violation at /run/created_at)", false},
		{"another job completed after the failed attempt started", func(in *SuccessInput) {
			in.Completion.LatestJobCompletedAt = "2026-11-09T10:00:01Z"
		}, "(schema_violation at /run_completion/latest_job_completed_at)", false},
		{"same run as the failed one", func(in *SuccessInput) { in.Failed.RunID = in.RunID }, "(schema_violation at /failed_reference/run_id)", false},
		{"another repository", func(in *SuccessInput) { in.Failed.RepoID = 9999 }, "(schema_violation at /failed_reference/repository_id)", false},
		{"updated_at in another form", func(in *SuccessInput) { in.Completion.RunUpdatedAt = "2026-11-08T10:04:10+00:00" },
			"(schema_violation at /run_completion/run_updated_at)", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := successInput(joinLines(passingLog()))
			tc.edit(&in)
			raw, sum, err := BuildSuccess(in, successOpt)
			if !errors.Is(err, ErrIncomplete) || raw != nil || sum != nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %d bytes, summary %v, error %v; want no artifact and ErrIncomplete with %q", len(raw), sum != nil, err, tc.want)
			}
			check := CheckSuccess(in, successOpt)
			switch {
			case tc.isLog && check != nil:
				t.Errorf("CheckSuccess: %v; want nil, as it does not look at the log", check)
			case !tc.isLog && (check == nil || check.Error() != err.Error()):
				t.Errorf("CheckSuccess: %v; want BuildSuccess's error %v", check, err)
			}
		})
	}
}

// CheckSuccess accepts the metadata of a valid artifact without any log.
func TestCheckSuccessNeedsNoLog(t *testing.T) {
	in := successInput(nil)
	in.Log = Log{Authentication: "gh_cli"}
	if err := CheckSuccess(in, successOpt); err != nil {
		t.Errorf("CheckSuccess: %v", err)
	}
	if err := CheckSuccess(in, Options{EvidenceClass: "collected_public", Tool: "aftergreen-baseline", APIVersion: "2026-03-10"}); err == nil {
		t.Error("CheckSuccess accepted options without a creation time")
	}
}

// With 700 step headers, all of rank 0, the 500-line limit holds, every
// candidate left out is line_limit, and later lines are admitted first: lines
// 201-700 are included and 1-200 are not.
func TestBuildSuccessLineLimit(t *testing.T) {
	var lines []string
	for i := range 700 {
		lines = append(lines, fmt.Sprintf("##[group]Run step %d", i))
	}
	_, sum, doc := mustBuildSuccess(t, successInput(joinLines(lines)), successOpt)
	fate := account(t, doc.Sources[0].jobLogOut)
	counts := map[string]int{}
	for n, f := range fate {
		counts[f]++
		if want := map[bool]string{true: "included", false: "line_limit"}[n > 200]; f != want {
			t.Errorf("line %d: %s; want %s", n, f, want)
		}
	}
	if counts["included"] != 500 || counts["line_limit"] != 200 || sum.JobLog.IncludedLines != 500 {
		t.Errorf("fates %v, summary included %d", counts, sum.JobLog.IncludedLines)
	}
}

func TestBuildSuccessIsDeterministic(t *testing.T) {
	a, _, _ := mustBuildSuccess(t, successInput(joinLines(passingLog())), successOpt)
	b, _, _ := mustBuildSuccess(t, successInput(joinLines(passingLog())), successOpt)
	if !bytes.Equal(a, b) {
		t.Error("two builds of the same input differ")
	}
}
