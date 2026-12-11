package logbundle

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"aftergreen/collector/markers"
	"aftergreen/contracts/bundle"
)

// SuccessInput is what a capture established for one successful job that was
// checked against one failed job (contracts/go/bundle/validate_success.go). Input holds the
// successful run and job and its log; JobConclusion must be "success".
type SuccessInput struct {
	Input
	RunCreatedAt string // the successful run's created_at
	Failed       FailedRef
	Completion   RunCompletion
}

// FailedRef identifies the failed job a successful job was checked against.
type FailedRef struct {
	RepoID, RunID, RunAttempt, JobID int64
	CreatedAt, AttemptStartedAt      string
}

// RunCompletion is what is known about when the whole successful run
// completed. Neither timestamp is a run completion time: the API reports
// none.
type RunCompletion struct {
	JobsListed, JobsCompleted int64
	LatestJobCompletedAt      string // the latest completed_at among the attempt's listed jobs
	RunUpdatedAt              string // the attempt's updated_at, as reported
}

// Selection rule aftergreen.success-selection.1, for the log of a job that
// succeeded. A passing log has no failure to center on, so it keeps the
// job's structure. A line is a candidate when it is:
//   - a step header ("##[group]Run " after an optional timestamp), rank 0;
//   - one of the successStepLines lines after a step header, rank 1;
//   - among the first successHeadLines or last successTailLines lines,
//     rank 2: the job's setup and its end.
//
// Admission, budgets, limits and omission reasons are the failed-log
// selection's: candidates by rank, later lines first within a rank, within
// 500 lines and the byte budget; line_limit, line_too_long, redacted and
// outside_selected_span as there. It uses no error signal and adds no step
// span.
const (
	successHeadLines = 40
	successTailLines = 20
	successStepLines = 3
)

func rankSuccess(lines []lineDoc) ranking {
	n := len(lines)
	rank := make([]int, n)
	for i := range rank {
		rank[i] = -1
	}
	mark := func(i, r int) {
		if i >= 0 && i < n && (rank[i] < 0 || r < rank[i]) {
			rank[i] = r
		}
	}
	for i, l := range lines {
		if l.withheld || l.tooLong || !markers.StepHeader(markers.Body(l.text)) {
			continue
		}
		mark(i, 0)
		for d := 1; d <= successStepLines; d++ {
			mark(i+d, 1)
		}
	}
	for i := 0; i < successHeadLines; i++ {
		mark(i, 2)
	}
	for i := n - successTailLines; i < n; i++ {
		mark(i, 2)
	}
	return finishRanking(lines, rank)
}

// BuildSuccess returns a validated success artifact and its summary. An
// error wrapping ErrIncomplete means the input cannot be represented: the
// log was not received completely, the job did not succeed, or the
// timestamps contradict the pairing. No artifact is returned then.
func BuildSuccess(in SuccessInput, opt Options) ([]byte, *Summary, error) {
	if err := successPreconditions(in, opt); err != nil {
		return nil, nil, err
	}
	switch {
	case !in.Log.Obtained:
		return nil, nil, fmt.Errorf("%w: the job log was not obtained (%s)", ErrIncomplete, in.Log.MissingReason)
	case in.Log.Extent != "complete":
		return nil, nil, fmt.Errorf("%w: the job log was not received completely (%s); a partial log is never written as a success artifact", ErrIncomplete, in.Log.Extent)
	}
	d, err := draftSuccess(in, opt)
	if err != nil {
		return nil, nil, err
	}
	doc, logSrc, lines, others, sum := d.doc, d.logSrc, d.lines, d.others, d.sum

	rk := rankSuccess(lines)
	for _, budget := range lineBudgets() {
		dec := rk.admit(budget)
		dropped, ok := fitRanges(dec, rk.rank)
		if !ok {
			continue
		}
		job, err := presentLog(logSrc, lines, dec, sum)
		if err != nil {
			return nil, nil, err
		}
		sum.JobLog.DroppedToFitRanges = dropped
		doc.Sources = append([]sourceJSON{job}, others...)
		doc.EvidenceSHA256 = zeroDigest
		raw, err := encodeDoc(doc)
		if err != nil {
			return nil, nil, err
		}
		if len(raw) > bundle.MaxInputBytes {
			continue
		}
		digest, r := bundle.DigestSuccessV0(raw)
		if !r.Accepted() {
			if producerBuilt(r.Pointer) {
				return nil, nil, fmt.Errorf("the producer built an invalid job log (%s at %s); this is a defect", r.Code, r.Pointer)
			}
			return nil, nil, successMetadataError(r)
		}
		doc.EvidenceSHA256 = digest
		if raw, err = encodeDoc(doc); err != nil {
			return nil, nil, err
		}
		if v := bundle.ValidateSuccessV0(raw); !v.Accepted() || v.EvidenceSHA256 != digest {
			return nil, nil, fmt.Errorf("the built artifact failed validation: %s at %s", v.Code, v.Pointer)
		}
		sum.Bytes, sum.EvidenceSHA256 = len(raw), digest
		return raw, sum, nil
	}
	return nil, nil, ErrRangeLimit
}

