package github

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
	"testing"
)

// Synthetic expected cases for PreviewCandidates, written before it was
// implemented. Every response is invented for these tests; none is a real
// GitHub response. The failed attempt is runBody's: run 1001 of workflow 99
// on branch main, created 2026-11-01T10:00:00Z, attempt 1 started at
// 11:00:00Z and attempt 2 at 12:00:00Z. Its failed job is 2002, named "test"
// unless a case says otherwise, with the label ubuntu-latest.

const (
	tCandSHA = "89abcdef0123456789abcdef0123456789abcdef"
	// The one search for earlier runs, as the API receives it.
	tSearchURI = "/repos/probe-test/fixture/actions/workflows/99/runs?branch=main&created=%3C2026-11-01T10%3A00%3A00Z&event=push&exclude_pull_requests=true&per_page=5&status=success"
)

func candJobsURI(run, attempt int64, page int) string {
	return fmt.Sprintf("/repos/%s/%s/actions/runs/%d/attempts/%d/jobs?page=%d&per_page=100", tOwner, tRepo, run, attempt, page)
}

// candRun is a successful push run of workflow 99 on main in the same
// repository, as the search lists it.
func candRun(id, attempt int64, created, started string) map[string]any {
	repo := map[string]any{"id": 42, "full_name": tOwner + "/" + tRepo, "private": false}
	return map[string]any{
		"id": id, "name": "CI", "head_branch": "main", "head_sha": tCandSHA, "path": ".github/workflows/ci.yml",
		"run_number": 6, "run_attempt": attempt, "event": "push", "status": "completed", "conclusion": "success",
		"workflow_id": 99, "created_at": created, "updated_at": started, "run_started_at": started,
		"repository": repo, "head_repository": repo,
	}
}

// earlier is a run created and started well before the failed run.
func earlier(id int64) map[string]any {
	return candRun(id, 1, "2026-10-31T09:00:00Z", "2026-10-31T09:00:05Z")
}

func candJob(id, run, attempt int64, name, conclusion, completed string) map[string]any {
	return map[string]any{
		"id": id, "run_id": run, "run_attempt": attempt, "head_sha": tCandSHA, "status": "completed",
		"conclusion": nullable(conclusion), "name": name, "started_at": "2026-10-31T09:01:00Z", "completed_at": nullable(completed),
		"labels": []string{"ubuntu-latest"}, "steps": []any{},
	}
}

// timedJob is candJob with the job's own start time. Use it for a run that
// started after candJob's default start, 2026-10-31T09:01:00Z.
func timedJob(id, run, attempt int64, name, conclusion, started, completed string) map[string]any {
	return withFields(candJob(id, run, attempt, name, conclusion, completed), "started_at", nullable(started))
}

// okJob is a successful job named name that completed before the failed run.
func okJob(id, run, attempt int64, name string) map[string]any {
	return candJob(id, run, attempt, name, "success", "2026-10-31T09:10:00Z")
}

func runsBody(total int, runs ...map[string]any) map[string]any {
	if runs == nil {
		runs = []map[string]any{}
	}
	return map[string]any{"total_count": total, "workflow_runs": runs}
}

type absentField struct{}

// gone, as a value for withFields, removes the field.
var gone = absentField{}

func withFields(m map[string]any, kv ...any) map[string]any {
	out := maps.Clone(m)
	for i := 0; i+1 < len(kv); i += 2 {
		if kv[i+1] == gone {
			delete(out, kv[i].(string))
		} else {
			out[kv[i].(string)] = kv[i+1]
		}
	}
	return out
}

// failedJob is a job of the failed attempt: probe_test.go's jobBody, with
// times within its attempt. runBody's attempt N starts at 1N:00:00Z, and the
// job runs from 1N:01 to 1N:05 on 2026-11-01.
func failedJob(id, attempt int64, name, conclusion string) map[string]any {
	return withFields(jobBody(id, attempt, name, conclusion),
		"started_at", fmt.Sprintf("2026-11-01T1%d:01:00Z", attempt), "completed_at", fmt.Sprintf("2026-11-01T1%d:05:00Z", attempt))
}

// failedSide installs the allowance, the failed run at its latest attempt,
// that attempt and its one page of jobs: by default lint (success) and test
// (failure, job 2002).
func failedSide(m *mockGH, latest int64, jobs ...map[string]any) {
	if jobs == nil {
		jobs = []map[string]any{failedJob(2001, latest, "lint", "success"), failedJob(2002, latest, "test", "failure")}
	}
	m.standard(latest, map[int64][]map[string]any{latest: jobs})
}

func search(m *mockGH, remaining int64, total int, runs ...map[string]any) {
	m.handle(api+tSearchURI, jsonReply(remaining, 200, runsBody(total, runs...)))
}

func candJobs(m *mockGH, run, attempt int64, jobs ...map[string]any) {
	m.handle(api+candJobsURI(run, attempt, 1), jsonReply(50, 200, jobsBody(jobs...)))
}

// manyJobs is n jobs of run, attempt, named "shard N", with ids from first.
func manyJobs(run, attempt, first int64, n int) []map[string]any {
	var out []map[string]any
	for i := range n {
		out = append(out, okJob(first+int64(i), run, attempt, fmt.Sprintf("shard %d", i)))
	}
	return out
}

func jobsPage(m *mockGH, run, attempt int64, page int, total int, jobs []map[string]any) {
	m.handle(api+candJobsURI(run, attempt, page), jsonReply(50, 200, map[string]any{"total_count": total, "jobs": jobs}))
}

// The checks, in report order, and what the preview must say about each.
var checkOrder = []string{
	"same_repository", "same_workflow_id", "push_event", "completed_with_success", "same_branch_name",
	"created_before_failed_run", "attempt_started_before_failed_attempt",
	"one_job_with_same_name", "job_succeeded", "job_timeline_coherent", "job_completed_before_failed_attempt_started",
}

// jobChecks marks the four job checks: the name check with name, the other
// three with rest.
func jobChecks(name, rest string) map[string]string {
	return map[string]string{"one_job_with_same_name": name, "job_succeeded": rest, "job_timeline_coherent": rest,
		"job_completed_before_failed_attempt_started": rest}
}

func plus(a map[string]string, b ...map[string]string) map[string]string {
	out := maps.Clone(a)
	if out == nil {
		out = map[string]string{}
	}
	for _, m := range b {
		maps.Copy(out, m)
	}
	return out
}

var (
	runChecksFailed = jobChecks("not_checked/run_checks_not_all_passed", "not_checked/run_checks_not_all_passed")
	stoppedChecks   = jobChecks("not_checked/preview_stopped", "not_checked/preview_stopped")
	noSingleJob     = func(name string) map[string]string { return jobChecks(name, "not_checked/no_single_job") }
)

type wantCand struct {
	run    int64
	state  string
	checks map[string]string // every check that did not pass, as "result/reason"
	job    int64             // the one job with the failed job's name; 0 for none
	same   []int64           // the job IDs when several have that name
	labels string            // facts.runner_labels; "" means not_checked
	sha    string            // facts.head_sha; "" means different_from_failed_run
}

type previewCase struct {
	name     string
	ref      RunRef
	lim      func(*Limits)
	setup    func(*mockGH)
	outcome  string
	stop     string // "stage/code"; "" for none
	requests int
	cands    []wantCand
}

var otherRepo = map[string]any{"id": 43, "full_name": tOwner + "/other", "private": false}

