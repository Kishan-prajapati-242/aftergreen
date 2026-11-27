package github

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"aftergreen/collector/logbundle"
	"aftergreen/contracts/bundle"
)

// Synthetic tests for the pinned baseline capture. Every response is
// invented; none is a real GitHub response.
//
// The failed run is runBody's run 1001, attempt 1: created 2026-11-01T10:00:00Z,
// started 11:00:00Z, failed job 2002 ("test") from 11:01 to 11:05. The pinned
// baseline is run 900, attempt 1, created 2026-10-31T09:00:00Z, started
// 09:00:05Z, with job 9002 ("test") from 09:01 to 09:10 and job 9001 ("lint")
// from 09:01 to 09:05.

const tBaseRun = int64(900)

var (
	tFailedRef = RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, Attempt: 1, JobID: 2002}
	tBaseRef   = RunRef{Owner: tOwner, Repo: tRepo, RunID: tBaseRun, Attempt: 1, JobID: 9002}
	captureOpt = logbundle.Options{EvidenceClass: "simulated", Tool: "aftergreen-baseline", APIVersion: APIVersion,
		CreatedAt: time.Date(2026, 11, 16, 12, 0, 0, 0, time.UTC)}
)

func baseRunURI(run int64) string {
	return fmt.Sprintf("/repos/%s/%s/actions/runs/%d?exclude_pull_requests=true", tOwner, tRepo, run)
}

func baseAttemptURI(run, a int64) string {
	return fmt.Sprintf("/repos/%s/%s/actions/runs/%d/attempts/%d?exclude_pull_requests=true", tOwner, tRepo, run, a)
}

// baseRunBody is the pinned baseline run as the run and attempt routes describe it.
func baseRunBody(attempt int64) map[string]any {
	return withFields(earlier(tBaseRun), "run_attempt", attempt, "updated_at", "2026-10-31T09:20:00Z")
}

// passingLogText is a short synthetic passing log with a step header.
func passingLogText() string {
	return strings.Join([]string{
		"2026-10-31T09:01:00.0000000Z Current runner version: '2.329.0'",
		"2026-10-31T09:01:01.0000000Z ##[group]Run npm test",
		"2026-10-31T09:01:01.0000000Z npm test",
		"2026-10-31T09:09:59.0000000Z 12 passing",
		"2026-10-31T09:10:00.0000000Z Cleaning up orphan processes",
	}, "\n") + "\n"
}

