package bundle

import (
	"strconv"
	"unicode/utf8"
)

// Success artifact contract v0 (aftergreen.success.v0): one successful job
// of a public push run, captured as a provisional baseline for one failed
// job. It shares bundle v1's byte limits, strict JSON profile, evaluator-name
// scan, object procedure, Collection, Redaction, Checkout, Matrix, Runner,
// Source, line map, span rules and canonical encoding. It is not a bundle:
// bundles v0 and v1 are unchanged, and each validator rejects the other's
// documents.

// SchemaVersionSuccessV0 is the success artifact's version string.
const SchemaVersionSuccessV0 = "aftergreen.success.v0"

// SelectionSuccessV0 names the only line-selection rule v0 accepts.
const SelectionSuccessV0 = "aftergreen.success-selection.1"

const digestTagSuccessV0 = "aftergreen.success.evidence.v0\n"

var (
	evidenceMembersSuccess = []string{"schema", "evidence_class", "status", "collection", "redaction", "selection",
		"failed_reference", "run", "run_completion", "sources"}
	artifactMembersSuccess = []string{"schema", "case_id", "evidence_class", "created_at", "status", "collection", "redaction",
		"selection", "failed_reference", "run", "run_completion", "sources", "evidence_sha256"}
	failedRefMembersSuccess = []string{"repository_id", "run_id", "run_attempt", "job_id", "created_at", "attempt_started_at"}
	runMembersSuccess       = []string{"role", "repository", "workflow", "run_id", "run_attempt", "created_at", "attempt_started_at",
		"event", "branch", "head_sha", "job", "checkout", "matrix", "runner"}
	runCompletionMembersSuccess = []string{"status", "jobs_listed", "jobs_completed", "latest_job_completed_at", "run_updated_at"}
)

type successDoc struct {
	run             *runDoc
	runID           int64
	created         string // run.created_at
	jobStarted      string
	failed          failedRefDoc
	completion      runCompletionDoc
	sources         []*sourceDoc
	pathGiven       map[*sourceDoc]bool
	evidenceClass   string
	redactionStatus string
	digest          string
}

type failedRefDoc struct {
	repoID         int64
	runID          int64
	created        string
	attemptStarted string
}

type runCompletionDoc struct {
	listed, completed int64
	latest            string
}

// ValidateSuccessV0 checks raw bytes against the success artifact contract
// and reports the first failing check, or the evidence digest on acceptance.
func ValidateSuccessV0(raw []byte) Result {
	root, d, f := checkSuccessV0(raw)
	if f != nil {
		return rejected(f)
	}
	digest := evidenceDigestFor(root, digestTagSuccessV0, evidenceMembersSuccess)
	if digest != d.digest {
		return rejected(failAt(CodeDigestMismatch, "/evidence_sha256", "recomputed evidence digest is %s", digest))
	}
	return Result{EvidenceSHA256: digest}
}

// DigestSuccessV0 runs every check except the digest comparison and returns
// the evidence digest, so a producer can fill in evidence_sha256. On a
// failed check it returns "" and the rejection.
func DigestSuccessV0(raw []byte) (string, Result) {
	root, _, f := checkSuccessV0(raw)
	if f != nil {
		return "", rejected(f)
	}
	return evidenceDigestFor(root, digestTagSuccessV0, evidenceMembersSuccess), Result{}
}

func checkSuccessV0(raw []byte) (*value, *successDoc, *failure) {
	if len(raw) > MaxInputBytes {
		return nil, nil, failAt(CodeInputTooLarge, "", "input is %d bytes; the limit is %d", len(raw), MaxInputBytes)
	}
	if !utf8.Valid(raw) {
		return nil, nil, failAt(CodeInvalidUTF8, "", "input is not well-formed UTF-8")
	}
	root, f := parseStrict(raw)
	if f != nil {
		return nil, nil, f
	}
	if f := findEvaluatorField(root, ""); f != nil {
		return nil, nil, f
	}
	d, f := checkArtifactSuccess(root)
	if f != nil {
		return nil, nil, f
	}
	if f := crossCheckSuccess(d); f != nil {
		return nil, nil, f
	}
	return root, d, nil
}