func previewCases() []previewCase {
	return []previewCase{
		{
			name: "valid earlier candidate",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(900))
				candJobs(m, 900, 1, okJob(9001, 900, 1, "lint"), okJob(9002, 900, 1, "test"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 900, state: "candidate", job: 9002, labels: "same"}},
		},
		{
			name: "different workflow or branch",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 3,
					withFields(earlier(901), "workflow_id", 98),
					withFields(earlier(902), "head_branch", "release"),
					withFields(earlier(903), "head_branch", nil))
			},
			outcome: "complete", requests: 5,
			cands: []wantCand{
				{run: 901, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{"same_workflow_id": "fail/different_workflow_id"})},
				{run: 902, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{"same_branch_name": "fail/different_branch_name"})},
				{run: 903, state: "unknown", checks: plus(runChecksFailed, map[string]string{"same_branch_name": "unknown/head_branch_missing"})},
			},
		},
		{
			name: "renamed job",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(904))
				candJobs(m, 904, 1, okJob(9041, 904, 1, "lint"), okJob(9042, 904, 1, "unit tests"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 904, state: "not_candidate", checks: noSingleJob("fail/no_job_with_same_name")}},
		},
		{
			name: "matrix jobs",
			setup: func(m *mockGH) {
				failedSide(m, 1, failedJob(2001, 1, "test (ubuntu-latest, 18)", "success"), failedJob(2002, 1, "test (ubuntu-latest, 20)", "failure"))
				search(m, 55, 2, earlier(905), earlier(906))
				candJobs(m, 905, 1, okJob(9051, 905, 1, "test (ubuntu-latest, 18)"), okJob(9052, 905, 1, "test (ubuntu-latest, 20)"))
				candJobs(m, 906, 1, okJob(9061, 906, 1, "test (ubuntu-latest, 22)"))
			},
			outcome: "complete", requests: 7,
			cands: []wantCand{
				{run: 905, state: "candidate", job: 9052, labels: "same"},
				{run: 906, state: "not_candidate", checks: noSingleJob("fail/no_job_with_same_name")},
			},
		},
		{
			name: "several jobs with the same name",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(907))
				candJobs(m, 907, 1, okJob(9071, 907, 1, "test"), okJob(9072, 907, 1, "test"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 907, state: "unknown", checks: noSingleJob("unknown/several_jobs_with_same_name"), same: []int64{9071, 9072}}},
		},
		{
			name: "rerun attempts of candidates",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 3,
					candRun(908, 2, "2026-10-30T08:00:00Z", "2026-10-31T12:00:00Z"), // rerun before the failed attempt
					candRun(909, 2, "2026-10-31T08:00:00Z", "2026-11-01T11:30:00Z"), // rerun after the failed attempt started
					candRun(910, 2, "2026-10-31T07:00:00Z", "2026-10-31T13:00:00Z")) // rerun whose job list lacks the job
				candJobs(m, 908, 2, timedJob(9082, 908, 2, "test", "success", "2026-10-31T12:01:00Z", "2026-10-31T12:10:00Z"))
				candJobs(m, 910, 2, candJob(9101, 910, 2, "lint", "success", "2026-10-31T13:05:00Z"))
			},
			outcome: "complete", requests: 7,
			cands: []wantCand{
				{run: 908, state: "candidate", job: 9082, labels: "same"},
				{run: 909, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{"attempt_started_before_failed_attempt": "fail/not_earlier"})},
				{run: 910, state: "unknown", checks: noSingleJob("unknown/rerun_attempt_lists_no_such_job")},
			},
		},
		{
			name: "failed attempt is a rerun",
			ref:  RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, Attempt: 2},
			setup: func(m *mockGH) {
				failedSide(m, 2) // attempt 2 started at 12:00
				search(m, 55, 1, candRun(911, 1, "2026-11-01T09:30:00Z", "2026-11-01T11:30:00Z"))
				candJobs(m, 911, 1, timedJob(9111, 911, 1, "test", "success", "2026-11-01T11:31:00Z", "2026-11-01T11:40:00Z"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 911, state: "candidate", job: 9111, labels: "same"}},
		},
		{
			name: "runs that are not earlier",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 2,
					candRun(912, 1, "2026-11-01T10:00:00Z", "2026-11-01T10:00:05Z"), // created in the same second
					candRun(913, 1, "2026-11-02T09:00:00Z", "2026-11-02T09:00:05Z"))
			},
			outcome: "complete", requests: 5,
			cands: []wantCand{
				{run: 912, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{"created_before_failed_run": "fail/not_earlier"})},
				{run: 913, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{
					"created_before_failed_run": "fail/not_earlier", "attempt_started_before_failed_attempt": "fail/not_earlier"})},
			},
		},
		{
			name: "job completed after the failed attempt started",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, candRun(914, 1, "2026-11-01T09:50:00Z", "2026-11-01T10:55:00Z"))
				candJobs(m, 914, 1, timedJob(9141, 914, 1, "test", "success", "2026-11-01T10:56:00Z", "2026-11-01T11:05:00Z"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 914, state: "not_candidate", job: 9141, labels: "same",
				checks: map[string]string{"job_completed_before_failed_attempt_started": "fail/not_earlier"}}},
		},
		{
			name: "no candidate",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 0)
			},
			outcome: "complete", requests: 5,
		},
		{
			name: "incomplete candidate metadata",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 4,
					withFields(earlier(915), "run_started_at", gone),
					withFields(earlier(916), "created_at", "yesterday", "head_sha", "not-a-sha"),
					withFields(earlier(917), "run_attempt", gone),
					earlier(918))
				candJobs(m, 918, 1, candJob(9181, 918, 1, "test", "success", ""))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{
				{run: 915, state: "unknown", checks: plus(runChecksFailed, map[string]string{"attempt_started_before_failed_attempt": "unknown/run_started_at_missing"})},
				{run: 916, state: "unknown", sha: "unknown", checks: plus(runChecksFailed, map[string]string{"created_before_failed_run": "unknown/created_at_missing"})},
				{run: 917, state: "unknown", checks: noSingleJob("unknown/attempt_missing")},
				{run: 918, state: "unknown", job: 9181, labels: "same", checks: map[string]string{
					"job_timeline_coherent": "unknown/completed_at_missing", "job_completed_before_failed_attempt_started": "unknown/completed_at_missing"}},
			},
		},
		{
			name: "failed attempt has no branch",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				m.handle(api+attemptURI(1), jsonReply(57, 200, withFields(runBody(1, "push", "completed", "failure"), "head_branch", nil)))
			},
			outcome: "incomplete", stop: "search/failed_run_incomplete", requests: 4,
		},
		{
			name: "candidate job list over the page limit",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(919))
				for p := 1; p <= 3; p++ {
					jobsPage(m, 919, 1, p, 350, manyJobs(919, 1, int64(100000+100*p), 100))
				}
			},
			outcome: "complete", requests: 8,
			cands: []wantCand{{run: 919, state: "unknown", checks: noSingleJob("unknown/job_list_partial")}},
		},
		{
			name: "candidate job found on the second page",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(920))
				jobsPage(m, 920, 1, 1, 150, manyJobs(920, 1, 200000, 100))
				jobsPage(m, 920, 1, 2, 150, append(manyJobs(920, 1, 200100, 49), okJob(9200, 920, 1, "test")))
			},
			outcome: "complete", requests: 7,
			cands: []wantCand{{run: 920, state: "candidate", job: 9200, labels: "same"}},
		},
		{
			name: "one page allowed and the job list is longer",
			lim:  func(l *Limits) { l.MaxJobPages = 1 },
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(921))
				jobsPage(m, 921, 1, 1, 150, append(manyJobs(921, 1, 210000, 99), okJob(9210, 921, 1, "test")))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 921, state: "unknown", checks: noSingleJob("unknown/job_list_partial")}},
		},
		{
			name: "allowance too low",
			setup: func(m *mockGH) {
				m.handle(api+"/rate_limit", jsonReply(20, 200, rateLimitBody(20)))
			},
			outcome: "stopped", stop: "allowance/rate_limit_low", requests: 1,
		},
		{
			name: "search answers with the primary rate limit",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				m.handle(api+tSearchURI, jsonReply(0, 403, map[string]any{"message": "API rate limit exceeded for 203.0.113.9."}))
			},
			outcome: "incomplete", stop: "candidates/rate_limited", requests: 5,
		},
		{
			name: "candidate jobs answer with a secondary rate limit",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 2, earlier(922), earlier(923))
				candJobs(m, 922, 1, okJob(9221, 922, 1, "test"))
				m.handle(api+candJobsURI(923, 1, 1), func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Retry-After", "60")
					jsonReply(40, 429, map[string]any{"message": "You have exceeded a secondary rate limit."})(w, r)
				})
			},
			outcome: "incomplete", stop: "candidate_jobs/rate_limited", requests: 7,
			cands: []wantCand{
				{run: 922, state: "candidate", job: 9221, labels: "same"},
				{run: 923, state: "unknown", checks: stoppedChecks},
			},
		},
		{
			name: "search spends the last request of the allowance",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 0, 1, earlier(924))
			},
			outcome: "incomplete", stop: "candidate_jobs/rate_limited", requests: 5,
			cands: []wantCand{{run: 924, state: "unknown", checks: stoppedChecks}},
		},
		{
			name: "request limit",
			lim:  func(l *Limits) { l.MaxRequests = 6 },
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 2, earlier(925), earlier(926))
				candJobs(m, 925, 1, okJob(9251, 925, 1, "test"))
			},
			outcome: "incomplete", stop: "candidate_jobs/request_limit", requests: 6,
			cands: []wantCand{
				{run: 925, state: "candidate", job: 9251, labels: "same"},
				{run: 926, state: "unknown", checks: stoppedChecks},
			},
		},
		{
			name:    "invalid run reference",
			ref:     RunRef{Owner: "bad owner", Repo: tRepo, RunID: tRun},
			setup:   func(m *mockGH) {},
			outcome: "stopped", stop: "input/invalid_input", requests: 0,
		},
		{
			name:    "invalid limits",
			lim:     func(l *Limits) { l.MaxRequests = 0 },
			setup:   func(m *mockGH) {},
			outcome: "stopped", stop: "input/invalid_limits", requests: 0,
		},
		{
			name: "failed run did not fail",
			setup: func(m *mockGH) {
				m.handle(api+"/rate_limit", jsonReply(59, 200, rateLimitBody(59)))
				m.handle(api+runURI(), jsonReply(58, 200, runBody(1, "push", "completed", "success")))
				m.handle(api+attemptURI(1), jsonReply(57, 200, runBody(1, "push", "completed", "success")))
			},
			outcome: "stopped", stop: "attempt/run_not_eligible", requests: 3,
		},
		{
			name: "failed run is not a push",
			setup: func(m *mockGH) {
				m.handle(api+"/rate_limit", jsonReply(59, 200, rateLimitBody(59)))
				m.handle(api+runURI(), jsonReply(58, 200, runBody(1, "pull_request", "completed", "failure")))
				m.handle(api+attemptURI(1), jsonReply(57, 200, runBody(1, "pull_request", "completed", "failure")))
			},
			outcome: "stopped", stop: "attempt/run_not_eligible", requests: 3,
		},
		{
			name: "private repository",
			setup: func(m *mockGH) {
				m.handle(api+"/rate_limit", jsonReply(59, 200, rateLimitBody(59)))
				m.handle(api+runURI(), jsonReply(58, 200, withFields(runBody(1, "push", "completed", "failure"),
					"repository", map[string]any{"id": 42, "full_name": tOwner + "/" + tRepo, "private": true})))
			},
			outcome: "stopped", stop: "run/repository_not_public", requests: 2,
		},
		{
			name: "attempt not found",
			ref:  RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, Attempt: 3},
			setup: func(m *mockGH) {
				m.handle(api+"/rate_limit", jsonReply(59, 200, rateLimitBody(59)))
				m.handle(api+runURI(), jsonReply(58, 200, runBody(1, "push", "completed", "failure")))
			},
			outcome: "stopped", stop: "run/attempt_not_found", requests: 2,
		},
		{
			name: "several failed jobs without -job",
			setup: func(m *mockGH) {
				failedSide(m, 1, failedJob(2002, 1, "test", "failure"), failedJob(2003, 1, "build", "failure"))
			},
			outcome: "stopped", stop: "select/job_choice_required", requests: 4,
		},
		{
			name: "-job names a job that did not fail",
			ref:  RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, JobID: 2001},
			setup: func(m *mockGH) {
				failedSide(m, 1)
			},
			outcome: "stopped", stop: "select/job_not_failed", requests: 4,
		},
		{
			name: "-job selects one of several failed jobs",
			ref:  RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, JobID: 2003},
			setup: func(m *mockGH) {
				failedSide(m, 1, failedJob(2002, 1, "test", "failure"), failedJob(2003, 1, "build", "failure"))
				search(m, 55, 1, earlier(935))
				candJobs(m, 935, 1, okJob(9351, 935, 1, "test"), okJob(9352, 935, 1, "build"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 935, state: "candidate", job: 9352, labels: "same"}},
		},
		{
			name: "run-level differences",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 4,
					withFields(earlier(927), "repository", otherRepo),
					withFields(earlier(928), "head_repository", otherRepo),
					withFields(earlier(929), "event", "workflow_dispatch"),
					withFields(earlier(930), "conclusion", "failure"))
			},
			outcome: "complete", requests: 5,
			cands: []wantCand{
				{run: 927, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{"same_repository": "fail/different_repository"})},
				{run: 928, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{"same_repository": "fail/head_repository_differs"})},
				{run: 929, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{"push_event": "fail/not_push"})},
				{run: 930, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{"completed_with_success": "fail/not_completed_with_success"})},
			},
		},
		{
			name: "job with the same name was skipped",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(931))
				candJobs(m, 931, 1, candJob(9311, 931, 1, "test", "skipped", "2026-10-31T09:10:00Z"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 931, state: "not_candidate", job: 9311, labels: "same", checks: map[string]string{"job_succeeded": "fail/not_success"}}},
		},
		{
			name: "labels differ and head_sha is the same",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, withFields(earlier(932), "head_sha", tSHA))
				candJobs(m, 932, 1, withFields(okJob(9321, 932, 1, "test"), "labels", []string{"ubuntu-22.04"}))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 932, state: "candidate", job: 9321, labels: "different", sha: "same_as_failed_run"}},
		},
		{
			name: "a listed run does not state that the repository is public",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 2, earlier(933), withFields(earlier(934), "repository", map[string]any{"id": 42, "full_name": tOwner + "/" + tRepo}))
			},
			outcome: "incomplete", stop: "candidates/repository_not_public", requests: 5,
		},
	}
}

