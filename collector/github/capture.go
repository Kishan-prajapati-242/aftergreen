package github

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"aftergreen/collector/logbundle"
)

// CaptureReportName identifies the capture's report. The report is not an
// artifact; the artifact is the success artifact
// (contracts/go/bundle/validate_success.go).
const CaptureReportName = "aftergreen.baseline-capture (one pinned successful job; provisional; not a comparison)"

// CaptureReport is the capture's output. It holds IDs, timestamps, counts,
// hashes and fixed text: no log text, job, step, workflow or branch name,
// path, label or raw response.
type CaptureReport struct {
	Report     string           `json:"report"`
	StartedAt  string           `json:"started_at"` // UTC, from this computer's clock
	Auth       string           `json:"auth"`       // "none", or the credential source ("gh")
	APIVersion string           `json:"api_version"`
	Outcome    string           `json:"outcome"` // captured or stopped
	Stop       *Stop            `json:"stop,omitempty"`
	Failed     *RunRef          `json:"failed,omitempty"`   // the validated pins
	Baseline   *RunRef          `json:"baseline,omitempty"` // the validated pins
	Allowance  *Allowance       `json:"allowance,omitempty"`
	Checks     []Check          `json:"checks"` // the pairing checks, once both job lists were read
	Facts      *CaptureFacts    `json:"facts,omitempty"`
	Log        *CaptureLog      `json:"log,omitempty"`
	Artifact   *CaptureArtifact `json:"artifact,omitempty"`
	Unresolved []string         `json:"unresolved"`
	Requests   []*Request       `json:"requests"`
	Budget     CandidateBudget  `json:"budget"`
	Notes      []string         `json:"notes"`
}

// CaptureFacts are the IDs and timestamps the checks read. Timestamps are
// re-formatted from the parsed time, and empty when the API's value is not an
// RFC 3339 timestamp. head_sha is run metadata, not a checkout.
type CaptureFacts struct {
	RepositoryID int64             `json:"repository_id"`
	WorkflowID   int64             `json:"workflow_id"`
	Failed       CaptureRunFacts   `json:"failed"`
	Baseline     CaptureRunFacts   `json:"baseline"`
	Completion   CaptureCompletion `json:"baseline_run_completion"`
}

// CaptureRunFacts describes one pinned run, attempt and job.
type CaptureRunFacts struct {
	RunID            int64  `json:"run_id"`
	Attempt          int64  `json:"attempt"`
	LatestAttempt    int64  `json:"latest_attempt"`
	JobID            int64  `json:"job_id"`
	CreatedAt        string `json:"created_at"`
	AttemptStartedAt string `json:"attempt_started_at"`
	JobStartedAt     string `json:"job_started_at"`
	JobCompletedAt   string `json:"job_completed_at"`
	HeadSHA          string `json:"head_sha"` // the baseline's: empty unless its run was shown to be created before the failed run
	JobsListed       int64  `json:"jobs_listed"`
}

// CaptureCompletion is what is known about when the whole baseline run, not
// only its job, completed. Status is always unresolved: the API reports no
// completion time for a run, and neither timestamp here is one.
type CaptureCompletion struct {
	Status               string `json:"status"`
	JobsListed           int64  `json:"jobs_listed"`
	JobsCompleted        int64  `json:"jobs_completed"`
	LatestJobCompletedAt string `json:"latest_job_completed_at"`
	RunUpdatedAt         string `json:"run_updated_at"`
}

// CaptureLog describes the job-log download, never its text.
type CaptureLog struct {
	State          string `json:"state"`
	Authentication string `json:"authentication"`
	BytesRead      int64  `json:"bytes_read"`
	Lines          int64  `json:"lines"`
	SHA256         string `json:"sha256,omitempty"`
}

// CaptureArtifact describes the success artifact built, never its text.
type CaptureArtifact struct {
	Status         string           `json:"status"` // always provisional
	EvidenceSHA256 string           `json:"evidence_sha256"`
	Bytes          int              `json:"bytes"`
	IncludedLines  int              `json:"included_lines"`
	OmittedLines   map[string]int64 `json:"omitted_lines"`
	OmittedRanges  int              `json:"omitted_ranges"`
	Redactions     map[string]int   `json:"redactions"`
}

