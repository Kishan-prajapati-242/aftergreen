package github

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// CandidatesReportName identifies the output of PreviewCandidates. It is not
// an evidence bundle, a comparison result or a baseline choice.
const CandidatesReportName = "aftergreen.baseline-candidates (preview: metadata only, no baseline chosen)"

// MaxCandidates is how many earlier runs the preview lists: one page of the
// search. With MaxJobPages 3, the most requests a preview can make is 22, GET
// /rate_limit included, within the 30 of DefaultLimits.
const MaxCandidates = 5

// The states of a listed run.
const (
	StateCandidate    = "candidate"     // every check passed; still not a baseline choice
	StateNotCandidate = "not_candidate" // at least one check failed
	StateUnknown      = "unknown"       // no check failed, but at least one was not established
)

// CandidatesReport is the preview's output. It holds IDs, timestamps, counts,
// fixed field names and fixed results only: no name, branch, path, label,
// commit message, e-mail address, log text or raw response.
type CandidatesReport struct {
	Report         string           `json:"report"`
	BaselineChosen bool             `json:"baseline_chosen"` // always false
	StartedAt      string           `json:"started_at"`      // UTC, from this computer's clock
	Auth           string           `json:"auth"`            // always "none"
	APIVersion     string           `json:"api_version"`
	Outcome        string           `json:"outcome"` // complete, incomplete (the failed job was selected) or stopped
	Stop           *Stop            `json:"stop,omitempty"`
	Input          *RunRef          `json:"input,omitempty"`
	Allowance      *Allowance       `json:"allowance,omitempty"`
	Failed         *FailedRun       `json:"failed,omitempty"`
	Search         *CandidateSearch `json:"search,omitempty"`
	Candidates     []*Candidate     `json:"candidates"`
	Summary        CandidateSummary `json:"summary"`
	Requests       []*Request       `json:"requests"`
	Budget         CandidateBudget  `json:"budget"`
	Notes          []string         `json:"notes"`
}

// FailedRun is the failed attempt and job that the candidates are compared
// with. HeadSHA is run metadata: it does not establish what a job checked out.
type FailedRun struct {
	RepositoryID   int64      `json:"repository_id"`
	RunID          int64      `json:"run_id"`
	Attempt        int64      `json:"attempt"`
	LatestAttempt  int64      `json:"latest_attempt"`
	WorkflowID     int64      `json:"workflow_id"`
	CreatedAt      string     `json:"created_at"`
	RunStartedAt   string     `json:"run_started_at"`
	HeadSHA        string     `json:"head_sha"`
	Jobs           *JobCounts `json:"jobs,omitempty"`
	JobID          int64      `json:"job_id,omitempty"`
	JobStartedAt   string     `json:"job_started_at,omitempty"`
	JobCompletedAt string     `json:"job_completed_at,omitempty"`
	// SameNameJobs counts the listed jobs of the failed attempt, the failed
	// job included, that have its name. The job checks need it to be 1.
	SameNameJobs int `json:"same_name_jobs,omitempty"`
}

// JobCounts summarizes the failed attempt's job list without job names.
type JobCounts struct {
	TotalCount   int64   `json:"total_count"`
	Listed       int     `json:"listed"`
	Pages        int     `json:"pages"`
	Complete     bool    `json:"complete"`
	FailedCount  int     `json:"failed_count"`
	FailedJobIDs []int64 `json:"failed_job_ids"` // API order, at most 50
}

// CandidateSearch describes the one search for earlier runs.
type CandidateSearch struct {
	WorkflowID    int64  `json:"workflow_id"`
	Branch        string `json:"branch"` // fixed text: the branch name is not printed
	Event         string `json:"event"`
	Status        string `json:"status"`
	CreatedBefore string `json:"created_before"`
	PerPage       int    `json:"per_page"`
	TotalCount    *int64 `json:"total_count,omitempty"` // as the API reported it; absent when it did not
	Listed        int    `json:"listed"`                // the runs shown
}

// Candidate is one listed run and the checks made on it.
type Candidate struct {
	RunID        int64          `json:"run_id"`
	Attempt      int64          `json:"attempt"` // the attempt the search describes; 0 when the API gave none
	WorkflowID   int64          `json:"workflow_id"`
	CreatedAt    string         `json:"created_at,omitempty"`
	RunStartedAt string         `json:"run_started_at,omitempty"`
	HeadSHA      string         `json:"head_sha,omitempty"` // run metadata; shown only when created_before_failed_run passed
	State        string         `json:"state"`
	Checks       []Check        `json:"checks"`
	Job          *CandidateJob  `json:"job,omitempty"`               // the one job with the failed job's name
	SameNameJobs []int64        `json:"same_name_job_ids,omitempty"` // when several jobs have that name, at most 10
	Facts        CandidateFacts `json:"facts"`
}