// CheckSuccess makes every check of BuildSuccess that does not need the log:
// the options, the repository's visibility, and the metadata and pairing
// timestamps, through the success validator with a job log that holds no
// line. It never looks at in.Log except for its Authentication, which must
// be the authentication the log request will use. A capture calls it before
// it obtains a credential or requests the log. Its error is the error
// BuildSuccess gives for the same metadata.
func CheckSuccess(in SuccessInput, opt Options) error {
	if err := successPreconditions(in, opt); err != nil {
		return err
	}
	empty := sha256.Sum256(nil)
	in.Log = Log{Obtained: true, Extent: "complete", Authentication: in.Log.Authentication, Bytes: []byte{}, SHA256: hex.EncodeToString(empty[:])}
	_, err := draftSuccess(in, opt)
	return err
}

func successPreconditions(in SuccessInput, opt Options) error {
	switch {
	case opt.EvidenceClass != "collected_public" && opt.EvidenceClass != "simulated":
		return errors.New("the evidence class must be collected_public or simulated")
	case opt.CreatedAt.IsZero():
		return errors.New("the creation time is not set")
	case opt.noRedaction && opt.EvidenceClass == "collected_public":
		return errors.New("collected evidence is always redacted")
	case !in.Public:
		return fmt.Errorf("%w: the repository was not shown to be public", ErrIncomplete)
	}
	return nil
}

// successDraft is a success artifact before its log lines are selected.
type successDraft struct {
	doc    successJSON
	logSrc sourceJSON
	lines  []lineDoc
	others []sourceJSON
	sum    *Summary
}

// draftSuccess prepares the log and the document, and checks the metadata
// and the pairing's timestamps with a job log that holds no line, so that a
// metadata problem is reported as one.
func draftSuccess(in SuccessInput, opt Options) (*successDraft, error) {
	sum := &Summary{EvidenceClass: opt.EvidenceClass, MissingSources: []string{}, Unresolved: []string{}}
	labels := []string{}
	for _, l := range in.JobLabels {
		if labelRE.MatchString(l) && len(labels) < 10 {
			labels = append(labels, l)
		}
	}
	if dropped := len(in.JobLabels) - len(labels); dropped > 0 {
		sum.Unresolved = append(sum.Unresolved, fmt.Sprintf("runner.labels: %d of the job's labels did not fit the label rule and were left out", dropped))
	}
	sum.Unresolved = append(sum.Unresolved,
		"run_completion: unresolved; the API reports no completion time for a run",
		"checkout: unresolved (workflow_not_collected); head_sha is run metadata, not a checkout",
		"matrix: unresolved (workflow_not_collected)",
		"runner.os and runner.arch: unknown; the labels are the job's labels from the API")

	logSrc, lines, err := prepareLog(in.Log, opt)
	if err != nil {
		return nil, err
	}
	logSrc.ID, logSrc.RunRole = "baseline.job_log", "baseline"
	sum.JobLog = LogSummary{Status: "present", Extent: in.Log.Extent, Authentication: in.Log.Authentication,
		ReceivedBytes: in.Log.ReceivedBytes, LineCount: int64(len(lines)), OmittedLines: map[string]int64{}, Redactions: map[string]int{}}
	sum.MissingSources = append(sum.MissingSources,
		"baseline.lockfile (lockfile): not_collected", "baseline.manifest (manifest): not_collected", "baseline.workflow (workflow_file): not_collected")

	doc := successJSON{
		Schema:        bundle.SchemaVersionSuccessV0,
		CaseID:        caseID(in.Input),
		EvidenceClass: opt.EvidenceClass,
		CreatedAt:     opt.CreatedAt.UTC().Truncate(time.Second).Format("2006-01-02T15:04:05Z"),
		Status:        "provisional",
		Collection:    collectionJSON{Tool: opt.Tool, APIVersion: opt.APIVersion, MetadataAuthentication: "none"},
		Redaction:     redactionJSON{Status: "applied", Rules: RulesID},
		Selection:     bundle.SelectionSuccessV0,
		FailedReference: failedRefJSON{RepositoryID: in.Failed.RepoID, RunID: in.Failed.RunID, RunAttempt: in.Failed.RunAttempt,
			JobID: in.Failed.JobID, CreatedAt: in.Failed.CreatedAt, AttemptStartedAt: in.Failed.AttemptStartedAt},
		Run: successRunJSON{
			Role:             "baseline",
			Repository:       repositoryJSON{ID: in.RepoID, FullName: in.FullName, Visibility: "public"},
			Workflow:         workflowJSON{ID: in.WorkflowID, Path: in.WorkflowPath},
			RunID:            in.RunID,
			RunAttempt:       in.RunAttempt,
			CreatedAt:        in.RunCreatedAt,
			AttemptStartedAt: in.AttemptStartedAt,
			Event:            in.Event,
			Branch:           in.Branch,
			HeadSHA:          in.HeadSHA,
			Job:              jobJSON{ID: in.JobID, Name: in.JobName, Conclusion: in.JobConclusion, StartedAt: in.JobStartedAt, CompletedAt: in.JobCompletedAt},
			Checkout:         unresolvedJSON{Status: "unresolved", Reason: "workflow_not_collected", Evidence: []spanJSON{}},
			Matrix:           unresolvedJSON{Status: "unresolved", Reason: "workflow_not_collected", Evidence: []spanJSON{}},
			Runner:           runnerJSON{OS: "unknown", Arch: "unknown", Labels: labels, Evidence: []spanJSON{}},
		},
		RunCompletion: runCompletionJSON{Status: "unresolved", JobsListed: in.Completion.JobsListed, JobsCompleted: in.Completion.JobsCompleted,
			LatestJobCompletedAt: in.Completion.LatestJobCompletedAt, RunUpdatedAt: in.Completion.RunUpdatedAt},
		EvidenceSHA256: zeroDigest,
	}
	if opt.noRedaction {
		doc.Redaction = redactionJSON{Status: "none"}
	}
	workflowPath := in.WorkflowPath
	others := []sourceJSON{
		{ID: "baseline.lockfile", Kind: "lockfile", RunRole: "baseline", Status: "missing", MissingReason: "not_collected"},
		{ID: "baseline.manifest", Kind: "manifest", RunRole: "baseline", Status: "missing", MissingReason: "not_collected"},
		{ID: "baseline.workflow", Kind: "workflow_file", RunRole: "baseline", Status: "missing", Path: &workflowPath, MissingReason: "not_collected"},
	}

	probe := doc
	pjob := logSrc
	zero, none := int64(0), 0
	noLines, noRanges := []lineJSON{}, []omittedJSON{}
	pjob.LineCount, pjob.Redactions, pjob.Lines, pjob.Omitted = &zero, &none, &noLines, &noRanges
	probe.Sources = append([]sourceJSON{pjob}, others...)
	if raw, err := encodeDoc(probe); err != nil {
		return nil, err
	} else if _, r := bundle.DigestSuccessV0(raw); !r.Accepted() {
		return nil, successMetadataError(r)
	}
	return &successDraft{doc: doc, logSrc: logSrc, lines: lines, others: others, sum: sum}, nil
}