var captureNotes = []string{
	"The artifact is provisional. The pairing checks passed; that does not establish that the two runs are comparable.",
	"Whether the whole baseline run finished before the failed run started is unresolved: the API reports no completion time for a run. baseline_run_completion records the latest job completion and updated_at, and neither is one.",
	"head_sha is run metadata. The baseline's is printed only when its run was shown to be created before the failed run. Checkout and matrix are unresolved, and the workflow file, manifest and lockfile were not collected.",
	"No log text, and no job, step, workflow or branch name, is printed.",
}

var captureUnresolved = []string{
	"whole_run_completed_before_failed_attempt_started", "checkout", "matrix", "commit_ancestry",
	"workflow_file", "manifest", "lockfile",
}

// CaptureBaseline makes one bounded, read-only capture of a pinned successful
// job as a provisional baseline for a pinned failed job, both in the same
// public repository. Both run URLs must name their attempt and both jobs must
// be given. It re-reads both runs, attempts and complete attempt-specific job
// lists without a credential and makes the pairing checks, then checks the
// artifact's metadata as its validator does. Only when all of that passes
// does it obtain the credential (auth "gh") and request the baseline job's
// log; the credential is sent on the job-log request only. It
// returns the report and, when every step succeeded, a validated success
// artifact. It writes nothing. It stops at the first error or limit, and
// never retries.
func CaptureBaseline(ctx context.Context, failed, baseline RunRef, lim Limits, auth string, created time.Time) (*CaptureReport, []byte, error) {
	var src credentialSource
	switch auth {
	case "none":
	case "gh":
		src = newGHSource()
	default:
		return nil, nil, errors.New(`auth must be "none" or "gh"`)
	}
	rep, raw := captureBaseline(ctx, failed, baseline, lim, newTransport(), src, logbundle.Options{
		EvidenceClass: "collected_public", Tool: "aftergreen-baseline", APIVersion: APIVersion, CreatedAt: created})
	return rep, raw, nil
}

func captureBaseline(parent context.Context, failed, baseline RunRef, lim Limits, rt http.RoundTripper, src credentialSource, opt logbundle.Options) (*CaptureReport, []byte) {
	start := time.Now()
	rep := &CaptureReport{Report: CaptureReportName, StartedAt: start.UTC().Format(time.RFC3339), Auth: "none", APIVersion: APIVersion,
		Checks: []Check{}, Unresolved: append([]string(nil), captureUnresolved...), Requests: []*Request{},
		Notes: append([]string(nil), captureNotes...)}
	if src != nil {
		rep.Auth = src.name()
	}
	ctx, cancel := context.WithTimeoutCause(parent, lim.Deadline, errDeadline)
	defer cancel()
	c := newCollector(ctx, lim, rt)
	c.keepLog = true
	var raw []byte
	stop := checkPins(failed, baseline)
	if stop == nil {
		rep.Failed, rep.Baseline = &failed, &baseline
		switch err := lim.check(); {
		case err != nil:
			stop = &Stop{Stage: "input", Code: "invalid_limits", Detail: err.Error()}
		case http2DebugLogging():
			stop = &Stop{Stage: "input", Code: "unsafe_environment",
				Detail: "GODEBUG turns on Go's HTTP/2 debug logging, which prints request headers and URLs; unset http2debug to run the capture"}
		default:
			c.src = src
			raw, stop = c.capture(failed, baseline, rep, opt)
		}
	}
	c.logBuf = nil // the raw log is not needed past this point
	rep.Stop = stop
	rep.Outcome = "stopped"
	if stop == nil && raw != nil {
		rep.Outcome = "captured"
	}
	rep.Requests = append(rep.Requests, c.reqs...)
	rep.Budget = CandidateBudget{
		Requests: len(c.reqs), MaxRequests: lim.MaxRequests, BodyBytes: c.bytes, MaxBodyBytes: lim.MaxTotalBytes,
		MaxJSONBytes: lim.MaxJSONBytes, RequestTimeoutMS: lim.RequestTimeout.Milliseconds(), DeadlineMS: lim.Deadline.Milliseconds(),
		ElapsedMS: time.Since(start).Milliseconds(),
	}
	if c.cred.usable() {
		if b, err := json.Marshal(rep); err != nil || containsPiece(b, c.cred.token()) {
			return withheldCapture(rep), nil
		}
	}
	return rep, raw
}