// Check is one mechanical check: pass, fail, unknown or not_checked, with a
// fixed reason when it did not pass.
type Check struct {
	Check  string `json:"check"`
	Result string `json:"result"`
	Reason string `json:"reason,omitempty"`
}

// CandidateJob is the candidate attempt's one job with the failed job's name.
type CandidateJob struct {
	ID          int64  `json:"id"`
	Conclusion  string `json:"conclusion"`
	StartedAt   string `json:"started_at,omitempty"`
	CompletedAt string `json:"completed_at,omitempty"`
}

// CandidateFacts are shown, not checked.
type CandidateFacts struct {
	HeadSHA      string `json:"head_sha"`      // same_as_failed_run, different_from_failed_run or unknown
	RunnerLabels string `json:"runner_labels"` // same, different, unknown or not_checked
	Matrix       string `json:"matrix"`        // always unresolved
	JobIdentity  string `json:"job_identity"`  // always not_established
}

// CandidateSummary counts the listed runs by state.
type CandidateSummary struct {
	Listed       int `json:"listed"`
	Candidate    int `json:"candidate"`
	NotCandidate int `json:"not_candidate"`
	Unknown      int `json:"unknown"`
}

// CandidateBudget is what the preview used of its limits.
type CandidateBudget struct {
	Requests         int   `json:"requests"`
	MaxRequests      int   `json:"max_requests"`
	BodyBytes        int64 `json:"body_bytes"`
	MaxBodyBytes     int64 `json:"max_body_bytes"`
	MaxJSONBytes     int64 `json:"max_json_bytes"`
	RequestTimeoutMS int64 `json:"request_timeout_ms"`
	DeadlineMS       int64 `json:"deadline_ms"`
	ElapsedMS        int64 `json:"elapsed_ms"`
}

// The checks, in report order. The first seven read the search's
// description of a run; the last four read its attempt's job list.
const (
	checkRepository   = "same_repository"
	checkWorkflow     = "same_workflow_id"
	checkPush         = "push_event"
	checkSuccess      = "completed_with_success"
	checkBranch       = "same_branch_name"
	checkCreated      = "created_before_failed_run"
	checkStarted      = "attempt_started_before_failed_attempt"
	checkJobName      = "one_job_with_same_name"
	checkJobSucceeded = "job_succeeded"
	checkJobTimeline  = "job_timeline_coherent"
	checkJobCompleted = "job_completed_before_failed_attempt_started"
)

var runChecks = map[string]bool{checkRepository: true, checkWorkflow: true, checkPush: true, checkSuccess: true,
	checkBranch: true, checkCreated: true, checkStarted: true}

const (
	resultPass       = "pass"
	resultFail       = "fail"
	resultUnknown    = "unknown"
	resultNotChecked = "not_checked"
)

// candidateNotes are part of every preview.
var candidateNotes = []string{
	"No baseline is chosen: baseline_chosen is always false. The preview lists runs for a person to review.",
	"A candidate passed every check listed, and nothing more. That does not establish that the run is comparable: a job with the same name may be defined differently, the workflow file may differ, and matrix values are not in these API responses (facts.matrix is unresolved).",
	"head_sha is run metadata. The preview does not establish which commit any job checked out, or whether one commit is an ancestor of the other. It is not shown, and facts.head_sha is unknown, for a run whose created_before_failed_run did not pass.",
	"facts.runner_labels compares the runner labels the two jobs requested, as sets. Labels do not describe the machines: the same label can name different runner images at different times.",
	"No log, workflow file or commit is read, and no cause of the failure is inferred.",
}

// runsDoc is a page of the workflow-runs search.
type runsDoc struct {
	TotalCount *int64   `json:"total_count"`
	Runs       []runDoc `json:"workflow_runs"`
}