// captureSide installs a consistent pair: the failed side, the baseline
// side and the baseline job's log.
func captureSide(m *mockGH) {
	failedSide(m, 1) // allowance, failed run, attempt 1 and its jobs: lint 2001, test 2002 (failure)
	m.handle(api+baseRunURI(tBaseRun), jsonReply(55, 200, baseRunBody(1)))
	m.handle(api+baseAttemptURI(tBaseRun, 1), jsonReply(54, 200, baseRunBody(1)))
	candJobs(m, tBaseRun, 1,
		timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:05:00Z"),
		timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z"))
	m.logRedirect(9002, textReply(passingLogText()))
}

// The pairing checks, in report order.
var pairChecks = []string{
	"same_repository", "same_workflow_id", "push_events", "same_branch_name",
	"failed_attempt_failed", "baseline_attempt_succeeded", "failed_job_failed", "baseline_job_succeeded",
	"jobs_state_pinned_attempts", "same_job_name", "job_name_unique_in_failed_attempt", "job_name_unique_in_baseline_attempt",
	"failed_job_timeline_coherent", "baseline_job_timeline_coherent",
	"baseline_created_before_failed_run", "baseline_attempt_started_before_failed_attempt",
	"baseline_job_completed_before_failed_attempt_started", "baseline_jobs_completed_before_failed_attempt_started",
}

func (m *mockGH) capture(src credentialSource) (*CaptureReport, []byte) {
	return captureBaseline(context.Background(), tFailedRef, tBaseRef, DefaultLimits(), m.transport(), src, captureOpt)
}

// wantPairChecks checks every pairing check: those named in notPassed with
// their "result/reason", every other one pass.
func wantPairChecks(t *testing.T, rep *CaptureReport, notPassed map[string]string) {
	t.Helper()
	if len(rep.Checks) != len(pairChecks) {
		t.Fatalf("%d checks; want %d: %+v", len(rep.Checks), len(pairChecks), rep.Checks)
	}
	for i, name := range pairChecks {
		c := rep.Checks[i]
		want := "pass"
		if v, ok := notPassed[name]; ok {
			want = v
		}
		have := c.Result
		if c.Reason != "" {
			have += "/" + c.Reason
		}
		if c.Check != name || have != want {
			t.Errorf("check %d: %s %s; want %s %s", i+1, c.Check, have, name, want)
		}
	}
}

func TestCaptureValidBaseline(t *testing.T) {
	m := newMock(t)
	captureSide(m)
	src := tokenSource()
	rep, raw := m.capture(src)
	if rep.Outcome != "captured" || rep.Stop != nil || raw == nil {
		t.Fatalf("outcome %s, stop %+v, %d bytes", rep.Outcome, rep.Stop, len(raw))
	}
	wantPairChecks(t, rep, nil)
	r := bundle.ValidateSuccessV0(raw)
	if !r.Accepted() || rep.Artifact == nil || r.EvidenceSHA256 != rep.Artifact.EvidenceSHA256 || rep.Artifact.Bytes != len(raw) ||
		rep.Artifact.Status != "provisional" {
		t.Fatalf("artifact: %s at %s; report %+v", r.Code, r.Pointer, rep.Artifact)
	}
	var doc struct {
		Run struct {
			Role  string `json:"role"`
			RunID int64  `json:"run_id"`
			Job   struct {
				ID int64 `json:"id"`
			} `json:"job"`
		} `json:"run"`
		FailedReference struct {
			RunID int64 `json:"run_id"`
			JobID int64 `json:"job_id"`
		} `json:"failed_reference"`
		RunCompletion struct {
			Status               string `json:"status"`
			JobsListed           int64  `json:"jobs_listed"`
			LatestJobCompletedAt string `json:"latest_job_completed_at"`
		} `json:"run_completion"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if doc.Run.Role != "baseline" || doc.Run.RunID != tBaseRun || doc.Run.Job.ID != 9002 || doc.FailedReference.RunID != tRun ||
		doc.FailedReference.JobID != 2002 || doc.RunCompletion.Status != "unresolved" || doc.RunCompletion.JobsListed != 2 ||
		doc.RunCompletion.LatestJobCompletedAt != "2026-10-31T09:10:00Z" {
		t.Errorf("artifact %+v", doc)
	}
	// Requests: the allowance, both runs, both attempts, both job lists, the
	// job-log link (the only authenticated one) and the download.
	stages := []string{}
	for _, q := range rep.Requests {
		stages = append(stages, fmt.Sprintf("%s:%v", q.Stage, q.Authenticated))
	}
	want := "allowance:false run:false attempt:false jobs:false baseline_run:false baseline_attempt:false baseline_jobs:false log:true log_download:false"
	if strings.Join(stages, " ") != want {
		t.Errorf("requests %v; want %s", stages, want)
	}
	if src.calls != 1 {
		t.Errorf("credential obtained %d times; want once", src.calls)
	}
	if l := rep.Log; l == nil || l.State != "complete" || l.Authentication != "gh_cli" || l.BytesRead != int64(len(passingLogText())) || l.Lines != 5 || len(l.SHA256) != 64 {
		t.Errorf("log %+v", rep.Log)
	}
	f := rep.Facts
	if f == nil || f.RepositoryID != 42 || f.WorkflowID != 99 || f.Failed.RunID != tRun || f.Baseline.RunID != tBaseRun ||
		f.Baseline.JobCompletedAt != "2026-10-31T09:10:00Z" || f.Failed.AttemptStartedAt != "2026-11-01T11:00:00Z" ||
		f.Completion.Status != "unresolved" || f.Completion.JobsListed != 2 || f.Completion.JobsCompleted != 2 ||
		f.Completion.LatestJobCompletedAt != "2026-10-31T09:10:00Z" || f.Completion.RunUpdatedAt != "2026-10-31T09:20:00Z" ||
		f.Failed.HeadSHA != tSHA || f.Baseline.HeadSHA != tCandSHA {
		t.Errorf("facts %+v", rep.Facts)
	}
	text := reportJSON(t, rep)
	for _, s := range []string{"\"lint\"", "\"main\"", "\"name\"", "ci.yml", "npm", "passing", "TOKENSENTINEL"} {
		if strings.Contains(text, s) {
			t.Errorf("report holds %q", s)
		}
	}
	if strings.Contains(strings.ToLower(string(raw)), strings.ToLower(tToken[4:16])) {
		t.Error("artifact holds a piece of the credential")
	}
}

func reportJSON(t *testing.T, rep *CaptureReport) string {
	t.Helper()
	b, err := json.Marshal(rep)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

type captureCase struct {
	name      string
	setup     func(m *mockGH)
	base      *RunRef // the baseline pins, when not tBaseRef
	src       func() *countingSource
	stop      string            // stage/code
	notPassed map[string]string // nil: the checks were not reached; else every check that did not pass
	requests  int
	credCalls int
}

func captureCases() []captureCase {
	edit := func(attempt map[string]any, kv ...any) func(m *mockGH) {
		return func(m *mockGH) {
			captureSide(m)
			body := withFields(attempt, kv...)
			m.handle(api+baseAttemptURI(tBaseRun, 1), jsonReply(54, 200, body))
		}
	}
	jobs := func(js ...map[string]any) func(m *mockGH) {
		return func(m *mockGH) {
			captureSide(m)
			candJobs(m, tBaseRun, 1, js...)
		}
	}
	lint := timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:05:00Z")
	test := timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z")
	// setup installs the consistent pair, then each change.
	setup := func(changes ...func(m *mockGH)) func(m *mockGH) {
		return func(m *mockGH) {
			captureSide(m)
			for _, c := range changes {
				c(m)
			}
		}
	}
	baseAttempt := func(kv ...any) func(m *mockGH) {
		return func(m *mockGH) {
			m.handle(api+baseAttemptURI(tBaseRun, 1), jsonReply(54, 200, withFields(baseRunBody(1), kv...)))
		}
	}
	baseJobs := func(js ...map[string]any) func(m *mockGH) {
		return func(m *mockGH) { candJobs(m, tBaseRun, 1, js...) }
	}
	failedAttempt := func(kv ...any) func(m *mockGH) {
		return func(m *mockGH) {
			m.handle(api+attemptURI(1), jsonReply(57, 200, withFields(runBody(1, "push", "completed", "failure"), kv...)))
		}
	}
	failedJobs := func(js ...map[string]any) func(m *mockGH) {
		return func(m *mockGH) { m.handle(api+jobsURI(1, 1), jsonReply(56, 200, jobsBody(js...))) }
	}
	long := strings.Repeat("t", 300)
	return []captureCase{
		// Mismatched identity.
		{name: "baseline response names another repository",
			setup: edit(baseRunBody(1), "repository", map[string]any{"id": 43, "full_name": tOwner + "/other", "private": false}),
			stop:  "baseline_attempt/identity_mismatch", requests: 6},
		{name: "baseline response describes another run",
			setup: edit(baseRunBody(1), "id", 901),
			stop:  "baseline_attempt/identity_mismatch", requests: 6},
		{name: "baseline repository not stated public",
			setup: edit(baseRunBody(1), "repository", map[string]any{"id": 42, "full_name": tOwner + "/" + tRepo, "private": true}),
			stop:  "baseline_attempt/repository_not_public", requests: 6},
		{name: "another workflow",
			setup: edit(baseRunBody(1), "workflow_id", 98),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"same_workflow_id": "fail/different_workflow_id"}, requests: 7},
		{name: "another branch",
			setup: edit(baseRunBody(1), "head_branch", "release"),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"same_branch_name": "fail/different_branch_name"}, requests: 7},
		{name: "not a push",
			setup: edit(baseRunBody(1), "event", "workflow_dispatch"),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"push_events": "fail/not_push"}, requests: 7},
		{name: "baseline attempt did not succeed",
			setup: edit(baseRunBody(1), "conclusion", "failure"),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_attempt_succeeded": "fail/not_completed_with_success"}, requests: 7},
		{name: "renamed job",
			setup: jobs(lint, timedJob(9002, tBaseRun, 1, "unit tests", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z")),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"same_job_name": "fail/different_job_name"}, requests: 7},
		{name: "job name not unique in the baseline attempt",
			setup: jobs(timedJob(9001, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:05:00Z"),
				timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z")),
			stop: "pair/pairing_not_established", notPassed: map[string]string{"job_name_unique_in_baseline_attempt": "fail/several_jobs_with_the_name"}, requests: 7},
		{name: "pinned job is not in its attempt",
			setup: jobs(lint), stop: "baseline_select/job_not_in_attempt", requests: 7},
		{name: "pinned job did not succeed",
			setup: jobs(lint, timedJob(9002, tBaseRun, 1, "test", "skipped", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z")),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_job_succeeded": "fail/not_completed_with_success"}, requests: 7},
		{name: "pinned job not completed",
			setup: jobs(lint, withFields(timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z"), "status", "in_progress")),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_job_succeeded": "fail/not_completed_with_success",
				"baseline_jobs_completed_before_failed_attempt_started": "fail/job_not_completed"}, requests: 7},
		// Partial rerun.
		{name: "baseline job list holds a job of another attempt",
			setup: jobs(lint, timedJob(9002, tBaseRun, 2, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z")),
			stop:  "baseline_jobs/attempt_mismatch", requests: 7},
		{name: "pinned job does not state its attempt",
			setup: jobs(lint, withFields(timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z"), "run_attempt", gone)),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"jobs_state_pinned_attempts": "unknown/run_attempt_missing",
				"baseline_jobs_completed_before_failed_attempt_started": "unknown/run_attempt_missing"}, requests: 7},
		// Contradictory timing.
		{name: "baseline job started before its attempt",
			setup: jobs(lint, timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:00:01Z", "2026-10-31T09:10:00Z")),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_job_timeline_coherent": "fail/job_started_before_its_attempt",
				"baseline_jobs_completed_before_failed_attempt_started": "fail/job_started_before_its_attempt"}, requests: 7},
		{name: "baseline job completed before it started",
			setup: jobs(lint, timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:10:00Z", "2026-10-31T09:01:00Z")),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_job_timeline_coherent": "fail/job_completed_before_it_started",
				"baseline_jobs_completed_before_failed_attempt_started": "fail/job_completed_before_it_started"}, requests: 7},
		{name: "baseline job completed after the failed attempt started",
			setup: jobs(lint, timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-11-01T11:00:00Z")),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{
				"baseline_job_completed_before_failed_attempt_started":  "fail/not_earlier",
				"baseline_jobs_completed_before_failed_attempt_started": "fail/not_earlier"}, requests: 7},
		{name: "another baseline job completed after the failed attempt started",
			setup: jobs(timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:01:00Z", "2026-11-01T11:30:00Z"),
				timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z")),
			stop: "pair/pairing_not_established", notPassed: map[string]string{"baseline_jobs_completed_before_failed_attempt_started": "fail/not_earlier"}, requests: 7},
		{name: "baseline run created after the failed run",
			setup: edit(baseRunBody(1), "created_at", "2026-11-01T10:00:01Z", "run_started_at", "2026-11-01T10:00:02Z"),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{
				"baseline_created_before_failed_run":                    "fail/not_earlier",
				"baseline_job_timeline_coherent":                        "fail/job_started_before_its_attempt",
				"baseline_jobs_completed_before_failed_attempt_started": "fail/job_started_before_its_attempt"}, requests: 7},
		{name: "failed job started before its attempt",
			setup: func(m *mockGH) {
				captureSide(m)
				m.handle(api+jobsURI(1, 1), jsonReply(56, 200, jobsBody(failedJob(2001, 1, "lint", "success"),
					withFields(failedJob(2002, 1, "test", "failure"), "started_at", "2026-11-01T10:30:00Z"))))
			},
			stop: "pair/pairing_not_established", notPassed: map[string]string{"failed_job_timeline_coherent": "fail/job_started_before_its_attempt"}, requests: 7},
		{name: "baseline job without a start time",
			setup: jobs(lint, timedJob(9002, tBaseRun, 1, "test", "success", "", "2026-10-31T09:10:00Z")),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_job_timeline_coherent": "unknown/started_at_missing",
				"baseline_jobs_completed_before_failed_attempt_started": "unknown/started_at_missing"}, requests: 7},
		// Incomplete job list.
		{name: "baseline job list longer than the page limit",
			setup: func(m *mockGH) {
				captureSide(m)
				for p := 1; p <= 3; p++ {
					jobsPage(m, tBaseRun, 1, p, 350, manyJobs(tBaseRun, 1, int64(100000+100*p), 100))
				}
			},
			stop: "baseline_jobs/job_list_incomplete", requests: 9},
		// Log access and size.
		{name: "job-log link refused",
			setup: func(m *mockGH) {
				captureSide(m)
				m.handle(api+logURI(9002), jsonReply(40, 403, map[string]any{"message": "Must have admin rights to Repository."}))
			},
			stop: "log/access_denied", notPassed: map[string]string{}, requests: 8, credCalls: 1},
		{name: "log over the size limit",
			setup: func(m *mockGH) {
				captureSide(m)
				m.logRedirect(9002, textReply(strings.Repeat("x", 2<<20+10)))
			},
			stop: "log_download/log_limit", notPassed: map[string]string{}, requests: 9, credCalls: 1},
		{name: "log end not verifiable",
			setup: func(m *mockGH) {
				captureSide(m)
				m.logRedirect(9002, unframedReply(passingLogText()))
			},
			stop: "log_download/unframed_body", notPassed: map[string]string{}, requests: 9, credCalls: 1},
		{name: "credential unavailable",
			setup: captureSide,
			src:   func() *countingSource { return &countingSource{err: fmt.Errorf("no login")} },
			stop:  "credential/credential_unavailable", notPassed: map[string]string{}, requests: 7, credCalls: 1},
		// The failed side.
		{name: "failed response describes another run",
			setup: setup(failedAttempt("id", 1002)), stop: "attempt/identity_mismatch", requests: 3},
		{name: "failed repository not stated public",
			setup: setup(failedAttempt("repository", map[string]any{"id": 42, "full_name": tOwner + "/" + tRepo, "private": true})),
			stop:  "attempt/repository_not_public", requests: 3},
		{name: "failed attempt did not fail",
			setup: setup(failedAttempt("conclusion", "success")),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"failed_attempt_failed": "fail/not_completed_with_failure"}, requests: 7},
		{name: "failed job did not fail",
			setup: setup(failedJobs(failedJob(2001, 1, "lint", "success"), failedJob(2002, 1, "test", "success"))),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"failed_job_failed": "fail/not_failure"}, requests: 7},
		{name: "job name not unique in the failed attempt",
			setup: setup(failedJobs(failedJob(2001, 1, "test", "success"), failedJob(2002, 1, "test", "failure"))),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"job_name_unique_in_failed_attempt": "fail/several_jobs_with_the_name"}, requests: 7},
		{name: "failed job list longer than the page limit",
			setup: func(m *mockGH) {
				captureSide(m)
				for p := 1; p <= 3; p++ {
					jobsPage(m, tRun, 1, p, 350, manyJobs(tRun, 1, int64(3000+100*p), 100))
				}
			},
			stop: "jobs/job_list_incomplete", requests: 6},
		// The allowance and the pinned attempts.
		{name: "allowance too low",
			setup: setup(func(m *mockGH) { m.handle(api+"/rate_limit", jsonReply(9, 200, rateLimitBody(9))) }),
			stop:  "allowance/rate_limit_low", requests: 1},
		{name: "pinned attempt beyond the run's latest attempt",
			setup: captureSide, base: &RunRef{Owner: tOwner, Repo: tRepo, RunID: tBaseRun, Attempt: 2, JobID: 9002},
			stop: "baseline_run/attempt_not_found", requests: 5},
		{name: "attempt response describes another attempt",
			setup: setup(baseAttempt("run_attempt", 2)), stop: "baseline_attempt/attempt_mismatch", requests: 6},
		// Creation in the same second is not earlier.
		{name: "baseline run created in the failed run's second",
			setup: setup(baseAttempt("created_at", "2026-11-01T10:00:00Z", "run_started_at", "2026-11-01T10:00:00Z"),
				baseJobs(timedJob(9001, tBaseRun, 1, "lint", "success", "2026-11-01T10:01:00Z", "2026-11-01T10:05:00Z"),
					timedJob(9002, tBaseRun, 1, "test", "success", "2026-11-01T10:01:00Z", "2026-11-01T10:10:00Z"))),
			stop: "pair/pairing_not_established", notPassed: map[string]string{"baseline_created_before_failed_run": "fail/not_earlier"}, requests: 7},
		// Every listed job must report its completion, and both jobs a name.
		{name: "another baseline job reports no completion",
			setup: setup(baseJobs(timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:01:00Z", ""),
				timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z"))),
			stop: "pair/pairing_not_established", notPassed: map[string]string{
				"baseline_jobs_completed_before_failed_attempt_started": "unknown/completed_at_missing"}, requests: 7},
		// An unselected job must also have coherent completed-job metadata:
		// its attempt stated, status completed, and its start and completion
		// within its attempt and before the failed attempt started.
		{name: "another baseline job says it is in progress",
			setup: setup(baseJobs(withFields(lint, "status", "in_progress"), test)),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_jobs_completed_before_failed_attempt_started": "fail/job_not_completed"}, requests: 7},
		{name: "another baseline job states no status",
			setup: setup(baseJobs(withFields(lint, "status", gone), test)),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_jobs_completed_before_failed_attempt_started": "unknown/status_missing"}, requests: 7},
		{name: "another baseline job does not state its attempt",
			setup: setup(baseJobs(withFields(lint, "run_attempt", gone), test)),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_jobs_completed_before_failed_attempt_started": "unknown/run_attempt_missing"}, requests: 7},
		{name: "another baseline job started before its attempt",
			setup: setup(baseJobs(timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:00:04Z", "2026-10-31T09:05:00Z"), test)),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_jobs_completed_before_failed_attempt_started": "fail/job_started_before_its_attempt"}, requests: 7},
		{name: "another baseline job completed before it started",
			setup: setup(baseJobs(timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:05:00Z", "2026-10-31T09:04:59Z"), test)),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_jobs_completed_before_failed_attempt_started": "fail/job_completed_before_it_started"}, requests: 7},
		{name: "another baseline job with an unexpected status",
			setup: setup(baseJobs(withFields(lint, "status", "STATUS-SENTINEL"), test)),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_jobs_completed_before_failed_attempt_started": "fail/job_not_completed"}, requests: 7},
		// Finding 1: the failed side's times are the pinned attempt's, not those
		// of the run's latest attempt, a rerun that started at 12:00.
		{name: "baseline job completed after the pinned failed attempt started, before its rerun",
			setup: setup(func(m *mockGH) {
				m.handle(api+runURI(), jsonReply(58, 200, runBody(2, "push", "completed", "failure")))
			},
				baseJobs(timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:01:00Z", "2026-11-01T11:30:00Z"), test)),
			stop: "pair/pairing_not_established", notPassed: map[string]string{"baseline_jobs_completed_before_failed_attempt_started": "fail/not_earlier"}, requests: 7},
		{name: "another baseline job without a start time",
			setup: setup(baseJobs(timedJob(9001, tBaseRun, 1, "lint", "success", "", "2026-10-31T09:05:00Z"), test)),
			stop:  "pair/pairing_not_established", notPassed: map[string]string{"baseline_jobs_completed_before_failed_attempt_started": "unknown/started_at_missing"}, requests: 7},
		{name: "pinned jobs without names",
			setup: setup(failedJobs(failedJob(2001, 1, "lint", "success"), failedJob(2002, 1, "", "failure")),
				baseJobs(lint, timedJob(9002, tBaseRun, 1, "", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z"))),
			stop: "pair/pairing_not_established", notPassed: map[string]string{"same_job_name": "unknown/job_name_missing",
				"job_name_unique_in_failed_attempt": "unknown/job_name_missing", "job_name_unique_in_baseline_attempt": "unknown/job_name_missing"}, requests: 7},
		// Metadata a success artifact cannot hold stops the capture after the
		// pairing passed, before the credential and the log.
		{name: "baseline attempt started before its run was created",
			setup: setup(baseAttempt("created_at", "2026-10-31T09:00:06Z")),
			stop:  "metadata/metadata_not_representable", notPassed: map[string]string{}, requests: 7},
		{name: "failed attempt started before its run was created",
			setup: setup(failedAttempt("created_at", "2026-11-01T11:00:01Z")),
			stop:  "metadata/metadata_not_representable", notPassed: map[string]string{}, requests: 7},
		{name: "timestamp with fractional seconds",
			setup: setup(baseAttempt("run_started_at", "2026-10-31T09:00:05.5Z")),
			stop:  "metadata/metadata_not_representable", notPassed: map[string]string{}, requests: 7},
		{name: "job names longer than the contract allows",
			setup: setup(failedJobs(failedJob(2001, 1, "lint", "success"), failedJob(2002, 1, long, "failure")),
				baseJobs(lint, timedJob(9002, tBaseRun, 1, long, "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z"))),
			stop: "metadata/metadata_not_representable", notPassed: map[string]string{}, requests: 7},
	}
}

func TestCaptureStops(t *testing.T) {
	for _, tc := range captureCases() {
		t.Run(tc.name, func(t *testing.T) {
			m := newMock(t)
			tc.setup(m)
			src := tokenSource()
			if tc.src != nil {
				src = tc.src()
			}
			base := tBaseRef
			if tc.base != nil {
				base = *tc.base
			}
			rep, raw := captureBaseline(context.Background(), tFailedRef, base, DefaultLimits(), m.transport(), src, captureOpt)
			stop := ""
			if rep.Stop != nil {
				stop = rep.Stop.Stage + "/" + rep.Stop.Code
			}
			if rep.Outcome != "stopped" || stop != tc.stop || raw != nil || rep.Artifact != nil {
				t.Fatalf("outcome %s, stop %q (%+v), %d bytes; want stopped with %s and no artifact", rep.Outcome, stop, rep.Stop, len(raw), tc.stop)
			}
			if tc.notPassed == nil {
				if len(rep.Checks) != 0 {
					t.Errorf("checks %+v; want none (stopped before the pairing)", rep.Checks)
				}
			} else {
				wantPairChecks(t, rep, tc.notPassed)
			}
			if len(rep.Requests) != tc.requests {
				t.Errorf("%d requests; want %d: %v", len(rep.Requests), tc.requests, m.keys())
			}
			if src.calls != tc.credCalls {
				t.Errorf("credential obtained %d times; want %d", src.calls, tc.credCalls)
			}
			for _, k := range m.keys() {
				if strings.Contains(k, "/logs") && tc.credCalls == 0 {
					t.Errorf("the log was requested before every check passed: %s", k)
				}
			}
			if s := strings.ToLower(reportJSON(t, rep)); strings.Contains(s, "sentinel") {
				t.Errorf("the report holds a sentinel: %s", s)
			}
			// The baseline's commit is printed only for a run shown to have
			// been created before the failed run: a later run's commit may be
			// the repair of the failure.
			if f := rep.Facts; f != nil {
				want := ""
				for _, c := range rep.Checks {
					if c.Check == "baseline_created_before_failed_run" && c.Result == resultPass {
						want = tCandSHA
					}
				}
				if f.Baseline.HeadSHA != want || (want == "" && strings.Contains(reportJSON(t, rep), tCandSHA)) {
					t.Errorf("baseline head_sha %q; want %q", f.Baseline.HeadSHA, want)
				}
			}
		})
	}
}

// TestCaptureReportsOnlyParsedTimes gives the baseline attempt an updated_at
// that is not a timestamp and its latest job a completion time in another
// form. The report holds neither text: it prints the parsed times only. The
// artifact could not hold them either, so the capture stops before the
// credential and the log.
func TestCaptureReportsOnlyParsedTimes(t *testing.T) {
	m := newMock(t)
	captureSide(m)
	m.handle(api+baseAttemptURI(tBaseRun, 1), jsonReply(54, 200, withFields(baseRunBody(1), "updated_at", "UPDATED-SENTINEL")))
	candJobs(m, tBaseRun, 1,
		timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:15:00+00:00"),
		timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z"))
	src := tokenSource()
	rep, raw := m.capture(src)
	text := reportJSON(t, rep)
	for _, s := range []string{"UPDATED-SENTINEL", "+00:00"} {
		if strings.Contains(text, s) {
			t.Errorf("the report holds %q", s)
		}
	}
	if c := rep.Facts; c == nil || c.Completion.RunUpdatedAt != "" || c.Completion.LatestJobCompletedAt != "2026-10-31T09:15:00Z" {
		t.Errorf("facts %+v", rep.Facts)
	}
	if rep.Stop == nil || rep.Stop.Stage+"/"+rep.Stop.Code != "metadata/metadata_not_representable" || raw != nil ||
		!strings.Contains(rep.Stop.Detail, "no credential was obtained and no log was requested") {
		t.Errorf("stop %+v, %d bytes", rep.Stop, len(raw))
	}
	if src.calls != 0 || len(rep.Requests) != 7 {
		t.Errorf("credential obtained %d times, %d requests; want none and 7", src.calls, len(rep.Requests))
	}
}

// TestCaptureAcceptsBoundaryJobTimes: an unselected job may start when its
// attempt starts and complete one second before the failed attempt starts,
// and a job may complete when it starts. The capture proceeds, and the
// artifact still leaves the whole run's completion unresolved.
func TestCaptureAcceptsBoundaryJobTimes(t *testing.T) {
	m := newMock(t)
	captureSide(m)
	m.handle(api+baseAttemptURI(tBaseRun, 1), jsonReply(54, 200, withFields(baseRunBody(1), "updated_at", "2026-11-01T10:59:59Z")))
	candJobs(m, tBaseRun, 1,
		timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:00:05Z", "2026-11-01T10:59:59Z"),
		timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z"),
		timedJob(9003, tBaseRun, 1, "docs", "success", "2026-10-31T09:30:00Z", "2026-10-31T09:30:00Z"))
	src := tokenSource()
	rep, raw := m.capture(src)
	if rep.Outcome != "captured" || raw == nil || src.calls != 1 {
		t.Fatalf("outcome %s, stop %+v, %d bytes, %d credential calls", rep.Outcome, rep.Stop, len(raw), src.calls)
	}
	wantPairChecks(t, rep, nil)
	if r := bundle.ValidateSuccessV0(raw); !r.Accepted() || rep.Artifact == nil || rep.Artifact.Status != "provisional" {
		t.Fatalf("artifact: %s at %s", r.Code, r.Pointer)
	}
	var doc struct {
		RunCompletion struct {
			Status               string `json:"status"`
			JobsListed           int64  `json:"jobs_listed"`
			JobsCompleted        int64  `json:"jobs_completed"`
			LatestJobCompletedAt string `json:"latest_job_completed_at"`
		} `json:"run_completion"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if rc := doc.RunCompletion; rc.Status != "unresolved" || rc.JobsListed != 3 || rc.JobsCompleted != 3 || rc.LatestJobCompletedAt != "2026-11-01T10:59:59Z" {
		t.Errorf("run_completion %+v", rc)
	}
	if !containsString(rep.Unresolved, "whole_run_completed_before_failed_attempt_started") {
		t.Errorf("unresolved %v", rep.Unresolved)
	}
}

// TestCaptureCountsOnlyCompletedJobs: run_completion counts a listed job as
// completed only when its status is completed and it has a completion time.
// A job in progress is not counted, and its completed_at is not the latest;
// nor is a job with status completed and no completion time.
func TestCaptureCountsOnlyCompletedJobs(t *testing.T) {
	m := newMock(t)
	captureSide(m)
	candJobs(m, tBaseRun, 1,
		withFields(timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:15:00Z"), "status", "in_progress"),
		timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z"),
		timedJob(9003, tBaseRun, 1, "docs", "success", "2026-10-31T09:01:00Z", ""))
	src := tokenSource()
	rep, raw := m.capture(src)
	if rep.Stop == nil || rep.Stop.Code != "pairing_not_established" || raw != nil || src.calls != 0 {
		t.Fatalf("stop %+v, %d bytes, %d credential calls", rep.Stop, len(raw), src.calls)
	}
	if c := rep.Facts.Completion; c.Status != "unresolved" || c.JobsListed != 3 || c.JobsCompleted != 1 || c.LatestJobCompletedAt != "2026-10-31T09:10:00Z" {
		t.Errorf("completion %+v", c)
	}
}

// pinnedFrom is a pinned run as read from these mock bodies.
func pinnedFrom(t *testing.T, run map[string]any, jobID int64, jobs ...map[string]any) *pinned {
	t.Helper()
	p := &pinned{}
	decode := func(v any, out any) {
		b, err := json.Marshal(v)
		if err == nil {
			err = json.Unmarshal(b, out)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	decode(run, &p.at)
	p.latest = p.at
	for _, j := range jobs {
		var d jobDoc
		decode(j, &d)
		p.jobs = append(p.jobs, d)
	}
	for i := range p.jobs {
		if p.jobs[i].ID == jobID {
			p.job = &p.jobs[i]
		}
	}
	if p.job == nil {
		t.Fatalf("job %d is not listed", jobID)
	}
	return p
}

// TestAllJobsCheckReasons checks baseline_jobs_completed_before_failed_attempt_started
// directly, including what listJobs already refuses (a job of another run or
// attempt), and its precedence: a contradiction in any job is a fail, the
// first one in list order; otherwise missing data in any job is unknown, the
// first one in list order.
func TestAllJobsCheckReasons(t *testing.T) {
	lint := timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:05:00Z")
	test := timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z")
	failedRun := runBody(1, "push", "completed", "failure")
	for _, tc := range []struct {
		name      string
		failedRun map[string]any
		baseRun   map[string]any
		jobs      []map[string]any
		want      string
	}{
		{"every job coherent", failedRun, baseRunBody(1), []map[string]any{lint, test}, "pass"},
		{"a job of another run", failedRun, baseRunBody(1), []map[string]any{withFields(lint, "run_id", 901), test}, "fail/job_of_another_run"},
		{"a job of another attempt", failedRun, baseRunBody(1), []map[string]any{withFields(lint, "run_attempt", 2), test}, "fail/job_of_another_attempt"},
		{"a later failing job wins over an unknown one", failedRun, baseRunBody(1),
			[]map[string]any{withFields(lint, "run_attempt", gone), withFields(test, "status", "queued")}, "fail/job_not_completed"},
		{"a contradiction wins over missing data in the same job", failedRun, baseRunBody(1),
			[]map[string]any{withFields(lint, "run_attempt", gone, "completed_at", "2026-10-31T09:00:59Z"), test}, "fail/job_completed_before_it_started"},
		{"a contradiction wins over a missing status", failedRun, baseRunBody(1),
			[]map[string]any{withFields(lint, "status", gone, "completed_at", "2026-10-31T09:00:59Z"), test}, "fail/job_completed_before_it_started"},
		{"a contradiction wins over a missing attempt start", failedRun, withFields(baseRunBody(1), "run_started_at", gone),
			[]map[string]any{withFields(lint, "completed_at", "2026-10-31T09:00:59Z"), test}, "fail/job_completed_before_it_started"},
		{"status is checked before the times", failedRun, baseRunBody(1),
			[]map[string]any{withFields(timedJob(9001, tBaseRun, 1, "lint", "success", "2026-10-31T09:00:01Z", "2026-10-31T09:05:00Z"), "status", "in_progress"), test},
			"fail/job_not_completed"},
		{"a contradiction between times not compared directly is missing data", failedRun, baseRunBody(1),
			[]map[string]any{withFields(lint, "started_at", nil, "completed_at", "2026-10-31T09:00:00Z"), test}, "unknown/started_at_missing"},
		{"the first failing job in list order", failedRun, baseRunBody(1),
			[]map[string]any{withFields(lint, "status", "queued"), withFields(test, "completed_at", "2026-11-01T11:00:00Z")}, "fail/job_not_completed"},
		{"a completion when the failed attempt started", failedRun, baseRunBody(1),
			[]map[string]any{withFields(lint, "completed_at", "2026-11-01T11:00:00Z"), test}, "fail/not_earlier"},
		{"the first unknown job in list order", failedRun, baseRunBody(1),
			[]map[string]any{withFields(lint, "started_at", nil), withFields(test, "completed_at", nil)}, "unknown/started_at_missing"},
		{"the baseline attempt's start missing", failedRun, withFields(baseRunBody(1), "run_started_at", gone),
			[]map[string]any{lint, test}, "unknown/run_started_at_missing"},
		{"the failed attempt's start missing", withFields(failedRun, "run_started_at", gone), baseRunBody(1),
			[]map[string]any{lint, test}, "unknown/failed_run_started_at_missing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := pinnedFrom(t, tc.failedRun, 2002, failedJob(2001, 1, "lint", "success"), failedJob(2002, 1, "test", "failure"))
			b := pinnedFrom(t, tc.baseRun, 9002, tc.jobs...)
			checks, _ := pairingChecks(f, b)
			got := ""
			for _, c := range checks {
				if c.Check == "baseline_jobs_completed_before_failed_attempt_started" {
					got = c.Result
					if c.Reason != "" {
						got += "/" + c.Reason
					}
				}
			}
			if got != tc.want {
				t.Errorf("%s; want %s", got, tc.want)
			}
		})
	}
}

// TestCaptureRecordsThePinnedFailedAttempt: when the failed run has a later
// rerun (attempt 2, started 12:00), the artifact's failed_reference is the
// pinned attempt 1's, started 11:00.
func TestCaptureRecordsThePinnedFailedAttempt(t *testing.T) {
	m := newMock(t)
	captureSide(m)
	m.handle(api+runURI(), jsonReply(58, 200, runBody(2, "push", "completed", "failure")))
	rep, raw := m.capture(tokenSource())
	if rep.Outcome != "captured" || raw == nil {
		t.Fatalf("outcome %s, stop %+v", rep.Outcome, rep.Stop)
	}
	var doc struct {
		FailedReference struct {
			RunAttempt       int64  `json:"run_attempt"`
			CreatedAt        string `json:"created_at"`
			AttemptStartedAt string `json:"attempt_started_at"`
		} `json:"failed_reference"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if fr := doc.FailedReference; fr.RunAttempt != 1 || fr.CreatedAt != "2026-11-01T10:00:00Z" || fr.AttemptStartedAt != "2026-11-01T11:00:00Z" {
		t.Errorf("failed_reference %+v; want attempt 1, started 11:00", fr)
	}
	if f := rep.Facts.Failed; f.Attempt != 1 || f.LatestAttempt != 2 || f.AttemptStartedAt != "2026-11-01T11:00:00Z" {
		t.Errorf("facts %+v", f)
	}
}

// checkResults returns the named checks' results as "result/reason".
func checkResults(checks []Check, names ...string) []string {
	var out []string
	for _, n := range names {
		for _, c := range checks {
			if c.Check == n {
				r := c.Result
				if c.Reason != "" {
					r += "/" + c.Reason
				}
				out = append(out, r)
			}
		}
	}
	return out
}

var failedTimeChecks = []string{"baseline_attempt_started_before_failed_attempt",
	"baseline_job_completed_before_failed_attempt_started", "baseline_jobs_completed_before_failed_attempt_started"}

// TestFailedTimesComeFromThePinnedAttempt: checks 16-18 compare with the
// pinned failed attempt's start (11:00), not with that of the run's latest
// attempt, a rerun that started at 12:00. A baseline attempt that started at
// 11:30 fails all three.
func TestFailedTimesComeFromThePinnedAttempt(t *testing.T) {
	f := pinnedFrom(t, runBody(1, "push", "completed", "failure"), 2002, failedJob(2001, 1, "lint", "success"), failedJob(2002, 1, "test", "failure"))
	f.latest = pinnedFrom(t, runBody(2, "push", "completed", "failure"), 2002, failedJob(2002, 2, "test", "failure")).at
	b := pinnedFrom(t, withFields(baseRunBody(1), "created_at", "2026-11-01T09:59:00Z", "run_started_at", "2026-11-01T11:30:00Z"), 9002,
		timedJob(9002, tBaseRun, 1, "test", "success", "2026-11-01T11:31:00Z", "2026-11-01T11:40:00Z"))
	checks, _ := pairingChecks(f, b)
	got := strings.Join(checkResults(checks, failedTimeChecks...), " ")
	if want := "fail/not_earlier fail/not_earlier fail/not_earlier"; got != want {
		t.Errorf("%s; want %s", got, want)
	}
}

// TestMissingFailedStartReasons: when the failed attempt's start is missing,
// checks 16-18 are unknown and say so; when the baseline attempt's start is
// missing, checks 16 and 18 say that instead.
func TestMissingFailedStartReasons(t *testing.T) {
	jobs := []map[string]any{timedJob(9002, tBaseRun, 1, "test", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z")}
	for _, tc := range []struct {
		name              string
		failedRun, baseRn map[string]any
		want              string
	}{
		{"failed attempt's start missing", withFields(runBody(1, "push", "completed", "failure"), "run_started_at", gone), baseRunBody(1),
			"unknown/failed_run_started_at_missing unknown/failed_run_started_at_missing unknown/failed_run_started_at_missing"},
		{"baseline attempt's start missing", runBody(1, "push", "completed", "failure"), withFields(baseRunBody(1), "run_started_at", gone),
			"unknown/run_started_at_missing pass unknown/run_started_at_missing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := pinnedFrom(t, tc.failedRun, 2002, failedJob(2001, 1, "lint", "success"), failedJob(2002, 1, "test", "failure"))
			checks, _ := pairingChecks(f, pinnedFrom(t, tc.baseRn, 9002, jobs...))
			if got := strings.Join(checkResults(checks, failedTimeChecks...), " "); got != tc.want {
				t.Errorf("%s; want %s", got, tc.want)
			}
		})
	}
}

// TestCaptureWithoutCredential: with -auth none the allowance must cover the
// unauthenticated job-log link as well, and nothing is authenticated.
func TestCaptureWithoutCredential(t *testing.T) {
	t.Run("captured", func(t *testing.T) {
		m := newMock(t)
		captureSide(m)
		rep, raw := captureBaseline(context.Background(), tFailedRef, tBaseRef, DefaultLimits(), m.transport(), nil, captureOpt)
		if rep.Outcome != "captured" || raw == nil || rep.Auth != "none" || rep.Allowance == nil || rep.Allowance.Needed != 11 {
			t.Fatalf("outcome %s, stop %+v, auth %s, allowance %+v", rep.Outcome, rep.Stop, rep.Auth, rep.Allowance)
		}
		for _, q := range rep.Requests {
			if q.Authenticated {
				t.Errorf("request %s was authenticated", q.Stage)
			}
		}
		var doc struct {
			Sources []struct {
				Authentication string `json:"authentication"`
			} `json:"sources"`
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		if rep.Log == nil || rep.Log.Authentication != "none" || len(doc.Sources) == 0 || doc.Sources[0].Authentication != "none" {
			t.Errorf("log %+v, artifact sources %+v", rep.Log, doc.Sources)
		}
	})
	// 10 core requests remain: enough with gh, one short without it.
	for _, tc := range []struct {
		name    string
		src     credentialSource
		outcome string
	}{{"gh", tokenSource(), "captured"}, {"none", nil, "stopped"}} {
		t.Run("allowance of 10 with "+tc.name, func(t *testing.T) {
			m := newMock(t)
			captureSide(m)
			m.handle(api+"/rate_limit", jsonReply(10, 200, rateLimitBody(10)))
			rep, _ := captureBaseline(context.Background(), tFailedRef, tBaseRef, DefaultLimits(), m.transport(), tc.src, captureOpt)
			if rep.Outcome != tc.outcome || (tc.outcome == "stopped" && (rep.Stop == nil || rep.Stop.Code != "rate_limit_low" || len(rep.Requests) != 1)) {
				t.Errorf("outcome %s, stop %+v, %d requests; want %s", rep.Outcome, rep.Stop, len(rep.Requests), tc.outcome)
			}
		})
	}
}

func TestCaptureInvalidInput(t *testing.T) {
	for name, refs := range map[string][2]RunRef{
		"failed run without an attempt": {{Owner: tOwner, Repo: tRepo, RunID: tRun, JobID: 2002}, tBaseRef},
		"baseline without a job":        {tFailedRef, {Owner: tOwner, Repo: tRepo, RunID: tBaseRun, Attempt: 1}},
		"another repository":            {tFailedRef, {Owner: tOwner, Repo: "other", RunID: tBaseRun, Attempt: 1, JobID: 9002}},
		"the same run":                  {tFailedRef, {Owner: tOwner, Repo: tRepo, RunID: tRun, Attempt: 1, JobID: 2001}},
		"invalid owner":                 {{Owner: "bad owner", Repo: tRepo, RunID: tRun, Attempt: 1, JobID: 2002}, tBaseRef},
	} {
		t.Run(name, func(t *testing.T) {
			m := newMock(t)
			src := tokenSource()
			rep, raw := captureBaseline(context.Background(), refs[0], refs[1], DefaultLimits(), m.transport(), src, captureOpt)
			if rep.Stop == nil || rep.Stop.Code != "invalid_input" || raw != nil || len(m.keys()) != 0 || src.calls != 0 {
				t.Errorf("stop %+v, %d bytes, %d requests, %d credential calls; want invalid_input and nothing requested", rep.Stop, len(raw), len(m.keys()), src.calls)
			}
		})
	}
}

// TestCaptureRedacts puts a token and a private-key block in the log and
// checks that neither reaches the artifact or the report, and that both are
// counted.
func TestCaptureRedacts(t *testing.T) {
	token := "ghp_" + strings.Repeat("R4", 18)
	key := "MIIE" + "CAPTUREKEYSENTINEL" + strings.Repeat("B", 40)
	log := strings.Join([]string{
		"2026-10-31T09:01:01.0000000Z ##[group]Run npm test",
		"2026-10-31T09:01:01.0000000Z registry token " + token,
		"-----BEGIN OPENSSH PRIVATE KEY-----",
		key,
		"-----END OPENSSH PRIVATE KEY-----",
		"2026-10-31T09:10:00.0000000Z done",
	}, "\n") + "\n"
	m := newMock(t)
	captureSide(m)
	m.logRedirect(9002, textReply(log))
	rep, raw := m.capture(tokenSource())
	if rep.Outcome != "captured" || raw == nil {
		t.Fatalf("outcome %s, stop %+v", rep.Outcome, rep.Stop)
	}
	for _, s := range []string{"R4R4R4R4R4R4", "CAPTUREKEYSENTINEL"} {
		if strings.Contains(string(raw), s) || strings.Contains(reportJSON(t, rep), s) {
			t.Errorf("%q reached the artifact or the report", s)
		}
	}
	a := rep.Artifact
	if a.Redactions["github-token"] != 1 || a.OmittedLines["redacted"] != 3 || a.IncludedLines != 3 {
		t.Errorf("artifact counts %+v", a)
	}
}

// TestCapturePrintsNoUntrustedText puts sentinels in every free-text field of
// both runs and jobs and checks that none reaches the report. The artifact
// holds the job name, branch and path as evidence; it is never printed.
func TestCapturePrintsNoUntrustedText(t *testing.T) {
	text := func(m map[string]any) map[string]any {
		return withFields(m, "name", "WORKFLOW-NAME-SENTINEL", "path", ".github/workflows/PATH-SENTINEL.yml", "head_branch", "BRANCH-SENTINEL",
			"display_title", "COMMIT-TITLE-SENTINEL", "actor", map[string]any{"login": "ACTOR-SENTINEL"},
			"head_commit", map[string]any{"message": "COMMIT-MESSAGE-SENTINEL", "author": map[string]any{"email": "author@email-sentinel.example"}})
	}
	job := func(j map[string]any) map[string]any {
		return withFields(j, "name", "JOB-NAME-SENTINEL", "labels", []string{"LABEL-SENTINEL"}, "runner_name", "RUNNER-SENTINEL",
			"workflow_name", "WORKFLOW-NAME-SENTINEL", "head_branch", "BRANCH-SENTINEL")
	}
	m := newMock(t)
	m.handle(api+"/rate_limit", jsonReply(59, 200, rateLimitBody(59)))
	m.handle(api+runURI(), jsonReply(58, 200, text(runBody(1, "push", "completed", "failure"))))
	m.handle(api+attemptURI(1), jsonReply(57, 200, text(runBody(1, "push", "completed", "failure"))))
	m.handle(api+jobsURI(1, 1), jsonReply(56, 200, jobsBody(job(failedJob(2002, 1, "x", "failure")))))
	m.handle(api+baseRunURI(tBaseRun), jsonReply(55, 200, text(baseRunBody(1))))
	m.handle(api+baseAttemptURI(tBaseRun, 1), jsonReply(54, 200, text(baseRunBody(1))))
	candJobs(m, tBaseRun, 1, job(timedJob(9002, tBaseRun, 1, "x", "success", "2026-10-31T09:01:00Z", "2026-10-31T09:10:00Z")))
	m.logRedirect(9002, textReply("2026-10-31T09:01:01.0000000Z ##[group]Run LOG-TEXT-SENTINEL\n"))
	rep, raw := m.capture(tokenSource())
	if rep.Outcome != "captured" || raw == nil {
		t.Fatalf("outcome %s, stop %+v", rep.Outcome, rep.Stop)
	}
	if s := strings.ToLower(reportJSON(t, rep)); strings.Contains(s, "sentinel") {
		t.Errorf("the report holds a sentinel: %s", s)
	}
}

// TestCaptureWithheldWhenTheCredentialLeaks: a log that holds a piece of the
// credential gives no artifact.
func TestCaptureWithheldWhenTheCredentialLeaks(t *testing.T) {
	m := newMock(t)
	captureSide(m)
	m.logRedirect(9002, textReply("2026-10-31T09:01:01.0000000Z echo "+strings.ToLower(tToken[4:])+"\n"))
	rep, raw := m.capture(tokenSource())
	if raw != nil || rep.Stop == nil || rep.Stop.Code != "credential_in_output" {
		t.Errorf("stop %+v, %d bytes; want credential_in_output and no artifact", rep.Stop, len(raw))
	}
}

var _ = http.StatusOK