// checkPins validates the two pinned references before anything is
// requested. Errors name the side and the field, never a value.
func checkPins(failed, baseline RunRef) *Stop {
	invalid := func(detail string) *Stop { return &Stop{Stage: "input", Code: "invalid_input", Detail: detail} }
	if err := failed.Validate(); err != nil {
		return invalid("failed run: " + err.Error())
	}
	if err := baseline.Validate(); err != nil {
		return invalid("baseline run: " + err.Error())
	}
	switch {
	case failed.Attempt == 0 || failed.JobID == 0:
		return invalid("the failed run must be pinned: its URL must name the attempt, and its job must be given")
	case baseline.Attempt == 0 || baseline.JobID == 0:
		return invalid("the baseline run must be pinned: its URL must name the attempt, and its job must be given")
	case !strings.EqualFold(failed.Owner+"/"+failed.Repo, baseline.Owner+"/"+baseline.Repo):
		return invalid("the two runs must be in the same repository")
	case failed.RunID == baseline.RunID:
		return invalid("the baseline must be another run than the failed one")
	}
	return nil
}

// withheldCapture replaces a report that would reveal the credential with
// one that keeps only fixed text and counts.
func withheldCapture(rep *CaptureReport) *CaptureReport {
	return &CaptureReport{Report: rep.Report, StartedAt: rep.StartedAt, Auth: rep.Auth, APIVersion: rep.APIVersion, Outcome: "stopped",
		Stop: &Stop{Stage: "report", Code: "credential_in_output",
			Detail: "a response would have put part of the credential into this report, so the report and any artifact were withheld"},
		Checks: []Check{}, Unresolved: []string{}, Requests: []*Request{}, Budget: rep.Budget,
		Notes: []string{"Everything the capture learned was withheld with the report."}}
}

// pinned is one pinned run as read afresh.
type pinned struct {
	latest, at runDoc
	jobs       []jobDoc
	job        *jobDoc
}