// PreviewCandidates makes one bounded, read-only, unauthenticated preview of
// earlier runs that a person could review as a baseline for ref's failed
// job. It reads the failed run, attempt and jobs as Probe does and selects
// one failed job. Then it makes one search for successful push runs of the
// same workflow and branch, created before the failed run, takes the first
// MaxCandidates the API lists, and checks each mechanically. Only for a run
// whose run checks all pass does it list that attempt's jobs. It never reads
// a log, never chooses a baseline and never sends a credential. It stops at
// the first rate limit, budget limit or error, and never retries.
func PreviewCandidates(ctx context.Context, ref RunRef, lim Limits) *CandidatesReport {
	return previewCandidates(ctx, ref, lim, newTransport())
}

func previewCandidates(parent context.Context, ref RunRef, lim Limits, rt http.RoundTripper) *CandidatesReport {
	start := time.Now()
	rep := &CandidatesReport{Report: CandidatesReportName, StartedAt: start.UTC().Format(time.RFC3339), Auth: "none",
		APIVersion: APIVersion, Candidates: []*Candidate{}, Requests: []*Request{}, Notes: slices.Clone(candidateNotes)}
	ctx, cancel := context.WithTimeoutCause(parent, lim.Deadline, errDeadline)
	defer cancel()
	c := newCollector(ctx, lim, rt)
	var stop *Stop
	if err := ref.Validate(); err != nil {
		stop = &Stop{Stage: "input", Code: "invalid_input", Detail: err.Error()}
	} else {
		rep.Input = &ref
		switch err := lim.check(); {
		case err != nil:
			stop = &Stop{Stage: "input", Code: "invalid_limits", Detail: err.Error()}
		case http2DebugLogging():
			stop = &Stop{Stage: "input", Code: "unsafe_environment",
				Detail: "GODEBUG turns on Go's HTTP/2 debug logging, which prints request headers and URLs; unset http2debug to run the preview"}
		default:
			stop = c.preview(ref, rep)
		}
	}
	rep.Stop = stop
	switch {
	case stop == nil:
		rep.Outcome = "complete"
	case rep.Failed != nil && rep.Failed.JobID != 0:
		rep.Outcome = "incomplete"
	default:
		rep.Outcome = "stopped"
	}
	for _, cand := range rep.Candidates {
		cand.State = stateOf(cand.Checks)
		rep.Summary.Listed++
		switch cand.State {
		case StateCandidate:
			rep.Summary.Candidate++
		case StateNotCandidate:
			rep.Summary.NotCandidate++
		default:
			rep.Summary.Unknown++
		}
	}
	rep.Requests = append(rep.Requests, c.reqs...)
	rep.Budget = CandidateBudget{
		Requests: len(c.reqs), MaxRequests: lim.MaxRequests, BodyBytes: c.bytes, MaxBodyBytes: lim.MaxTotalBytes,
		MaxJSONBytes: lim.MaxJSONBytes, RequestTimeoutMS: lim.RequestTimeout.Milliseconds(), DeadlineMS: lim.Deadline.Milliseconds(),
		ElapsedMS: time.Since(start).Milliseconds(),
	}
	return rep
}