func checkArtifactSuccess(root *value) (*successDoc, *failure) {
	o, f := object(root, "", artifactMembersSuccess, artifactMembersSuccess)
	if f != nil {
		return nil, f
	}
	d := &successDoc{pathGiven: map[*sourceDoc]bool{}}
	if _, f := o.enum("schema", SchemaVersionSuccessV0); f != nil {
		return nil, f
	}
	if _, f := o.match("case_id", reCaseID); f != nil {
		return nil, f
	}
	if d.evidenceClass, f = o.enum("evidence_class", "collected_public", "simulated"); f != nil {
		return nil, f
	}
	if _, f := o.timestamp("created_at"); f != nil {
		return nil, f
	}
	if _, f := o.enum("status", "provisional"); f != nil {
		return nil, f
	}
	col, f := o.child("collection", collectionMembersV1, collectionMembersV1)
	if f != nil {
		return nil, f
	}
	if _, f := col.match("tool", reID); f != nil {
		return nil, f
	}
	if _, f := col.date("api_version"); f != nil {
		return nil, f
	}
	if _, f := col.enum("metadata_authentication", "none"); f != nil {
		return nil, f
	}
	if d.redactionStatus, f = checkRedaction(o); f != nil {
		return nil, f
	}
	if _, f := o.enum("selection", SelectionSuccessV0); f != nil {
		return nil, f
	}

	fr, f := o.child("failed_reference", failedRefMembersSuccess, failedRefMembersSuccess)
	if f != nil {
		return nil, f
	}
	if d.failed.repoID, f = fr.integer("repository_id", 1); f != nil {
		return nil, f
	}
	if d.failed.runID, f = fr.integer("run_id", 1); f != nil {
		return nil, f
	}
	if _, f = fr.integer("run_attempt", 1); f != nil {
		return nil, f
	}
	if _, f = fr.integer("job_id", 1); f != nil {
		return nil, f
	}
	if d.failed.created, f = fr.timestamp("created_at"); f != nil {
		return nil, f
	}
	if d.failed.attemptStarted, f = fr.timestamp("attempt_started_at"); f != nil {
		return nil, f
	}

	rv, f := o.get("run")
	if f != nil {
		return nil, f
	}
	if f := checkRunSuccess(rv, o.at("run"), d); f != nil {
		return nil, f
	}

	rc, f := o.child("run_completion", runCompletionMembersSuccess, runCompletionMembersSuccess)
	if f != nil {
		return nil, f
	}
	if _, f := rc.enum("status", "unresolved"); f != nil {
		return nil, f
	}
	if d.completion.listed, f = rc.integer("jobs_listed", 1); f != nil {
		return nil, f
	}
	if d.completion.completed, f = rc.integer("jobs_completed", 1); f != nil {
		return nil, f
	}
	if d.completion.latest, f = rc.timestamp("latest_job_completed_at"); f != nil {
		return nil, f
	}
	if _, f := rc.timestamp("run_updated_at"); f != nil {
		return nil, f
	}

	sources, f := o.array("sources")
	if f != nil {
		return nil, f
	}
	if len(sources) > MaxSources {
		return nil, failAt(CodeTooManySources, o.at("sources"), "%d sources; the limit is %d", len(sources), MaxSources)
	}
	for i, sv := range sources {
		s, given, f := checkSourceRole(sv, o.at("sources")+"/"+strconv.Itoa(i), "baseline")
		if f != nil {
			return nil, f
		}
		d.sources = append(d.sources, s)
		d.pathGiven[s] = given
	}
	for i := 1; i < len(d.sources); i++ {
		if d.sources[i-1].id >= d.sources[i].id {
			return nil, schemaErr(d.sources[i].ptr+"/id", "source ids must be strictly ascending")
		}
	}
	if d.digest, f = o.match("evidence_sha256", reDigest); f != nil {
		return nil, f
	}
	return d, nil
}

// checkRunSuccess is bundle v1's run check with role baseline, a created_at
// member and job conclusion success.
func checkRunSuccess(v *value, ptr string, d *successDoc) *failure {
	o, f := object(v, ptr, runMembersSuccess, runMembersSuccess)
	if f != nil {
		return f
	}
	r := &runDoc{ptr: ptr}
	if r.role, f = o.enum("role", "baseline"); f != nil {
		return f
	}
	repo, f := o.child("repository", repositoryMembersV1, repositoryMembersV1)
	if f != nil {
		return f
	}
	if r.repoID, f = repo.integer("id", 1); f != nil {
		return f
	}
	if r.repoName, f = repo.match("full_name", reRepoName); f != nil {
		return f
	}
	if _, f = repo.enum("visibility", "public"); f != nil {
		return f
	}
	wf, f := o.child("workflow", workflowMembers, workflowMembers)
	if f != nil {
		return f
	}
	if _, f = wf.integer("id", 1); f != nil {
		return f
	}
	if r.workflowPath, f = wf.match("path", reWorkflowPath); f != nil {
		return f
	}
	if d.runID, f = o.integer("run_id", 1); f != nil {
		return f
	}
	if _, f = o.integer("run_attempt", 1); f != nil {
		return f
	}
	if d.created, f = o.timestamp("created_at"); f != nil {
		return f
	}
	if r.attemptStarted, f = o.timestamp("attempt_started_at"); f != nil {
		return f
	}
	if _, f = o.enum("event", "push"); f != nil {
		return f
	}
	if _, f = o.match("branch", reBranch); f != nil {
		return f
	}
	if _, f = o.match("head_sha", reSHA); f != nil {
		return f
	}
	job, f := o.child("job", jobMembers, jobMembers)
	if f != nil {
		return f
	}
	if _, f = job.integer("id", 1); f != nil {
		return f
	}
	if _, f = job.displayV1("name"); f != nil {
		return f
	}
	if _, f = job.enum("conclusion", "success"); f != nil {
		return f
	}
	started, f := job.timestamp("started_at")
	if f != nil {
		return f
	}
	completed, f := job.timestamp("completed_at")
	if f != nil {
		return f
	}

	checkout, f := checkCheckoutWith(o, checkoutReasonsV1)
	if f != nil {
		return f
	}
	r.spanLists = append(r.spanLists, checkout)
	matrix, hasMatrix, f := checkMatrixWith(o, matrixReasonsV1, (*obj).displayV1)
	if f != nil {
		return f
	}
	if hasMatrix {
		r.spanLists = append(r.spanLists, matrix)
	}
	runner, f := checkRunner(o)
	if f != nil {
		return f
	}
	r.spanLists = append(r.spanLists, runner)

	if completed < started {
		return schemaErr(job.at("completed_at"), "completed_at is earlier than started_at")
	}
	r.jobCompleted = completed
	d.run, d.jobStarted = r, started
	return nil
}