// reviewPreviewCases were added after the correctness and evidence reviews
// of the first implementation, for what they found or found untested.
func reviewPreviewCases() []previewCase {
	repoNoID := map[string]any{"full_name": tOwner + "/" + tRepo, "private": false}
	upper := map[string]any{"id": 42, "full_name": "PROBE-TEST/Fixture", "private": false}
	return []previewCase{
		{
			name: "missing run fields are unknown, not differences",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 5,
					withFields(earlier(936), "head_repository", nil),
					withFields(earlier(937), "head_repository", gone, "workflow_id", gone),
					withFields(earlier(938), "event", ""),
					withFields(earlier(939), "status", nil, "conclusion", nil),
					withFields(earlier(940), "conclusion", nil, "repository", repoNoID))
			},
			outcome: "complete", requests: 5,
			cands: []wantCand{
				{run: 936, state: "unknown", checks: plus(runChecksFailed, map[string]string{"same_repository": "unknown/head_repository_missing"})},
				{run: 937, state: "unknown", checks: plus(runChecksFailed, map[string]string{
					"same_repository": "unknown/head_repository_missing", "same_workflow_id": "unknown/workflow_id_missing"})},
				{run: 938, state: "unknown", checks: plus(runChecksFailed, map[string]string{"push_event": "unknown/event_missing"})},
				{run: 939, state: "unknown", checks: plus(runChecksFailed, map[string]string{"completed_with_success": "unknown/status_missing"})},
				{run: 940, state: "unknown", checks: plus(runChecksFailed, map[string]string{
					"same_repository": "unknown/repository_missing", "completed_with_success": "unknown/conclusion_missing"})},
			},
		},
		{
			name: "failed job's name is not unique in its attempt",
			setup: func(m *mockGH) {
				failedSide(m, 1, failedJob(2001, 1, "test", "success"), failedJob(2002, 1, "test", "failure"))
				search(m, 55, 1, earlier(941))
			},
			outcome: "complete", requests: 5,
			cands: []wantCand{{run: 941, state: "unknown", checks: noSingleJob("unknown/failed_job_name_not_unique")}},
		},
		{
			name: "failed job list is partial",
			ref:  RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, JobID: 2002},
			lim:  func(l *Limits) { l.MaxJobPages = 1 },
			setup: func(m *mockGH) {
				failedSide(m, 1)
				var jobs []map[string]any
				for i := range 99 {
					jobs = append(jobs, failedJob(int64(3000+i), 1, fmt.Sprintf("shard %d", i), "success"))
				}
				m.handle(api+jobsURI(1, 1), jsonReply(56, 200, map[string]any{"total_count": 150,
					"jobs": append(jobs, failedJob(2002, 1, "test", "failure"))}))
				search(m, 55, 1, earlier(942))
			},
			outcome: "complete", requests: 5,
			cands: []wantCand{{run: 942, state: "unknown", checks: noSingleJob("unknown/failed_job_list_partial")}},
		},
		{
			name: "a candidate's job list holds a job of another attempt",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 2, candRun(943, 2, "2026-10-30T08:00:00Z", "2026-10-31T12:00:00Z"), earlier(944))
				candJobs(m, 943, 2, candJob(9431, 943, 1, "test", "success", "2026-10-30T08:10:00Z"))
				candJobs(m, 944, 1, okJob(9441, 944, 1, "test"))
			},
			outcome: "complete", requests: 7,
			cands: []wantCand{
				{run: 943, state: "unknown", checks: noSingleJob("unknown/job_list_other_run_or_attempt")},
				{run: 944, state: "candidate", job: 9441, labels: "same"},
			},
		},
		{
			name: "a candidate's job list has no total_count",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(945))
				m.handle(api+candJobsURI(945, 1, 1), jsonReply(50, 200, map[string]any{"jobs": []any{okJob(9451, 945, 1, "test")}}))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 945, state: "unknown", checks: noSingleJob("unknown/job_list_invalid")}},
		},
		{
			name: "repository name in another letter case",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, withFields(earlier(946), "repository", upper, "head_repository", upper))
				candJobs(m, 946, 1, okJob(9461, 946, 1, "test"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 946, state: "candidate", job: 9461, labels: "same"}},
		},
		{
			name: "a listed run has no valid id",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 2, earlier(947), withFields(earlier(948), "id", 0))
			},
			outcome: "incomplete", stop: "candidates/invalid_response", requests: 5,
		},
		{
			name: "the search response has no total_count",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				m.handle(api+tSearchURI, jsonReply(55, 200, map[string]any{"workflow_runs": []any{earlier(949)}}))
			},
			outcome: "incomplete", stop: "candidates/invalid_response", requests: 5,
		},
		{
			name: "failed attempt has no workflow_id",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				m.handle(api+attemptURI(1), jsonReply(57, 200, withFields(runBody(1, "push", "completed", "failure"), "workflow_id", gone)))
			},
			outcome: "incomplete", stop: "search/failed_run_incomplete", requests: 4,
		},
		{
			name: "failed attempt has no run_started_at",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				m.handle(api+attemptURI(1), jsonReply(57, 200, withFields(runBody(1, "push", "completed", "failure"), "run_started_at", gone)))
			},
			outcome: "incomplete", stop: "search/failed_run_incomplete", requests: 4,
		},
		{
			name: "allowance exactly enough",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				m.handle(api+"/rate_limit", jsonReply(21, 200, rateLimitBody(21)))
				search(m, 17, 0)
			},
			outcome: "complete", requests: 5,
		},
	}
}