// preview makes the requests. Steps 1 to 3 are Probe's, without the log.
func (c *collector) preview(ref RunRef, rep *CandidatesReport) *Stop {
	note := func(format string, a ...any) {
		if s := fmt.Sprintf(format, a...); !slices.Contains(rep.Notes, s) {
			rep.Notes = append(rep.Notes, s)
		}
	}

	// 1. The core allowance, for the most requests this preview can make: the
	// run, the attempt, its job pages, the search, and the job pages of every
	// listed run. GET /rate_limit does not count against it.
	var rl rateLimitDoc
	if s := c.getJSON("allowance", "/rate_limit", nil, &rl); s != nil {
		return s
	}
	core := rl.Resources.Core
	if core == nil {
		return &Stop{Stage: "allowance", Code: "invalid_response", Detail: "resources.core is missing"}
	}
	need := int64(2 + c.lim.MaxJobPages + 1 + MaxCandidates*c.lim.MaxJobPages)
	rep.Allowance = &Allowance{Limit: core.Limit, Remaining: core.Remaining, Used: core.Used, ResetAt: epochText(core.Reset), Needed: need}
	if core.Remaining < need {
		return &Stop{Stage: "allowance", Code: "rate_limit_low", RateLimitResetAt: epochText(core.Reset),
			Detail: fmt.Sprintf("%d core requests remain and this preview may need %d; nothing else was requested", core.Remaining, need)}
	}

	// 2. The failed run and the selected attempt.
	base := fmt.Sprintf("/repos/%s/%s/actions/runs/%d", ref.Owner, ref.Repo, ref.RunID)
	noPRs := url.Values{"exclude_pull_requests": {"true"}}
	var latest runDoc
	if s := c.getJSON("run", base, noPRs, &latest); s != nil {
		return s
	}
	if s := checkRun("run", ref, &latest); s != nil {
		return s
	}
	attempt := ref.Attempt
	switch {
	case attempt == 0:
		attempt = latest.RunAttempt
		note("The URL named no attempt, so the latest attempt at preview time (%d) was used.", attempt)
	case attempt > latest.RunAttempt:
		return &Stop{Stage: "run", Code: "attempt_not_found",
			Detail: fmt.Sprintf("attempt %d was requested but the run's latest attempt is %d", attempt, latest.RunAttempt)}
	case attempt < latest.RunAttempt:
		note("Attempt %d is not the run's latest attempt (%d).", attempt, latest.RunAttempt)
	}
	var at runDoc
	if s := c.getJSON("attempt", fmt.Sprintf("%s/attempts/%d", base, attempt), noPRs, &at); s != nil {
		return s
	}
	if s := checkRun("attempt", ref, &at); s != nil {
		return s
	}
	if at.RunAttempt != attempt {
		return &Stop{Stage: "attempt", Code: "attempt_mismatch",
			Detail: fmt.Sprintf("attempt %d was requested but the response describes attempt %d", attempt, at.RunAttempt)}
	}
	// The stop names the condition that failed, not GitHub's value.
	var why []string
	for _, w := range []struct {
		ok   bool
		what string
	}{
		{at.Event == "push", "the event is not push"}, {str(at.Status) == "completed", "the status is not completed"},
		{str(at.Conclusion) == "failure", "the conclusion is not failure"},
	} {
		if !w.ok {
			why = append(why, w.what)
		}
	}
	if len(why) > 0 {
		return &Stop{Stage: "attempt", Code: "run_not_eligible",
			Detail: strings.Join(why, "; ") + "; a completed push run with conclusion failure is required"}
	}
	if at.RunAttempt > 1 {
		note("The failed attempt is a rerun (attempt %d). Every time check compares with this attempt's run_started_at, which is later than the start of the run's first attempt.", at.RunAttempt)
	}
	f := &FailedRun{RepositoryID: at.Repository.ID, RunID: at.ID, Attempt: at.RunAttempt, LatestAttempt: latest.RunAttempt,
		WorkflowID: idOrZero(at.WorkflowID), CreatedAt: timeText(at.CreatedAt), RunStartedAt: timeText(at.RunStartedAt), HeadSHA: at.HeadSHA}
	rep.Failed = f

	// 3. The attempt's jobs, from the attempt-specific route, and one failed job.
	jobs, info, s := c.listJobs("jobs", base, ref.RunID, attempt, note)
	if s != nil {
		return s
	}
	f.Jobs = jobCounts(info, jobs)
	job, s := selectJob(jobs, info, ref.JobID)
	if s != nil {
		// Probe's details name its jobs.failed list and a job's conclusion;
		// this report has neither.
		switch s.Code {
		case "job_not_failed":
			s.Detail = fmt.Sprintf("job %d did not fail; a failed job is required", ref.JobID)
		case "job_choice_required":
			s.Detail = fmt.Sprintf("%d jobs failed; choose one from failed.jobs.failed_job_ids and pass its id with -job", info.FailedCount)
		}
		return s
	}
	f.JobID, f.JobStartedAt, f.JobCompletedAt = job.ID, timeText(str(job.StartedAt)), timeText(str(job.CompletedAt))
	for _, j := range jobs {
		if j.Name == job.Name {
			f.SameNameJobs++
		}
	}

	// 4. What the search and the checks need from the failed attempt.
	branch := str(at.HeadBranch)
	created, createdOK := parseTime(at.CreatedAt)
	started, startedOK := parseTime(at.RunStartedAt)
	var missing []string
	for _, m := range []struct {
		ok   bool
		name string
	}{
		{f.WorkflowID != 0, "workflow_id"}, {usableBranch(branch), "head_branch"}, {createdOK, "created_at"},
		{startedOK, "run_started_at"}, {job.Name != "", "job name"},
	} {
		if !m.ok {
			missing = append(missing, m.name)
		}
	}
	if len(missing) > 0 {
		return &Stop{Stage: "search", Code: "failed_run_incomplete",
			Detail: "the failed attempt has no usable " + strings.Join(missing, ", ") + ", so earlier runs were not searched"}
	}

	// 5. One search: successful push runs of the same workflow and branch,
	// created before the failed run. The branch name is sent, not recorded.
	before := created.UTC().Format("2006-01-02T15:04:05Z")
	path := fmt.Sprintf("/repos/%s/%s/actions/workflows/%d/runs", ref.Owner, ref.Repo, f.WorkflowID)
	q := url.Values{"branch": {branch}, "created": {"<" + before}, "event": {"push"}, "exclude_pull_requests": {"true"},
		"per_page": {strconv.Itoa(MaxCandidates)}, "status": {"success"}}
	route := fmt.Sprintf("GET %s?branch=[the failed attempt's head_branch]&created=%s&event=push&exclude_pull_requests=true&per_page=%d&status=success",
		path, url.QueryEscape("<"+before), MaxCandidates)
	rep.Search = &CandidateSearch{WorkflowID: f.WorkflowID, Branch: "the failed attempt's head_branch (not printed)",
		Event: "push", Status: "success", CreatedBefore: before, PerPage: MaxCandidates}
	var list runsDoc
	u := &url.URL{Scheme: "https", Host: apiHost, Path: path, RawQuery: q.Encode()}
	if s := c.getJSONRoute("candidates", u, route, &list); s != nil {
		return s
	}
	if list.TotalCount == nil || *list.TotalCount < 0 || list.Runs == nil {
		return &Stop{Stage: "candidates", Code: "invalid_response", Detail: "total_count or workflow_runs is missing"}
	}
	for i := range list.Runs {
		r := &list.Runs[i]
		if r.Repository.Private == nil || *r.Repository.Private {
			return &Stop{Stage: "candidates", Code: "repository_not_public",
				Detail: "a listed run does not state that its repository is public, so none of the listed runs is reported"}
		}
		if idOrZero(r.ID) == 0 {
			return &Stop{Stage: "candidates", Code: "invalid_response", Detail: "a listed run has no valid id"}
		}
	}
	runs := list.Runs
	if len(runs) > MaxCandidates {
		note("The API listed %d runs on a page of %d; only the first %d are shown.", len(runs), MaxCandidates, MaxCandidates)
		runs = runs[:MaxCandidates]
	}
	// created is compared at the search's cutoff, in whole seconds: a run
	// created in the failed run's second is never shown to be earlier.
	ff := &failedFacts{repoID: at.Repository.ID, repoName: at.Repository.FullName, workflowID: f.WorkflowID, branch: branch,
		created: created.Truncate(time.Second), started: started, headSHA: at.HeadSHA, jobName: job.Name, labels: job.Labels}
	// A name that does not single out the failed job in its own attempt
	// cannot single out a job of another run.
	switch {
	case !info.Complete:
		ff.nameReason = "failed_job_list_partial"
	case f.SameNameJobs > 1:
		ff.nameReason = "failed_job_name_not_unique"
	}
	// The failed attempt's start is shown to bound the failure only if the
	// failed job's times place it within that attempt. A job listed with an
	// earlier start, or with times out of order, may have failed before the
	// attempt began, so a job completion before the attempt's start no longer
	// shows that it came before the failure.
	jobStart, jobStartOK := parseTime(str(job.StartedAt))
	jobEnd, jobEndOK := parseTime(str(job.CompletedAt))
	switch {
	case !jobStartOK:
		ff.startReason = "failed_job_started_at_missing"
	case jobStart.Before(started):
		ff.startReason = "failed_job_started_before_failed_attempt"
	case jobEndOK && jobEnd.Before(jobStart):
		ff.startReason = "failed_job_completed_before_started"
	}
	if ff.startReason != "" {
		note("The failed job's started_at is missing, earlier than the failed attempt's run_started_at, or later than its completed_at, so no listed run's job is shown to have completed before the failure.")
	}
	var shown []*runDoc
	seen := map[int64]bool{}
	for i := range runs {
		r := &runs[i]
		if seen[r.ID] {
			note("The API listed run %d more than once; it is shown once.", r.ID)
			continue
		}
		seen[r.ID] = true
		shown = append(shown, r)
		rep.Candidates = append(rep.Candidates, ff.runChecks(r))
	}
	total := *list.TotalCount
	rep.Search.TotalCount, rep.Search.Listed = &total, len(shown)
	if total > int64(len(shown)) {
		note("The API reported total_count %d for the search. The preview shows the first %d runs it listed; the API does not document their order.",
			total, len(shown))
	}

	// 6. The attempt-specific jobs of each run whose run checks all passed.
	// A job list with a job of another run or attempt, or a malformed one,
	// makes that run unknown. Any other stop ends the preview and leaves the
	// job checks of the runs not yet read as not_checked (preview_stopped).
	for i, cand := range rep.Candidates {
		if !cand.runChecksPassed() {
			continue
		}
		r := shown[i]
		switch {
		case ff.nameReason != "":
			cand.setJobChecks(resultUnknown, ff.nameReason)
			continue
		case idOrZero(r.RunAttempt) == 0:
			cand.setJobChecks(resultUnknown, "attempt_missing")
			continue
		}
		cbase := fmt.Sprintf("/repos/%s/%s/actions/runs/%d", ref.Owner, ref.Repo, r.ID)
		cjobs, cinfo, s := c.listJobs("candidate_jobs", cbase, r.ID, r.RunAttempt, note)
		switch {
		case s != nil && s.Code == "attempt_mismatch":
			cand.setJobChecks(resultUnknown, "job_list_other_run_or_attempt")
		case s != nil && s.Code == "invalid_response":
			cand.setJobChecks(resultUnknown, "job_list_invalid")
		case s != nil:
			return s
		default:
			ff.jobChecks(cand, cjobs, cinfo, r)
		}
	}
	return nil
}