func (c *collector) capture(failed, base RunRef, rep *CaptureReport, opt logbundle.Options) ([]byte, *Stop) {
	note := func(format string, a ...any) {
		if s := fmt.Sprintf(format, a...); !containsString(rep.Notes, s) {
			rep.Notes = append(rep.Notes, s)
		}
	}

	// 1. The core allowance, for both runs, attempts and job lists, and the
	// job-log link when it is not authenticated.
	var rl rateLimitDoc
	if s := c.getJSON("allowance", "/rate_limit", nil, &rl); s != nil {
		return nil, s
	}
	core := rl.Resources.Core
	if core == nil {
		return nil, &Stop{Stage: "allowance", Code: "invalid_response", Detail: "resources.core is missing"}
	}
	need := int64(2 * (2 + c.lim.MaxJobPages))
	if c.src == nil {
		need++
	}
	rep.Allowance = &Allowance{Limit: core.Limit, Remaining: core.Remaining, Used: core.Used, ResetAt: epochText(core.Reset), Needed: need}
	if core.Remaining < need {
		return nil, &Stop{Stage: "allowance", Code: "rate_limit_low", RateLimitResetAt: epochText(core.Reset),
			Detail: fmt.Sprintf("%d core requests remain and this capture may need %d; nothing else was requested", core.Remaining, need)}
	}

	// 2. Both pinned runs, read afresh: run, attempt, complete job list, job.
	f, s := c.readPinned("", "select", failed, note)
	if s != nil {
		return nil, s
	}
	b, s := c.readPinned("baseline_", "baseline_select", base, note)
	if s != nil {
		return nil, s
	}

	// 3. The pairing. Every check must pass; otherwise no credential is
	// obtained and no log is requested.
	checks, completion := pairingChecks(f, b)
	rep.Checks = checks
	baseFacts := runFacts(b)
	if !checkPassed(checks, "baseline_created_before_failed_run") {
		baseFacts.HeadSHA = "" // the commit of a run not shown to be earlier may be the repair of the failure
	}
	rep.Facts = &CaptureFacts{
		RepositoryID: b.at.Repository.ID, WorkflowID: idOrZero(b.at.WorkflowID),
		Failed: runFacts(f), Baseline: baseFacts,
		Completion: CaptureCompletion{Status: "unresolved", JobsListed: completion.JobsListed, JobsCompleted: completion.JobsCompleted,
			LatestJobCompletedAt: timeText(completion.LatestJobCompletedAt), RunUpdatedAt: timeText(completion.RunUpdatedAt)},
	}
	notPassed := 0
	for _, ch := range checks {
		if ch.Result != resultPass {
			notPassed++
		}
	}
	if notPassed > 0 {
		return nil, &Stop{Stage: "pair", Code: "pairing_not_established",
			Detail: fmt.Sprintf("%d of %d pairing checks did not pass; no credential was obtained and no log was requested", notPassed, len(checks))}
	}

	// 4. The artifact's metadata, checked as its validator checks it, with a
	// log that holds no line. Metadata a success artifact cannot hold stops
	// the capture here, before the credential and the log.
	auth := "none"
	if c.src != nil {
		auth = "gh_cli"
	}
	in := artifactInput(f, b, completion, auth)
	if err := logbundle.CheckSuccess(in, opt); err != nil {
		return nil, &Stop{Stage: "metadata", Code: "metadata_not_representable",
			Detail: err.Error() + "; no credential was obtained and no log was requested"}
	}

	// 5. Only now is the credential obtained (auth gh), for the job-log
	// request only.
	if c.src != nil {
		if s := c.authenticate(c.src); s != nil {
			return nil, s
		}
	}

	// 6. The baseline job's log, held in memory.
	lg, s := c.fetchLog(base, b.job.ID)
	auth = "none"
	if c.cred.usable() {
		auth = "gh_cli"
	}
	rep.Log = &CaptureLog{State: lg.State, Authentication: auth, BytesRead: lg.BytesRead, Lines: lg.Lines, SHA256: lg.SHA256}
	if s != nil {
		return nil, s
	}
	if lg.State != "complete" {
		return nil, &Stop{Stage: "log_download", Code: "log_incomplete", Detail: "the log was not received completely; a partial log is never captured"}
	}

	// 7. The artifact: built, validated, and checked for the credential.
	in.Log = logbundle.Log{Obtained: true, Extent: "complete", Authentication: auth, Bytes: c.logBuf,
		ReceivedBytes: lg.BytesRead, SHA256: lg.SHA256}
	raw, sum, err := logbundle.BuildSuccess(in, opt)
	if err != nil {
		return nil, &Stop{Stage: "artifact", Code: "artifact_not_built", Detail: err.Error()}
	}
	if c.cred.usable() && containsPiece(raw, c.cred.token()) {
		return nil, &Stop{Stage: "artifact", Code: "credential_in_output",
			Detail: "the artifact would hold part of the credential, so it was discarded"}
	}
	rep.Artifact = &CaptureArtifact{Status: "provisional", EvidenceSHA256: sum.EvidenceSHA256, Bytes: sum.Bytes,
		IncludedLines: sum.JobLog.IncludedLines, OmittedLines: sum.JobLog.OmittedLines, OmittedRanges: sum.JobLog.OmittedRanges,
		Redactions: sum.JobLog.Redactions}
	return raw, nil
}

// artifactInput is the success artifact's input from the two pinned runs, as
// the API reported them, with a log that is not yet obtained. Both
// repositories were stated public (checkRun).
func artifactInput(f, b *pinned, completion logbundle.RunCompletion, auth string) logbundle.SuccessInput {
	return logbundle.SuccessInput{
		Input: logbundle.Input{
			RepoID: b.at.Repository.ID, FullName: b.at.Repository.FullName, Public: true,
			WorkflowID: b.at.WorkflowID, WorkflowPath: b.at.Path,
			RunID: b.at.ID, RunAttempt: b.at.RunAttempt, AttemptStartedAt: b.at.RunStartedAt,
			Event: b.at.Event, Branch: str(b.at.HeadBranch), HeadSHA: b.at.HeadSHA,
			JobID: b.job.ID, JobName: b.job.Name, JobConclusion: str(b.job.Conclusion),
			JobStartedAt: str(b.job.StartedAt), JobCompletedAt: str(b.job.CompletedAt),
			JobLabels: append([]string(nil), b.job.Labels...),
			Log:       logbundle.Log{Authentication: auth},
		},
		RunCreatedAt: b.at.CreatedAt,
		Failed: logbundle.FailedRef{RepoID: f.at.Repository.ID, RunID: f.at.ID, RunAttempt: f.at.RunAttempt, JobID: f.job.ID,
			CreatedAt: f.at.CreatedAt, AttemptStartedAt: f.at.RunStartedAt},
		Completion: completion,
	}
}