// chronologyCases were added for the correction of the job checks, before
// it was implemented. A matching job must be completed and have a coherent
// timeline: the listed attempt's run_started_at <= its started_at <= its
// completed_at < the failed attempt's run_started_at. A run not shown to be
// created earlier must not show whether its commit is the failed run's.
func chronologyCases() []previewCase {
	return []previewCase{
		{
			name: "job started before its listed attempt",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 2,
					candRun(960, 2, "2026-10-30T08:00:00Z", "2026-10-31T12:00:00Z"), // a rerun attempt
					earlier(961)) // attempt 1, started 2026-10-31T09:00:05Z
				candJobs(m, 960, 2, timedJob(9601, 960, 2, "test", "success", "2026-10-30T08:05:00Z", "2026-10-30T08:15:00Z"))
				candJobs(m, 961, 1, timedJob(9611, 961, 1, "test", "success", "2026-10-31T08:59:00Z", "2026-10-31T09:10:00Z"))
			},
			outcome: "complete", requests: 7,
			cands: []wantCand{
				{run: 960, state: "unknown", job: 9601, labels: "same", checks: map[string]string{"job_timeline_coherent": "unknown/job_started_before_listed_attempt"}},
				{run: 961, state: "unknown", job: 9611, labels: "same", checks: map[string]string{"job_timeline_coherent": "unknown/job_started_before_listed_attempt"}},
			},
		},
		{
			name: "job completed before it started",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(962))
				candJobs(m, 962, 1, timedJob(9621, 962, 1, "test", "success", "2026-10-31T09:10:00Z", "2026-10-31T09:05:00Z"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 962, state: "unknown", job: 9621, labels: "same", checks: map[string]string{"job_timeline_coherent": "unknown/job_completed_before_started"}}},
		},
		{
			name: "job start or completion missing",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 2, earlier(963), earlier(964))
				candJobs(m, 963, 1, timedJob(9631, 963, 1, "test", "success", "", "2026-10-31T09:10:00Z"))
				candJobs(m, 964, 1, timedJob(9641, 964, 1, "test", "success", "2026-10-31T09:01:00Z", ""))
			},
			outcome: "complete", requests: 7,
			cands: []wantCand{
				{run: 963, state: "unknown", job: 9631, labels: "same", checks: map[string]string{"job_timeline_coherent": "unknown/started_at_missing"}},
				{run: 964, state: "unknown", job: 9641, labels: "same", checks: map[string]string{
					"job_timeline_coherent": "unknown/completed_at_missing", "job_completed_before_failed_attempt_started": "unknown/completed_at_missing"}},
			},
		},
		{
			name: "job status or conclusion missing or inconsistent",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 4, earlier(965), earlier(966), earlier(967), earlier(968))
				candJobs(m, 965, 1, withFields(okJob(9651, 965, 1, "test"), "status", gone))
				candJobs(m, 966, 1, withFields(okJob(9661, 966, 1, "test"), "status", "in_progress")) // with conclusion success
				candJobs(m, 967, 1, withFields(okJob(9671, 967, 1, "test"), "conclusion", nil))
				candJobs(m, 968, 1, withFields(okJob(9681, 968, 1, "test"), "status", "in_progress", "conclusion", nil, "completed_at", nil))
			},
			outcome: "complete", requests: 9,
			cands: []wantCand{
				{run: 965, state: "unknown", job: 9651, labels: "same", checks: map[string]string{"job_timeline_coherent": "unknown/job_status_missing"}},
				{run: 966, state: "unknown", job: 9661, labels: "same", checks: map[string]string{"job_timeline_coherent": "unknown/job_status_not_completed"}},
				{run: 967, state: "unknown", job: 9671, labels: "same", checks: map[string]string{"job_succeeded": "unknown/conclusion_missing"}},
				{run: 968, state: "unknown", job: 9681, labels: "same", checks: map[string]string{"job_succeeded": "unknown/conclusion_missing",
					"job_timeline_coherent": "unknown/job_status_not_completed", "job_completed_before_failed_attempt_started": "unknown/completed_at_missing"}},
			},
		},
		{
			name: "job completed at or after the failed attempt started",
			setup: func(m *mockGH) {
				failedSide(m, 1) // attempt 1 started 2026-11-01T11:00:00Z
				search(m, 55, 3,
					candRun(969, 1, "2026-11-01T09:55:00Z", "2026-11-01T10:50:00Z"),
					candRun(970, 1, "2026-11-01T09:56:00Z", "2026-11-01T10:51:00Z"),
					candRun(971, 1, "2026-11-01T09:57:00Z", "2026-11-01T10:52:00Z"))
				candJobs(m, 969, 1, timedJob(9691, 969, 1, "test", "success", "2026-11-01T10:51:00Z", "2026-11-01T11:00:00Z")) // at the failed start
				candJobs(m, 970, 1, timedJob(9701, 970, 1, "test", "success", "2026-11-01T10:52:00Z", "2026-11-01T11:00:01Z")) // after it
				// Started before its attempt and completed after the failed start: both are reported.
				candJobs(m, 971, 1, timedJob(9711, 971, 1, "test", "success", "2026-11-01T10:00:00Z", "2026-11-01T11:30:00Z"))
			},
			outcome: "complete", requests: 8,
			cands: []wantCand{
				{run: 969, state: "not_candidate", job: 9691, labels: "same", checks: map[string]string{"job_completed_before_failed_attempt_started": "fail/not_earlier"}},
				{run: 970, state: "not_candidate", job: 9701, labels: "same", checks: map[string]string{"job_completed_before_failed_attempt_started": "fail/not_earlier"}},
				{run: 971, state: "not_candidate", job: 9711, labels: "same", checks: map[string]string{
					"job_timeline_coherent": "unknown/job_started_before_listed_attempt", "job_completed_before_failed_attempt_started": "fail/not_earlier"}},
			},
		},
		{
			name: "head_sha fact of runs not shown to be earlier",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 3,
					withFields(candRun(972, 1, "2026-11-02T09:00:00Z", "2026-11-02T09:00:05Z"), "head_sha", tSHA), // later, with the failed run's commit
					withFields(earlier(973), "created_at", "not a time", "head_sha", tSHA),                        // creation not established
					withFields(earlier(974), "head_sha", tSHA))                                                    // earlier: behavior unchanged
				candJobs(m, 974, 1, okJob(9741, 974, 1, "test"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{
				{run: 972, state: "not_candidate", sha: "unknown", checks: plus(runChecksFailed, map[string]string{
					"created_before_failed_run": "fail/not_earlier", "attempt_started_before_failed_attempt": "fail/not_earlier"})},
				{run: 973, state: "unknown", sha: "unknown", checks: plus(runChecksFailed, map[string]string{"created_before_failed_run": "unknown/created_at_missing"})},
				{run: 974, state: "candidate", job: 9741, labels: "same", sha: "same_as_failed_run"},
			},
		},
	}
}