// failedFacts are what each listed run is compared with. The branch and the
// job name are compared in memory and never reported.
type failedFacts struct {
	repoID           int64
	repoName         string
	workflowID       int64
	branch           string
	created, started time.Time
	headSHA          string
	jobName          string
	labels           []string
	nameReason       string // why the job name cannot be matched; empty when it can
	startReason      string // why the failed attempt's start may not bound the failure; empty when it does
}

// runChecks makes the seven checks that need only the search's description
// of r. A value the search does not give makes its check unknown, not
// failed. The job checks start as not_checked: preview_stopped for a run
// whose job list is still to be read, run_checks_not_all_passed for the
// others.
func (ff *failedFacts) runChecks(r *runDoc) *Candidate {
	cand := &Candidate{RunID: r.ID, Attempt: idOrZero(r.RunAttempt), WorkflowID: idOrZero(r.WorkflowID),
		CreatedAt: timeText(r.CreatedAt), RunStartedAt: timeText(r.RunStartedAt),
		Checks: []Check{},
		Facts:  CandidateFacts{HeadSHA: "unknown", RunnerLabels: resultNotChecked, Matrix: "unresolved", JobIdentity: "not_established"}}
	add := func(name, result, reason string) {
		cand.Checks = append(cand.Checks, Check{Check: name, Result: result, Reason: reason})
	}
	passIf := func(name string, ok bool, reason string) {
		if ok {
			add(name, resultPass, "")
		} else {
			add(name, resultFail, reason)
		}
	}
	earlier := func(name, value string, than time.Time, missing string) bool {
		t, ok := parseTime(value)
		if !ok {
			add(name, resultUnknown, missing)
			return false
		}
		passIf(name, t.Before(than), "not_earlier")
		return t.Before(than)
	}
	switch {
	case r.Repository.ID < 1 || r.Repository.FullName == "":
		add(checkRepository, resultUnknown, "repository_missing")
	case r.Repository.ID != ff.repoID || !strings.EqualFold(r.Repository.FullName, ff.repoName):
		add(checkRepository, resultFail, "different_repository")
	case r.HeadRepository == nil || r.HeadRepository.ID < 1:
		add(checkRepository, resultUnknown, "head_repository_missing")
	case r.HeadRepository.ID != ff.repoID:
		add(checkRepository, resultFail, "head_repository_differs")
	default:
		add(checkRepository, resultPass, "")
	}
	if idOrZero(r.WorkflowID) == 0 {
		add(checkWorkflow, resultUnknown, "workflow_id_missing")
	} else {
		passIf(checkWorkflow, r.WorkflowID == ff.workflowID, "different_workflow_id")
	}
	if r.Event == "" {
		add(checkPush, resultUnknown, "event_missing")
	} else {
		passIf(checkPush, r.Event == "push", "not_push")
	}
	switch status, conclusion := str(r.Status), str(r.Conclusion); {
	case status == "":
		add(checkSuccess, resultUnknown, "status_missing")
	case status != "completed":
		add(checkSuccess, resultFail, "not_completed_with_success")
	case conclusion == "":
		add(checkSuccess, resultUnknown, "conclusion_missing")
	default:
		passIf(checkSuccess, conclusion == "success", "not_completed_with_success")
	}
	if b := str(r.HeadBranch); b == "" {
		add(checkBranch, resultUnknown, "head_branch_missing")
	} else {
		passIf(checkBranch, b == ff.branch, "different_branch_name")
	}
	createdEarlier := earlier(checkCreated, r.CreatedAt, ff.created, "created_at_missing")
	earlier(checkStarted, r.RunStartedAt, ff.started, "run_started_at_missing")
	reason := "preview_stopped"
	if !cand.runChecksPassed() {
		reason = "run_checks_not_all_passed"
	}
	for _, name := range []string{checkJobName, checkJobSucceeded, checkJobTimeline, checkJobCompleted} {
		add(name, resultNotChecked, reason)
	}
	// Neither the commit of a run not shown to be earlier, which may be the
	// repair of the failure, nor whether it is the failed run's is reported.
	if sha := matching(shaRE, r.HeadSHA); sha != "" && createdEarlier {
		cand.HeadSHA = sha
		cand.Facts.HeadSHA = "different_from_failed_run"
		if sha == ff.headSHA {
			cand.Facts.HeadSHA = "same_as_failed_run"
		}
	}
	return cand
}