// readPinned reads one pinned run: the run (latest attempt), the pinned
// attempt and its complete job list, and finds the pinned job in it. The
// stages are prefix + "run", "attempt" and "jobs", and selectStage.
func (c *collector) readPinned(prefix, selectStage string, ref RunRef, note func(string, ...any)) (*pinned, *Stop) {
	p := &pinned{}
	base := fmt.Sprintf("/repos/%s/%s/actions/runs/%d", ref.Owner, ref.Repo, ref.RunID)
	noPRs := url.Values{"exclude_pull_requests": {"true"}}
	if s := c.getJSON(prefix+"run", base, noPRs, &p.latest); s != nil {
		return nil, s
	}
	if s := checkRun(prefix+"run", ref, &p.latest); s != nil {
		return nil, s
	}
	switch {
	case ref.Attempt > p.latest.RunAttempt:
		return nil, &Stop{Stage: prefix + "run", Code: "attempt_not_found",
			Detail: fmt.Sprintf("attempt %d was pinned but the run's latest attempt is %d", ref.Attempt, p.latest.RunAttempt)}
	case ref.Attempt < p.latest.RunAttempt:
		note("Run %d: the pinned attempt %d is not the latest attempt (%d).", ref.RunID, ref.Attempt, p.latest.RunAttempt)
	}
	if s := c.getJSON(prefix+"attempt", fmt.Sprintf("%s/attempts/%d", base, ref.Attempt), noPRs, &p.at); s != nil {
		return nil, s
	}
	if s := checkRun(prefix+"attempt", ref, &p.at); s != nil {
		return nil, s
	}
	if p.at.RunAttempt != ref.Attempt {
		return nil, &Stop{Stage: prefix + "attempt", Code: "attempt_mismatch",
			Detail: fmt.Sprintf("attempt %d was pinned but the response describes attempt %d", ref.Attempt, p.at.RunAttempt)}
	}
	jobs, info, s := c.listJobs(prefix+"jobs", base, ref.RunID, ref.Attempt, note)
	if s != nil {
		return nil, s
	}
	if !info.Complete {
		return nil, &Stop{Stage: prefix + "jobs", Code: "job_list_incomplete",
			Detail: fmt.Sprintf("%d of %d jobs were listed; a capture needs the complete job list", info.Listed, info.TotalCount)}
	}
	p.jobs = jobs
	for i := range jobs {
		if jobs[i].ID == ref.JobID {
			p.job = &jobs[i]
		}
	}
	if p.job == nil {
		return nil, &Stop{Stage: selectStage, Code: "job_not_in_attempt", Detail: fmt.Sprintf("job %d is not a job of attempt %d", ref.JobID, ref.Attempt)}
	}
	return p, nil
}

func runFacts(p *pinned) CaptureRunFacts {
	return CaptureRunFacts{RunID: p.at.ID, Attempt: p.at.RunAttempt, LatestAttempt: p.latest.RunAttempt, JobID: p.job.ID,
		CreatedAt: timeText(p.at.CreatedAt), AttemptStartedAt: timeText(p.at.RunStartedAt),
		JobStartedAt: timeText(str(p.job.StartedAt)), JobCompletedAt: timeText(str(p.job.CompletedAt)),
		HeadSHA: matching(shaRE, p.at.HeadSHA), JobsListed: int64(len(p.jobs))}
}