// successMetadataError reports collected metadata, or a pairing, that a
// success artifact cannot hold.
func successMetadataError(r bundle.Result) error {
	if r.Pointer == "" {
		return fmt.Errorf("%w: the collected metadata cannot be represented in a success artifact (%s)", ErrIncomplete, r.Code)
	}
	return fmt.Errorf("%w: the collected metadata cannot be represented in a success artifact (%s at %s)", ErrIncomplete, r.Code, r.Pointer)
}

func encodeDoc(doc successJSON) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(doc); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// The success artifact document, members in contract order.

type successJSON struct {
	Schema          string            `json:"schema"`
	CaseID          string            `json:"case_id"`
	EvidenceClass   string            `json:"evidence_class"`
	CreatedAt       string            `json:"created_at"`
	Status          string            `json:"status"`
	Collection      collectionJSON    `json:"collection"`
	Redaction       redactionJSON     `json:"redaction"`
	Selection       string            `json:"selection"`
	FailedReference failedRefJSON     `json:"failed_reference"`
	Run             successRunJSON    `json:"run"`
	RunCompletion   runCompletionJSON `json:"run_completion"`
	Sources         []sourceJSON      `json:"sources"`
	EvidenceSHA256  string            `json:"evidence_sha256"`
}

type failedRefJSON struct {
	RepositoryID     int64  `json:"repository_id"`
	RunID            int64  `json:"run_id"`
	RunAttempt       int64  `json:"run_attempt"`
	JobID            int64  `json:"job_id"`
	CreatedAt        string `json:"created_at"`
	AttemptStartedAt string `json:"attempt_started_at"`
}

type successRunJSON struct {
	Role             string         `json:"role"`
	Repository       repositoryJSON `json:"repository"`
	Workflow         workflowJSON   `json:"workflow"`
	RunID            int64          `json:"run_id"`
	RunAttempt       int64          `json:"run_attempt"`
	CreatedAt        string         `json:"created_at"`
	AttemptStartedAt string         `json:"attempt_started_at"`
	Event            string         `json:"event"`
	Branch           string         `json:"branch"`
	HeadSHA          string         `json:"head_sha"`
	Job              jobJSON        `json:"job"`
	Checkout         unresolvedJSON `json:"checkout"`
	Matrix           unresolvedJSON `json:"matrix"`
	Runner           runnerJSON     `json:"runner"`
}

type runCompletionJSON struct {
	Status               string `json:"status"`
	JobsListed           int64  `json:"jobs_listed"`
	JobsCompleted        int64  `json:"jobs_completed"`
	LatestJobCompletedAt string `json:"latest_job_completed_at"`
	RunUpdatedAt         string `json:"run_updated_at"`
}