// jobChecks makes the four job checks from the job list of r's listed
// attempt. Names are compared exactly, in memory.
func (ff *failedFacts) jobChecks(cand *Candidate, jobs []jobDoc, info *JobsInfo, r *runDoc) {
	attempt := r.RunAttempt
	var same []*jobDoc
	for i := range jobs {
		if jobs[i].Name == ff.jobName {
			same = append(same, &jobs[i])
		}
	}
	switch {
	case len(same) > 1:
		cand.setJobChecks(resultUnknown, "several_jobs_with_same_name")
		for _, j := range same[:min(len(same), 10)] {
			cand.SameNameJobs = append(cand.SameNameJobs, j.ID)
		}
		return
	case !info.Complete:
		cand.setJobChecks(resultUnknown, "job_list_partial")
		return
	case len(same) == 0 && attempt > 1:
		// A rerun attempt's list is not known to include jobs that were not rerun.
		cand.setJobChecks(resultUnknown, "rerun_attempt_lists_no_such_job")
		return
	case len(same) == 0:
		cand.setJobChecks(resultFail, "no_job_with_same_name")
		return
	}
	j := same[0]
	cand.Job = &CandidateJob{ID: j.ID, Conclusion: conclusionText(j.Conclusion),
		StartedAt: timeText(str(j.StartedAt)), CompletedAt: timeText(str(j.CompletedAt))}
	cand.set(checkJobName, resultPass, "")

	// The conclusion, read literally.
	switch c := str(j.Conclusion); {
	case c == "":
		cand.set(checkJobSucceeded, resultUnknown, "conclusion_missing")
	case c == "success":
		cand.set(checkJobSucceeded, resultPass, "")
	default:
		cand.set(checkJobSucceeded, resultFail, "not_success")
	}

	// A completed job, run within its listed attempt: the attempt's
	// run_started_at <= the job's started_at <= its completed_at. Anything
	// else is unknown, with the relation the data shows as the reason; the
	// preview does not guess why GitHub reported it.
	runStart, runStartOK := parseTime(r.RunStartedAt)
	jobStart, jobStartOK := parseTime(str(j.StartedAt))
	jobEnd, jobEndOK := parseTime(str(j.CompletedAt))
	switch {
	case j.Status == "":
		cand.set(checkJobTimeline, resultUnknown, "job_status_missing")
	case j.Status != "completed":
		cand.set(checkJobTimeline, resultUnknown, "job_status_not_completed")
	case !runStartOK: // not expected: the job checks run only after attempt_started_before_failed_attempt passed
		cand.set(checkJobTimeline, resultUnknown, "run_started_at_missing")
	case !jobStartOK:
		cand.set(checkJobTimeline, resultUnknown, "started_at_missing")
	case !jobEndOK:
		cand.set(checkJobTimeline, resultUnknown, "completed_at_missing")
	case jobStart.Before(runStart):
		cand.set(checkJobTimeline, resultUnknown, "job_started_before_listed_attempt")
	case jobEnd.Before(jobStart):
		cand.set(checkJobTimeline, resultUnknown, "job_completed_before_started")
	default:
		cand.set(checkJobTimeline, resultPass, "")
	}

	// Any completion time at or after the failed attempt's start fails. One
	// before it passes only when that start bounds the failure.
	switch {
	case !jobEndOK:
		cand.set(checkJobCompleted, resultUnknown, "completed_at_missing")
	case !jobEnd.Before(ff.started):
		cand.set(checkJobCompleted, resultFail, "not_earlier")
	case ff.startReason != "":
		cand.set(checkJobCompleted, resultUnknown, ff.startReason)
	default:
		cand.set(checkJobCompleted, resultPass, "")
	}
	cand.Facts.RunnerLabels = compareLabels(ff.labels, j.Labels)
}