// pairingChecks makes the success artifact's pairing checks, in report
// order. Names and branches are compared in memory, exactly,
// and never reported. A missing value makes its check unknown. It also
// returns what is known about the whole baseline run's completion, with the
// timestamps as the API gave them.
func pairingChecks(f, b *pinned) ([]Check, logbundle.RunCompletion) {
	var checks []Check
	add := func(name, result, reason string) {
		checks = append(checks, Check{Check: name, Result: result, Reason: reason})
	}
	passIf := func(name string, ok bool, reason string) {
		if ok {
			add(name, resultPass, "")
		} else {
			add(name, resultFail, reason)
		}
	}
	fa, ba := &f.at, &b.at

	passIf("same_repository", fa.Repository.ID == ba.Repository.ID && strings.EqualFold(fa.Repository.FullName, ba.Repository.FullName), "different_repository")
	if idOrZero(fa.WorkflowID) == 0 || idOrZero(ba.WorkflowID) == 0 {
		add("same_workflow_id", resultUnknown, "workflow_id_missing")
	} else {
		passIf("same_workflow_id", fa.WorkflowID == ba.WorkflowID, "different_workflow_id")
	}
	if fa.Event == "" || ba.Event == "" {
		add("push_events", resultUnknown, "event_missing")
	} else {
		passIf("push_events", fa.Event == "push" && ba.Event == "push", "not_push")
	}
	if str(fa.HeadBranch) == "" || str(ba.HeadBranch) == "" {
		add("same_branch_name", resultUnknown, "head_branch_missing")
	} else {
		passIf("same_branch_name", str(fa.HeadBranch) == str(ba.HeadBranch), "different_branch_name")
	}
	outcome := func(name string, d *runDoc, conclusion, reason string) {
		if str(d.Status) == "" || str(d.Conclusion) == "" {
			add(name, resultUnknown, "status_or_conclusion_missing")
			return
		}
		passIf(name, str(d.Status) == "completed" && str(d.Conclusion) == conclusion, reason)
	}
	outcome("failed_attempt_failed", fa, "failure", "not_completed_with_failure")
	outcome("baseline_attempt_succeeded", ba, "success", "not_completed_with_success")
	if f.job.Conclusion == nil || *f.job.Conclusion == "" {
		add("failed_job_failed", resultUnknown, "conclusion_missing")
	} else {
		passIf("failed_job_failed", *f.job.Conclusion == "failure", "not_failure")
	}
	if b.job.Status == "" || b.job.Conclusion == nil || *b.job.Conclusion == "" {
		add("baseline_job_succeeded", resultUnknown, "status_or_conclusion_missing")
	} else {
		passIf("baseline_job_succeeded", b.job.Status == "completed" && *b.job.Conclusion == "success", "not_completed_with_success")
	}
	if f.job.RunAttempt == nil || b.job.RunAttempt == nil {
		add("jobs_state_pinned_attempts", resultUnknown, "run_attempt_missing")
	} else {
		add("jobs_state_pinned_attempts", resultPass, "") // listJobs refused any other attempt
	}
	if f.job.Name == "" || b.job.Name == "" {
		add("same_job_name", resultUnknown, "job_name_missing")
	} else {
		passIf("same_job_name", f.job.Name == b.job.Name, "different_job_name")
	}
	unique := func(name string, p *pinned) {
		if p.job.Name == "" {
			add(name, resultUnknown, "job_name_missing")
			return
		}
		passIf(name, countName(p.jobs, p.job.Name) == 1, "several_jobs_with_the_name")
	}
	unique("job_name_unique_in_failed_attempt", f)
	unique("job_name_unique_in_baseline_attempt", b)
	timeline := func(name string, p *pinned) {
		attempt, okA := parseTime(p.at.RunStartedAt)
		started, okS := parseTime(str(p.job.StartedAt))
		completed, okC := parseTime(str(p.job.CompletedAt))
		switch {
		case !okA:
			add(name, resultUnknown, "run_started_at_missing")
		case !okS:
			add(name, resultUnknown, "started_at_missing")
		case !okC:
			add(name, resultUnknown, "completed_at_missing")
		case started.Before(attempt):
			add(name, resultFail, "job_started_before_its_attempt")
		case completed.Before(started):
			add(name, resultFail, "job_completed_before_it_started")
		default:
			add(name, resultPass, "")
		}
	}
	timeline("failed_job_timeline_coherent", f)
	timeline("baseline_job_timeline_coherent", b)
	// before checks that a is strictly before than; each missing value has
	// its own reason.
	before := func(name, a, than string, whole bool, missingA, missingThan string) {
		ta, okA := parseTime(a)
		tb, okB := parseTime(than)
		switch {
		case !okA:
			add(name, resultUnknown, missingA)
			return
		case !okB:
			add(name, resultUnknown, missingThan)
			return
		}
		if whole {
			tb = tb.Truncate(time.Second)
		}
		passIf(name, ta.Before(tb), "not_earlier")
	}
	before("baseline_created_before_failed_run", ba.CreatedAt, fa.CreatedAt, true, "created_at_missing", "created_at_missing")
	before("baseline_attempt_started_before_failed_attempt", ba.RunStartedAt, fa.RunStartedAt, false, "run_started_at_missing", "failed_run_started_at_missing")
	before("baseline_job_completed_before_failed_attempt_started", str(b.job.CompletedAt), fa.RunStartedAt, false, "completed_at_missing", "failed_run_started_at_missing")

	// Every listed job, the pinned one included, must be shown to have
	// completed within its attempt before the failed attempt started. The
	// result is the first fail in list order, else the first unknown. This
	// is not the whole run completing, which stays unresolved.
	result, reason := resultPass, ""
	for i := range b.jobs {
		r, why := jobCompletedBefore(&b.jobs[i], ba, fa.RunStartedAt)
		if (r == resultFail && result != resultFail) || (r == resultUnknown && result == resultPass) {
			result, reason = r, why
		}
	}
	add("baseline_jobs_completed_before_failed_attempt_started", result, reason)

	// What is known about the whole baseline run's completion: the listed
	// jobs that completed (status completed and a completion time), the
	// latest of their completions, and the attempt's updated_at. Neither
	// timestamp is a run completion time.
	comp := logbundle.RunCompletion{JobsListed: int64(len(b.jobs)), RunUpdatedAt: ba.UpdatedAt}
	var latest time.Time
	for i := range b.jobs {
		t, ok := parseTime(str(b.jobs[i].CompletedAt))
		if !ok || b.jobs[i].Status != "completed" {
			continue
		}
		comp.JobsCompleted++
		if comp.LatestJobCompletedAt == "" || t.After(latest) {
			latest, comp.LatestJobCompletedAt = t, str(b.jobs[i].CompletedAt)
		}
	}
	return checks, comp
}