// crossCheckSuccess runs the cross-checks between the artifact's members. Timestamps have
// the fixed form YYYY-MM-DDTHH:MM:SSZ, so comparing them as strings compares
// the instants.
func crossCheckSuccess(d *successDoc) *failure {
	var jobLog *sourceDoc
	for _, kind := range requiredKinds {
		var found []*sourceDoc
		for _, s := range d.sources {
			if s.kind == kind {
				found = append(found, s)
			}
		}
		if len(found) == 0 {
			return failAt(CodeMissingSourceEntry, d.run.ptr, "the run has no %s source; list it with status missing if it was not obtained", kind)
		}
		if len(found) > 1 {
			return schemaErr(found[1].ptr+"/kind", "the run has more than one %s source", kind)
		}
		if kind == "job_log" {
			jobLog = found[0]
		}
	}
	switch {
	case !jobLog.present:
		return schemaErr(jobLog.ptr+"/status", "the job log must be present")
	case jobLog.extent != "complete":
		return schemaErr(jobLog.ptr+"/extent", "the job log must have been received completely")
	}
	for _, s := range d.sources {
		if s != jobLog && s.present {
			return schemaErr(s.ptr+"/status", "a %s source must be missing in v0", s.kind)
		}
	}
	for _, s := range d.sources {
		if s.kind == "workflow_file" && d.pathGiven[s] && s.path != d.run.workflowPath {
			return schemaErr(s.ptr+"/path", "workflow file path differs from the run's workflow path %q", d.run.workflowPath)
		}
	}
	if d.evidenceClass == "collected_public" && d.redactionStatus != "applied" {
		return schemaErr("/redaction/status", "a collected_public artifact must have redaction applied")
	}

	fr, r, rc := d.failed, d.run, d.completion
	for _, c := range []struct {
		ok      bool
		pointer string
		detail  string
	}{
		{r.repoID == fr.repoID, "/failed_reference/repository_id", "the failed job is in another repository"},
		{d.runID != fr.runID, "/failed_reference/run_id", "the failed job is in the same run"},
		{fr.created <= fr.attemptStarted, "/failed_reference/attempt_started_at", "the failed attempt started before its run was created"},
		{d.created < fr.created, "/run/created_at", "the run was not created strictly before the failed run"},
		{d.created <= r.attemptStarted, "/run/attempt_started_at", "the attempt started before its run was created"},
		{r.attemptStarted < fr.attemptStarted, "/run/attempt_started_at", "the attempt did not start strictly before the failed attempt"},
		{r.attemptStarted <= d.jobStarted, "/run/job/started_at", "the job started before its attempt"},
		{r.jobCompleted < fr.attemptStarted, "/run/job/completed_at", "the job did not complete strictly before the failed attempt started"},
		{rc.completed == rc.listed, "/run_completion/jobs_completed", "jobs_completed differs from jobs_listed: every listed job must have completed"},
		{rc.latest >= r.jobCompleted, "/run_completion/latest_job_completed_at", "earlier than the job's own completion"},
		{rc.latest < fr.attemptStarted, "/run_completion/latest_job_completed_at", "a job did not complete strictly before the failed attempt started"},
	} {
		if !c.ok {
			return schemaErr(c.pointer, "%s", c.detail)
		}
	}

	for _, s := range d.sources {
		if s.present {
			if f := checkLineMap(s); f != nil {
				return f
			}
		}
	}
	byID := make(map[string]*sourceDoc, len(d.sources))
	for _, s := range d.sources {
		byID[s.id] = s
	}
	for _, list := range r.spanLists {
		for _, sp := range list {
			if f := checkSpan(sp, r, byID); f != nil {
				return f
			}
		}
	}
	return nil
}