func (cand *Candidate) set(name, result, reason string) {
	for i := range cand.Checks {
		if cand.Checks[i].Check == name {
			cand.Checks[i].Result, cand.Checks[i].Reason = result, reason
		}
	}
}

// setJobChecks records that no single job was found: the name check gets
// result and reason, and the three checks of that job are not_checked.
func (cand *Candidate) setJobChecks(result, reason string) {
	cand.set(checkJobName, result, reason)
	for _, name := range []string{checkJobSucceeded, checkJobTimeline, checkJobCompleted} {
		cand.set(name, resultNotChecked, "no_single_job")
	}
}

func (cand *Candidate) runChecksPassed() bool {
	for _, c := range cand.Checks {
		if runChecks[c.Check] && c.Result != resultPass {
			return false
		}
	}
	return true
}

// stateOf is not_candidate when a check failed, unknown when none failed but
// one is unknown or not checked, and candidate when every check passed.
func stateOf(checks []Check) string {
	state := StateCandidate
	for _, c := range checks {
		switch c.Result {
		case resultFail:
			return StateNotCandidate
		case resultPass:
		default:
			state = StateUnknown
		}
	}
	return state
}

func jobCounts(info *JobsInfo, jobs []jobDoc) *JobCounts {
	jc := &JobCounts{TotalCount: info.TotalCount, Listed: info.Listed, Pages: info.Pages, Complete: info.Complete,
		FailedCount: info.FailedCount, FailedJobIDs: []int64{}}
	for _, j := range jobs {
		if str(j.Conclusion) == "failure" && len(jc.FailedJobIDs) < 50 {
			jc.FailedJobIDs = append(jc.FailedJobIDs, j.ID)
		}
	}
	return jc
}