// jobCompletedBefore checks one listed job of the baseline attempt: it states
// the pinned run and attempt, its status is completed, and the attempt's
// start <= its start <= its completion < the failed attempt's start. It
// returns pass; fail for another run or attempt, a status other than
// completed, or a violated comparison between two present times (the
// attempt's start and the job's start, the job's start and its completion,
// its completion and the failed attempt's start); or unknown for a missing
// value. Each has a fixed reason. A fail wins over a missing value; otherwise
// the first reason in this order is given.
func jobCompletedBefore(j *jobDoc, attempt *runDoc, failedStart string) (string, string) {
	unknown := ""
	missing := func(reason string) {
		if unknown == "" {
			unknown = reason
		}
	}
	if j.RunID != attempt.ID {
		return resultFail, "job_of_another_run"
	}
	switch {
	case j.RunAttempt == nil:
		missing("run_attempt_missing")
	case *j.RunAttempt != attempt.RunAttempt:
		return resultFail, "job_of_another_attempt"
	}
	switch j.Status {
	case "completed":
	case "":
		missing("status_missing")
	default:
		return resultFail, "job_not_completed"
	}
	as, okA := parseTime(attempt.RunStartedAt)
	st, okS := parseTime(str(j.StartedAt))
	ct, okC := parseTime(str(j.CompletedAt))
	fs, okF := parseTime(failedStart)
	switch {
	case okA && okS && st.Before(as):
		return resultFail, "job_started_before_its_attempt"
	case okS && okC && ct.Before(st):
		return resultFail, "job_completed_before_it_started"
	case okC && okF && !ct.Before(fs):
		return resultFail, "not_earlier"
	}
	for _, m := range []struct {
		ok     bool
		reason string
	}{{okA, "run_started_at_missing"}, {okS, "started_at_missing"}, {okC, "completed_at_missing"}, {okF, "failed_run_started_at_missing"}} {
		if !m.ok {
			missing(m.reason)
		}
	}
	if unknown != "" {
		return resultUnknown, unknown
	}
	return resultPass, ""
}

func checkPassed(checks []Check, name string) bool {
	for _, c := range checks {
		if c.Check == name {
			return c.Result == resultPass
		}
	}
	return false
}

func countName(jobs []jobDoc, name string) int {
	n := 0
	for i := range jobs {
		if jobs[i].Name == name {
			n++
		}
	}
	return n
}

func containsString(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