// correctionReviewCases were added after the two reviews of the correction,
// before the code they test was changed.
func correctionReviewCases() []previewCase {
	rerunFailed := func(m *mockGH, failedJobStart string) {
		// The failed job is listed under attempt 2, which started at 12:00.
		failedSide(m, 2, failedJob(2001, 2, "lint", "success"),
			withFields(failedJob(2002, 2, "test", "failure"), "started_at", nullable(failedJobStart), "completed_at", "2026-11-01T11:05:00Z"))
	}
	return []previewCase{
		{
			name: "same-second cutoff with fractional seconds",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				// The search still asks for runs created before 10:00:00Z.
				m.handle(api+attemptURI(1), jsonReply(57, 200, withFields(runBody(1, "push", "completed", "failure"), "created_at", "2026-11-01T10:00:00.7Z")))
				search(m, 55, 2,
					candRun(982, 1, "2026-11-01T10:00:00.3Z", "2026-11-01T10:00:05Z"), // the failed run's second, though earlier in it
					candRun(983, 1, "2026-11-01T09:59:59.9Z", "2026-11-01T10:00:00Z"))
				candJobs(m, 983, 1, timedJob(9831, 983, 1, "test", "success", "2026-11-01T10:01:00Z", "2026-11-01T10:10:00Z"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{
				{run: 982, state: "not_candidate", checks: plus(runChecksFailed, map[string]string{"created_before_failed_run": "fail/not_earlier"})},
				{run: 983, state: "candidate", job: 9831, labels: "same"},
			},
		},
		{
			name: "failed job started before its attempt",
			ref:  RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, Attempt: 2},
			setup: func(m *mockGH) {
				rerunFailed(m, "2026-11-01T11:01:00Z")
				search(m, 55, 2,
					candRun(975, 1, "2026-11-01T09:30:00Z", "2026-11-01T11:30:00Z"),
					candRun(976, 1, "2026-11-01T09:40:00Z", "2026-11-01T11:50:00Z"))
				candJobs(m, 975, 1, timedJob(9751, 975, 1, "test", "success", "2026-11-01T11:31:00Z", "2026-11-01T11:40:00Z")) // after the failed job, before attempt 2
				candJobs(m, 976, 1, timedJob(9761, 976, 1, "test", "success", "2026-11-01T11:51:00Z", "2026-11-01T12:10:00Z")) // after attempt 2 started
			},
			outcome: "complete", requests: 7,
			cands: []wantCand{
				{run: 975, state: "unknown", job: 9751, labels: "same", checks: map[string]string{
					"job_completed_before_failed_attempt_started": "unknown/failed_job_started_before_failed_attempt"}},
				{run: 976, state: "not_candidate", job: 9761, labels: "same", checks: map[string]string{
					"job_completed_before_failed_attempt_started": "fail/not_earlier"}},
			},
		},
		{
			name: "failed job has no start time",
			ref:  RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, Attempt: 2},
			setup: func(m *mockGH) {
				rerunFailed(m, "")
				search(m, 55, 1, earlier(977))
				candJobs(m, 977, 1, okJob(9771, 977, 1, "test"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 977, state: "unknown", job: 9771, labels: "same", checks: map[string]string{
				"job_completed_before_failed_attempt_started": "unknown/failed_job_started_at_missing"}}},
		},
		{
			name: "failed job starts with its attempt",
			setup: func(m *mockGH) {
				failedSide(m, 1, failedJob(2001, 1, "lint", "success"),
					withFields(failedJob(2002, 1, "test", "failure"), "started_at", "2026-11-01T11:00:00Z")) // attempt 1 started at 11:00:00Z
				search(m, 55, 1, earlier(984))
				candJobs(m, 984, 1, okJob(9841, 984, 1, "test"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 984, state: "candidate", job: 9841, labels: "same"}},
		},
		{
			name: "failed job completed before it started",
			setup: func(m *mockGH) {
				failedSide(m, 1, failedJob(2001, 1, "lint", "success"),
					withFields(failedJob(2002, 1, "test", "failure"), "started_at", "2026-11-01T11:01:00Z", "completed_at", "2026-11-01T10:30:00Z"))
				search(m, 55, 1, candRun(985, 1, "2026-11-01T09:00:00Z", "2026-11-01T10:20:00Z"))
				candJobs(m, 985, 1, timedJob(9851, 985, 1, "test", "success", "2026-11-01T10:21:00Z", "2026-11-01T10:45:00Z"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 985, state: "unknown", job: 9851, labels: "same", checks: map[string]string{
				"job_completed_before_failed_attempt_started": "unknown/failed_job_completed_before_started"}}},
		},
		{
			name: "job starts and completes in the same instant",
			setup: func(m *mockGH) {
				failedSide(m, 1)
				search(m, 55, 1, earlier(978))
				candJobs(m, 978, 1, timedJob(9781, 978, 1, "test", "success", "2026-10-31T09:05:00Z", "2026-10-31T09:05:00Z"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 978, state: "candidate", job: 9781, labels: "same"}},
		},
		{
			name: "fractions of a second before the failed attempt started",
			setup: func(m *mockGH) {
				failedSide(m, 1) // attempt 1 started 2026-11-01T11:00:00Z
				search(m, 55, 1, candRun(979, 1, "2026-11-01T09:59:59.5Z", "2026-11-01T10:59:59.998Z"))
				candJobs(m, 979, 1, timedJob(9791, 979, 1, "test", "success", "2026-11-01T10:59:59.998Z", "2026-11-01T10:59:59.999Z"))
			},
			outcome: "complete", requests: 6,
			cands: []wantCand{{run: 979, state: "candidate", job: 9791, labels: "same"}},
		},
	}
}

func TestPreviewCandidates(t *testing.T) {
	for _, tc := range slices.Concat(previewCases(), reviewPreviewCases(), chronologyCases(), correctionReviewCases()) {
		t.Run(tc.name, func(t *testing.T) {
			m := newMock(t)
			tc.setup(m)
			ref := tRef
			if tc.ref != (RunRef{}) {
				ref = tc.ref
			}
			lim := DefaultLimits()
			if tc.lim != nil {
				tc.lim(&lim)
			}
			rep := previewCandidates(context.Background(), ref, lim, m.transport())
			stop := ""
			if rep.Stop != nil {
				stop = rep.Stop.Stage + "/" + rep.Stop.Code
			}
			if rep.Outcome != tc.outcome || stop != tc.stop {
				t.Fatalf("outcome %q, stop %q (%+v); want %q, %q", rep.Outcome, stop, rep.Stop, tc.outcome, tc.stop)
			}
			if len(rep.Requests) != tc.requests || len(m.keys()) != tc.requests {
				t.Errorf("%d requests recorded and %d received; want %d: %v", len(rep.Requests), len(m.keys()), tc.requests, m.keys())
			}
			checkVocabulary(t, rep)
			if len(rep.Candidates) != len(tc.cands) {
				t.Fatalf("%d candidates; want %d", len(rep.Candidates), len(tc.cands))
			}
			var sum CandidateSummary
			for i, w := range tc.cands {
				got := rep.Candidates[i]
				checkCandidate(t, got, w)
				sum.Listed++
				switch w.state {
				case "candidate":
					sum.Candidate++
				case "not_candidate":
					sum.NotCandidate++
				case "unknown":
					sum.Unknown++
				}
			}
			if rep.Summary != sum {
				t.Errorf("summary %+v; want %+v", rep.Summary, sum)
			}
		})
	}
}

func checkCandidate(t *testing.T, got *Candidate, w wantCand) {
	t.Helper()
	if got.RunID != w.run || got.State != w.state {
		t.Errorf("candidate %d is %q; want run %d %q", got.RunID, got.State, w.run, w.state)
	}
	var names []string
	for _, c := range got.Checks {
		names = append(names, c.Check)
	}
	if !slices.Equal(names, checkOrder) {
		t.Errorf("run %d: checks %v; want %v", got.RunID, names, checkOrder)
	}
	for _, name := range checkOrder {
		i := slices.Index(names, name)
		if i < 0 {
			continue // reported above
		}
		c := got.Checks[i]
		want := "pass"
		if v, ok := w.checks[name]; ok {
			want = v
		}
		have := c.Result
		if c.Reason != "" {
			have += "/" + c.Reason
		}
		if have != want {
			t.Errorf("run %d check %s: %s; want %s", got.RunID, name, have, want)
		}
	}
	switch {
	case w.job == 0 && got.Job != nil:
		t.Errorf("run %d: job %d; want none", got.RunID, got.Job.ID)
	case w.job != 0 && (got.Job == nil || got.Job.ID != w.job):
		t.Errorf("run %d: job %+v; want %d", got.RunID, got.Job, w.job)
	}
	if !slices.Equal(got.SameNameJobs, w.same) {
		t.Errorf("run %d: same-name jobs %v; want %v", got.RunID, got.SameNameJobs, w.same)
	}
	labels, sha := w.labels, w.sha
	if labels == "" {
		labels = "not_checked"
	}
	// The commit, and whether it is the failed run's, are shown only for a
	// run whose creation is established as earlier.
	created := w.checks["created_before_failed_run"] == ""
	if sha == "" {
		sha = "different_from_failed_run"
		if !created {
			sha = "unknown"
		}
	}
	if shown := got.HeadSHA != ""; shown != (created && sha != "unknown") || (shown && !shaRE.MatchString(got.HeadSHA)) {
		t.Errorf("run %d: head_sha %q shown with created_before_failed_run %v and facts.head_sha %s", got.RunID, got.HeadSHA, created, sha)
	}
	f := got.Facts
	if f.RunnerLabels != labels || f.HeadSHA != sha || f.Matrix != "unresolved" || f.JobIdentity != "not_established" {
		t.Errorf("run %d: facts %+v; want labels %s, head_sha %s, matrix unresolved, job_identity not_established", got.RunID, f, labels, sha)
	}
}

// checkVocabulary checks the fixed values every report must keep to.
func checkVocabulary(t *testing.T, rep *CandidatesReport) {
	t.Helper()
	if rep.BaselineChosen || rep.Auth != "none" || rep.Report != CandidatesReportName {
		t.Errorf("baseline_chosen %v, auth %q, report %q", rep.BaselineChosen, rep.Auth, rep.Report)
	}
	for _, c := range rep.Candidates {
		if !slices.Contains([]string{"candidate", "not_candidate", "unknown"}, c.State) {
			t.Errorf("run %d: state %q", c.RunID, c.State)
		}
		for _, ch := range c.Checks {
			if !slices.Contains(checkOrder, ch.Check) || !slices.Contains([]string{"pass", "fail", "unknown", "not_checked"}, ch.Result) ||
				(ch.Result == "pass") != (ch.Reason == "") {
				t.Errorf("run %d: check %+v", c.RunID, ch)
			}
		}
	}
	for _, r := range rep.Requests {
		if r.Authenticated {
			t.Errorf("request %d carried a credential", r.N)
		}
	}
}

func TestPreviewCandidatesValidCase(t *testing.T) {
	m := newMock(t)
	failedSide(m, 1)
	search(m, 55, 37, earlier(900))
	candJobs(m, 900, 1, okJob(9001, 900, 1, "lint"), okJob(9002, 900, 1, "test"))
	rep := previewCandidates(context.Background(), tRef, DefaultLimits(), m.transport())
	if rep.Outcome != "complete" {
		t.Fatalf("outcome %s, stop %+v", rep.Outcome, rep.Stop)
	}
	f := rep.Failed
	if f == nil || f.RunID != tRun || f.Attempt != 1 || f.LatestAttempt != 1 || f.WorkflowID != 99 || f.RepositoryID != 42 ||
		f.JobID != 2002 || f.HeadSHA != tSHA || f.CreatedAt != "2026-11-01T10:00:00Z" || f.RunStartedAt != "2026-11-01T11:00:00Z" {
		t.Errorf("failed run %+v", f)
	}
	if f != nil && (f.Jobs == nil || f.Jobs.TotalCount != 2 || !f.Jobs.Complete || f.Jobs.FailedCount != 1 ||
		!slices.Equal(f.Jobs.FailedJobIDs, []int64{2002}) || f.SameNameJobs != 1) {
		t.Errorf("failed jobs %+v, same_name_jobs %d", f.Jobs, f.SameNameJobs)
	}
	s := rep.Search
	if s == nil || s.WorkflowID != 99 || s.Event != "push" || s.Status != "success" || s.CreatedBefore != "2026-11-01T10:00:00Z" ||
		s.PerPage != MaxCandidates || s.TotalCount == nil || *s.TotalCount != 37 || s.Listed != 1 || strings.Contains(s.Branch, "main") {
		t.Errorf("search %+v", s)
	}
	c := rep.Candidates[0]
	if c.Attempt != 1 || c.WorkflowID != 99 || c.CreatedAt != "2026-10-31T09:00:00Z" || c.RunStartedAt != "2026-10-31T09:00:05Z" || c.HeadSHA != tCandSHA {
		t.Errorf("candidate %+v", c)
	}
	if j := c.Job; j == nil || j.Conclusion != "success" || j.StartedAt != "2026-10-31T09:01:00Z" || j.CompletedAt != "2026-10-31T09:10:00Z" {
		t.Errorf("candidate job %+v", c.Job)
	}
	if a := rep.Allowance; a == nil || a.Needed != 21 || a.Remaining != 59 {
		t.Errorf("allowance %+v", rep.Allowance)
	}
	if b := rep.Budget; b.Requests != 6 || b.MaxRequests != 30 || b.MaxJSONBytes != 1<<20 {
		t.Errorf("budget %+v", rep.Budget)
	}
	text := strings.Join(rep.Notes, "\n")
	for _, want := range []string{"No baseline is chosen", "does not establish that the run is comparable", "head_sha is run metadata",
		"Labels do not describe the machines", "No log", "The API reported total_count 37 for the search"} {
		if !strings.Contains(text, want) {
			t.Errorf("notes lack %q:\n%s", want, text)
		}
	}
	for _, r := range rep.Requests {
		if r.Stage == "candidates" && (strings.Contains(r.Route, "main") || !strings.Contains(r.Route, "/actions/workflows/99/runs?branch=[") ||
			!strings.Contains(r.Route, "created=%3C2026-11-01T10%3A00%3A00Z")) {
			t.Errorf("search route %q", r.Route)
		}
	}
}

// The tests below were added after review.

func TestPreviewCandidatesListedRuns(t *testing.T) {
	m := newMock(t)
	failedSide(m, 1)
	// Seven runs on a page of five, one of them twice among the first five.
	search(m, 55, 9, earlier(950), earlier(950), earlier(951), earlier(952), earlier(953), earlier(954), earlier(955))
	for _, id := range []int64{950, 951, 952, 953} {
		candJobs(m, id, 1, okJob(id*10, id, 1, "test"))
	}
	rep := previewCandidates(context.Background(), tRef, DefaultLimits(), m.transport())
	if rep.Outcome != "complete" || len(rep.Requests) != 9 {
		t.Fatalf("outcome %s, stop %+v, %d requests", rep.Outcome, rep.Stop, len(rep.Requests))
	}
	var ids []int64
	for _, c := range rep.Candidates {
		ids = append(ids, c.RunID)
	}
	if !slices.Equal(ids, []int64{950, 951, 952, 953}) || rep.Search.Listed != 4 || *rep.Search.TotalCount != 9 || rep.Summary.Candidate != 4 {
		t.Errorf("shown %v, search %+v, summary %+v", ids, rep.Search, rep.Summary)
	}
	text := strings.Join(rep.Notes, "\n")
	for _, want := range []string{"listed 7 runs on a page of 5", "listed run 950 more than once"} {
		if !strings.Contains(text, want) {
			t.Errorf("notes lack %q:\n%s", want, text)
		}
	}
}

func TestPreviewCandidatesTimeZonesAndFractions(t *testing.T) {
	m := newMock(t)
	failedSide(m, 1) // created 2026-11-01T10:00:00Z, attempt 1 started 11:00:00Z
	search(m, 55, 3,
		candRun(956, 1, "2026-11-01T04:59:59-05:00", "2026-11-01T05:00:00-05:00"), // 09:59:59Z and 10:00:00Z
		candRun(957, 1, "2026-11-01T05:00:00-05:00", "2026-11-01T05:00:01-05:00"), // created at the same instant
		candRun(958, 1, "2026-11-01T09:59:59.5Z", "2026-11-01T10:30:00.25Z"))
	candJobs(m, 956, 1, timedJob(9561, 956, 1, "test", "success", "2026-11-01T05:01:00-05:00", "2026-11-01T10:10:00Z"))
	// The job starts at the instant its attempt started, which is allowed.
	candJobs(m, 958, 1, timedJob(9581, 958, 1, "test", "success", "2026-11-01T10:30:00.25Z", "2026-11-01T10:45:00.5Z"))
	rep := previewCandidates(context.Background(), tRef, DefaultLimits(), m.transport())
	if rep.Outcome != "complete" || len(rep.Candidates) != 3 {
		t.Fatalf("outcome %s, stop %+v, %d candidates", rep.Outcome, rep.Stop, len(rep.Candidates))
	}
	for i, w := range []struct {
		state, created, started, sha string
	}{
		{"candidate", "2026-11-01T09:59:59Z", "2026-11-01T10:00:00Z", tCandSHA},
		{"not_candidate", "2026-11-01T10:00:00Z", "2026-11-01T10:00:01Z", ""},
		{"candidate", "2026-11-01T09:59:59.5Z", "2026-11-01T10:30:00.25Z", tCandSHA},
	} {
		c := rep.Candidates[i]
		if c.State != w.state || c.CreatedAt != w.created || c.RunStartedAt != w.started || c.HeadSHA != w.sha {
			t.Errorf("run %d: %s, created %s, started %s, head_sha %q; want %+v", c.RunID, c.State, c.CreatedAt, c.RunStartedAt, c.HeadSHA, w)
		}
	}
}

// TestPreviewCandidatesStopsPrintNoGitHubValues gives the failed attempt an
// event, and a job a conclusion, that have an enumeration's shape, and
// checks that the stops name the condition and not the value.
func TestPreviewCandidatesStopsPrintNoGitHubValues(t *testing.T) {
	t.Run("event", func(t *testing.T) {
		m := newMock(t)
		failedSide(m, 1)
		m.handle(api+attemptURI(1), jsonReply(57, 200, runBody(1, "x_sentinel_event", "completed", "failure")))
		rep := previewCandidates(context.Background(), tRef, DefaultLimits(), m.transport())
		if rep.Stop == nil || rep.Stop.Code != "run_not_eligible" || !strings.Contains(rep.Stop.Detail, "the event is not push") {
			t.Fatalf("stop %+v", rep.Stop)
		}
		if b, _ := json.Marshal(rep); strings.Contains(string(b), "sentinel") {
			t.Errorf("report holds GitHub's value: %s", b)
		}
	})
	t.Run("conclusion", func(t *testing.T) {
		m := newMock(t)
		failedSide(m, 1, failedJob(2001, 1, "lint", "x_sentinel_conclusion"), failedJob(2002, 1, "test", "failure"))
		ref := tRef
		ref.JobID = 2001
		rep := previewCandidates(context.Background(), ref, DefaultLimits(), m.transport())
		if rep.Stop == nil || rep.Stop.Code != "job_not_failed" {
			t.Fatalf("stop %+v", rep.Stop)
		}
		if b, _ := json.Marshal(rep); strings.Contains(string(b), "sentinel") {
			t.Errorf("report holds GitHub's value: %s", b)
		}
	})
}

func TestPreviewCandidatesStoppedSearchReportsNoTotals(t *testing.T) {
	for _, tc := range append(previewCases(), reviewPreviewCases()...) {
		if !strings.HasPrefix(tc.stop, "candidates/") {
			continue
		}
		t.Run(tc.name, func(t *testing.T) {
			m := newMock(t)
			tc.setup(m)
			rep := previewCandidates(context.Background(), tRef, DefaultLimits(), m.transport())
			if s := rep.Search; s == nil || s.TotalCount != nil || s.Listed != 0 {
				t.Errorf("search %+v after stop %+v", s, rep.Stop)
			}
		})
	}
}

func TestPreviewCandidatesRerunNote(t *testing.T) {
	m := newMock(t)
	failedSide(m, 2)
	search(m, 55, 0)
	rep := previewCandidates(context.Background(), RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, Attempt: 2}, DefaultLimits(), m.transport())
	if rep.Outcome != "complete" || !strings.Contains(strings.Join(rep.Notes, "\n"), "The failed attempt is a rerun (attempt 2)") {
		t.Errorf("outcome %s, notes %q", rep.Outcome, rep.Notes)
	}
}

func TestPreviewCandidatesJobChoiceListsIDsOnly(t *testing.T) {
	m := newMock(t)
	failedSide(m, 1, failedJob(2002, 1, "JOB-NAME-SENTINEL-A", "failure"), failedJob(2003, 1, "JOB-NAME-SENTINEL-B", "failure"))
	rep := previewCandidates(context.Background(), tRef, DefaultLimits(), m.transport())
	if rep.Stop == nil || rep.Stop.Code != "job_choice_required" || rep.Failed == nil || rep.Failed.Jobs == nil ||
		!slices.Equal(rep.Failed.Jobs.FailedJobIDs, []int64{2002, 2003}) {
		t.Fatalf("stop %+v, failed %+v", rep.Stop, rep.Failed)
	}
	if b, _ := json.Marshal(rep); strings.Contains(string(b), "SENTINEL") {
		t.Errorf("report holds a job name: %s", b)
	}
}

// TestPreviewCandidatesPrintsNoUntrustedText puts sentinels in every
// free-text field the API returns for runs and jobs, and checks that none
// reaches the report, while the search still sends the branch name.
func TestPreviewCandidatesPrintsNoUntrustedText(t *testing.T) {
	const branch = "feature/BRANCH-SENTINEL"
	text := func(m map[string]any) map[string]any {
		return withFields(m, "name", "WORKFLOW-NAME-SENTINEL", "path", ".github/workflows/PATH-SENTINEL.yml", "head_branch", branch,
			"display_title", "COMMIT-TITLE-SENTINEL", "actor", map[string]any{"login": "ACTOR-SENTINEL"},
			"head_commit", map[string]any{"message": "COMMIT-MESSAGE-SENTINEL", "author": map[string]any{"name": "AUTHOR-SENTINEL", "email": "author@email-sentinel.example"}})
	}
	job := func(id, run, attempt int64, conclusion string) map[string]any {
		j := candJob(id, run, attempt, "JOB-NAME-SENTINEL", conclusion, "2026-10-31T09:10:00Z")
		return withFields(j, "labels", []string{"LABEL-SENTINEL"}, "runner_name", "RUNNER-SENTINEL", "workflow_name", "WORKFLOW-NAME-SENTINEL",
			"head_branch", branch, "steps", []any{map[string]any{"name": "STEP-SENTINEL", "number": 1, "status": "completed", "conclusion": conclusion}})
	}
	m := newMock(t)
	m.handle(api+"/rate_limit", jsonReply(59, 200, rateLimitBody(59)))
	m.handle(api+runURI(), jsonReply(58, 200, text(runBody(1, "push", "completed", "failure"))))
	m.handle(api+attemptURI(1), jsonReply(57, 200, text(runBody(1, "push", "completed", "failure"))))
	m.handle(api+jobsURI(1, 1), jsonReply(56, 200, jobsBody(withFields(job(2002, tRun, 1, "failure"),
		"started_at", "2026-11-01T11:01:00Z", "completed_at", "2026-11-01T11:05:00Z"))))
	uri := strings.Replace(tSearchURI, "branch=main", "branch=feature%2FBRANCH-SENTINEL", 1)
	m.handle(api+uri, jsonReply(55, 200, runsBody(2, text(earlier(900)), text(earlier(901)))))
	candJobs(m, 900, 1, job(9001, 900, 1, "success"))
	candJobs(m, 901, 1, withFields(job(9011, 901, 1, "success"), "status", "STATUS-SENTINEL")) // compared, never printed

	rep := previewCandidates(context.Background(), tRef, DefaultLimits(), m.transport())
	if rep.Outcome != "complete" || len(rep.Candidates) != 2 || rep.Candidates[0].State != "candidate" || rep.Candidates[1].State != "unknown" {
		t.Fatalf("outcome %s, stop %+v, candidates %d", rep.Outcome, rep.Stop, len(rep.Candidates))
	}
	b, err := json.Marshal(rep)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"SENTINEL", "sentinel", "ubuntu", "lint"} {
		if strings.Contains(string(b), s) {
			t.Errorf("report contains %q: %s", s, b)
		}
	}
	for _, h := range m.snapshot() {
		if h.header.Get("Authorization") != "" || h.header.Get("Cookie") != "" {
			t.Errorf("%s carried a credential or cookie", h.key)
		}
		if strings.Contains(h.key, "/logs") {
			t.Errorf("requested a log: %s", h.key)
		}
	}
}

// TestPreviewCandidatesOutputIsBounded makes the preview request and list
// the most it can, 22 requests:
//   - 3 job pages for the failed attempt, 250 jobs of which 60 failed;
//   - a search page of 7 runs, of which 5 are shown;
//   - 3 job pages for each of those 5 runs, each run with 12 jobs that have
//     the failed job's 4,000-byte name.
//
// The indented report, as the command prints it, stays under 64 KiB. It lists
// 50 failed-job IDs and 10 same-name IDs per run, and holds no name.
func TestPreviewCandidatesOutputIsBounded(t *testing.T) {
	name := "JOBNAME-" + strings.Repeat("x", 4000)
	m := newMock(t)
	failedSide(m, 1) // the allowance, run and attempt; the job pages are replaced below
	failed := []map[string]any{failedJob(2002, 1, name, "failure")}
	for i := range 59 {
		failed = append(failed, failedJob(int64(4000+i), 1, fmt.Sprintf("other %d", i), "failure"))
	}
	for i := range 190 {
		failed = append(failed, failedJob(int64(5000+i), 1, fmt.Sprintf("ok %d", i), "success"))
	}
	for p := 1; p <= 3; p++ {
		m.handle(api+jobsURI(1, p), jsonReply(56, 200, map[string]any{"total_count": len(failed), "jobs": failed[(p-1)*100 : min(p*100, len(failed))]}))
	}
	var runs []map[string]any
	for i := range 7 {
		runs = append(runs, earlier(int64(980+i)))
	}
	search(m, 55, 400, runs...)
	for i := range MaxCandidates {
		run := int64(980 + i)
		var jobs []map[string]any
		for k := range 250 {
			n := fmt.Sprintf("shard %d", k)
			if k%21 == 0 { // 12 of the 250
				n = name
			}
			jobs = append(jobs, okJob(run*1000+int64(k), run, 1, n))
		}
		for p := 1; p <= 3; p++ {
			jobsPage(m, run, 1, p, len(jobs), jobs[(p-1)*100:min(p*100, len(jobs))])
		}
	}
	ref := tRef
	ref.JobID = 2002
	rep := previewCandidates(context.Background(), ref, DefaultLimits(), m.transport())
	if rep.Outcome != "complete" || len(rep.Candidates) != MaxCandidates || len(rep.Requests) != 22 {
		t.Fatalf("outcome %s, stop %+v, %d candidates, %d requests", rep.Outcome, rep.Stop, len(rep.Candidates), len(rep.Requests))
	}
	if j := rep.Failed.Jobs; j.FailedCount != 60 || len(j.FailedJobIDs) != 50 || j.Pages != 3 || !j.Complete || rep.Failed.SameNameJobs != 1 {
		t.Errorf("failed jobs %+v, same_name_jobs %d", j, rep.Failed.SameNameJobs)
	}
	for _, c := range rep.Candidates {
		if c.State != "unknown" || len(c.SameNameJobs) != 10 || len(c.Checks) != len(checkOrder) {
			t.Errorf("run %d: %s, %d same-name IDs, %d checks", c.RunID, c.State, len(c.SameNameJobs), len(c.Checks))
		}
	}
	b, err := json.MarshalIndent(rep, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if len(b) > 64<<10 || strings.Contains(string(b), "JOBNAME") {
		t.Errorf("indented report of %d bytes, or holding a job name", len(b))
	}
	t.Logf("indented report at the maximum: %d bytes", len(b))
}

// TestPreviewCandidatesFailedJobTimesNote: when the failed job's times do
// not show that its attempt's start bounds the failure, a note says so.
func TestPreviewCandidatesFailedJobTimesNote(t *testing.T) {
	m := newMock(t)
	failedSide(m, 2, failedJob(2001, 2, "lint", "success"),
		withFields(failedJob(2002, 2, "test", "failure"), "started_at", "2026-11-01T11:01:00Z", "completed_at", "2026-11-01T11:05:00Z"))
	search(m, 55, 0)
	rep := previewCandidates(context.Background(), RunRef{Owner: tOwner, Repo: tRepo, RunID: tRun, Attempt: 2}, DefaultLimits(), m.transport())
	if rep.Outcome != "complete" || !strings.Contains(strings.Join(rep.Notes, "\n"), "so no listed run's job is shown to have completed before the failure") {
		t.Errorf("outcome %s, notes %q", rep.Outcome, rep.Notes)
	}
}

// TestPreviewCandidatesEmptyConclusion: an empty conclusion string is a
// missing conclusion, reported as null, not other.
func TestPreviewCandidatesEmptyConclusion(t *testing.T) {
	m := newMock(t)
	failedSide(m, 1)
	search(m, 55, 1, earlier(981))
	candJobs(m, 981, 1, withFields(okJob(9811, 981, 1, "test"), "conclusion", ""))
	rep := previewCandidates(context.Background(), tRef, DefaultLimits(), m.transport())
	if len(rep.Candidates) != 1 {
		t.Fatalf("outcome %s, stop %+v", rep.Outcome, rep.Stop)
	}
	c := rep.Candidates[0]
	i := slices.IndexFunc(c.Checks, func(k Check) bool { return k.Check == "job_succeeded" })
	if c.State != "unknown" || c.Job == nil || c.Job.Conclusion != "null" || i < 0 || c.Checks[i].Reason != "conclusion_missing" {
		t.Errorf("state %s, job %+v, checks %+v", c.State, c.Job, c.Checks)
	}
}