// compareLabels compares two jobs' requested runner labels as sets. They are
// what the jobs asked for, not a description of the machines.
func compareLabels(a, b []string) string {
	if len(a) == 0 || len(b) == 0 {
		return "unknown"
	}
	sa, sb := slices.Clone(a), slices.Clone(b)
	slices.Sort(sa)
	slices.Sort(sb)
	if slices.Equal(slices.Compact(sa), slices.Compact(sb)) {
		return "same"
	}
	return "different"
}

var knownConclusions = map[string]bool{"success": true, "failure": true, "neutral": true, "cancelled": true, "skipped": true,
	"timed_out": true, "action_required": true, "stale": true, "startup_failure": true}

// conclusionText reports a job conclusion from a fixed list: null, a known
// value, or other.
func conclusionText(p *string) string {
	switch {
	case p == nil || *p == "":
		return "null"
	case knownConclusions[*p]:
		return *p
	}
	return "other"
}

func parseTime(s string) (time.Time, bool) {
	t, err := time.Parse(time.RFC3339, s)
	return t, err == nil
}

// timeText re-formats an RFC 3339 timestamp in UTC, and is empty for
// anything else. The API's own text is never reported.
func timeText(s string) string {
	if t, ok := parseTime(s); ok {
		return t.UTC().Format(time.RFC3339Nano)
	}
	return ""
}

// idOrZero is n when it is a valid ID, from 1 to 2^53 - 1, and 0 otherwise.
func idOrZero(n int64) int64 {
	if n < 1 || n > maxID {
		return 0
	}
	return n
}

// usableBranch reports whether a head_branch can be sent back as the
// search's branch filter: non-empty, at most 255 bytes of valid UTF-8, with
// no control or format character.
func usableBranch(b string) bool {
	return b != "" && len(b) <= 255 && utf8.ValidString(b) &&
		!strings.ContainsFunc(b, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) })
}
