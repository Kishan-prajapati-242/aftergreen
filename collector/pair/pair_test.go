package pair

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"aftergreen/collector/logbundle"
	"aftergreen/contracts/bundle"
)

// Synthetic tests for the pair comparison. Every document is built by the
// Go producers from synthetic logs; none comes from GitHub. The expected
// values are derived by hand from the logs below, the producers' documented
// selection rules and contracts/pair-comparison-v0.md.

const (
	shaFailed   = "2222222222222222222222222222222222222222"
	shaBaseline = "1111111111111111111111111111111111111111"
)

var opt = logbundle.Options{EvidenceClass: "simulated", Tool: "aftergreen-test", APIVersion: "2026-03-10",
	CreatedAt: time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)}

// failedLines is a 20-line failed log. The v1 selection keeps the last 20
// lines of a log, so every line is included.
func failedLines() []string {
	return []string{
		"Current runner version: '2.329.0'",
		"##[group]Run actions/checkout@v4", // 2: step header
		"with:",
		"  repository: example-org/example-repo",
		"##[endgroup]",
		"##[group]Run npm ci", // 6: step header
		"npm ci",
		"shell: /usr/bin/bash -e {0}",
		"##[endgroup]",
		"npm warn deprecated inflight@1.0.6: This module is not supported",
		"Error: connect ECONNREFUSED 127.0.0.1:5432",   // 11: error_line, also in the baseline
		"npm error code ERESOLVE",                      // 12: npm_error, in an omitted baseline line
		"npm error ERESOLVE could not resolve",         // 13: npm_error
		"##[error]Process completed with exit code 1.", // 14: gha_error, nonzero_exit 1
		"##[group]Run actions/upload-artifact@v4",      // 15: step header, at baseline line 90
		"with:",
		"  name: logs",
		"##[endgroup]",
		"Post job cleanup.",
		"Cleaning up orphan processes",
	}
}

// baselineLines is a 100-line passing log. The success selection keeps lines
// 1-40, the last 20 (81-100), and each step header (2, 6, 90) with the 3
// lines after it, so lines 41-80 are omitted (outside_selected_span).
func baselineLines() []string {
	lines := make([]string, 100)
	for i := range lines {
		lines[i] = fmt.Sprintf("output line %d", i+1)
	}
	copy(lines, []string{
		"Current runner version: '2.329.0'",
		"##[group]Run actions/checkout@v4", // 2
		"with:",
		"  repository: example-org/example-repo",
		"##[endgroup]",
		"##[group]Run npm ci", // 6
		"npm ci",
		"shell: /usr/bin/bash -e {0}",
		"##[endgroup]",
		"npm warn deprecated inflight@1.0.6: This module is not supported",
		"Error: connect ECONNREFUSED 127.0.0.1:5432", // 11: the failed log's line 11
		"added 812 packages in 9s",
	})
	lines[69] = "npm error code ERESOLVE" // 70: omitted
	lines[89] = "##[group]Run actions/upload-artifact@v4"
	lines[90] = "with:"
	lines[91] = "  name: logs"
	lines[92] = "##[endgroup]"
	return lines
}

// stamped gives each line a timestamp of its own day and time, so the two
// logs differ in every timestamp.
func stamped(day string, lines []string) []byte {
	var b strings.Builder
	for i, l := range lines {
		fmt.Fprintf(&b, "%sT10:%02d:%02d.0000000Z %s\n", day, i/60, i%60, l)
	}
	return []byte(b.String())
}

func logOf(raw []byte) logbundle.Log {
	sum := sha256.Sum256(raw)
	return logbundle.Log{Obtained: true, Extent: "complete", Authentication: "gh_cli", Bytes: raw,
		ReceivedBytes: int64(len(raw)), SHA256: hex.EncodeToString(sum[:])}
}

func failedInput(raw []byte) logbundle.Input {
	return logbundle.Input{RepoID: 4242, FullName: "example-org/example-repo", Public: true, WorkflowID: 77,
		WorkflowPath: ".github/workflows/ci.yml", RunID: 9002, RunAttempt: 1, AttemptStartedAt: "2026-11-02T10:00:05Z",
		Event: "push", Branch: "main", HeadSHA: shaFailed, JobID: 90021, JobName: "test", JobConclusion: "failure",
		JobStartedAt: "2026-11-02T10:00:10Z", JobCompletedAt: "2026-11-02T10:04:00Z", JobLabels: []string{"ubuntu-latest"},
		Log: logOf(raw)}
}

func baselineInput(raw []byte) logbundle.SuccessInput {
	return logbundle.SuccessInput{
		Input: logbundle.Input{RepoID: 4242, FullName: "example-org/example-repo", Public: true, WorkflowID: 77,
			WorkflowPath: ".github/workflows/ci.yml", RunID: 9001, RunAttempt: 1, AttemptStartedAt: "2026-11-01T09:00:03Z",
			Event: "push", Branch: "main", HeadSHA: shaBaseline, JobID: 90011, JobName: "test", JobConclusion: "success",
			JobStartedAt: "2026-11-01T09:00:10Z", JobCompletedAt: "2026-11-01T09:06:00Z", JobLabels: []string{"ubuntu-latest"},
			Log: logOf(raw)},
		RunCreatedAt: "2026-11-01T09:00:00Z",
		Failed: logbundle.FailedRef{RepoID: 4242, RunID: 9002, RunAttempt: 1, JobID: 90021,
			CreatedAt: "2026-11-02T10:00:00Z", AttemptStartedAt: "2026-11-02T10:00:05Z"},
		Completion: logbundle.RunCompletion{JobsListed: 2, JobsCompleted: 2,
			LatestJobCompletedAt: "2026-11-01T09:07:30Z", RunUpdatedAt: "2026-11-01T09:07:40Z"},
	}
}

func buildFailed(t *testing.T, in logbundle.Input) []byte {
	t.Helper()
	raw, _, err := logbundle.Build(in, opt)
	if err != nil {
		t.Fatalf("building the failed bundle: %v", err)
	}
	return raw
}

func buildBaseline(t *testing.T, in logbundle.SuccessInput) []byte {
	t.Helper()
	raw, _, err := logbundle.BuildSuccess(in, opt)
	if err != nil {
		t.Fatalf("building the baseline: %v", err)
	}
	return raw
}

// pairOf builds the standard pair, with optional edits.
func pairOf(t *testing.T, editF func(*logbundle.Input), editB func(*logbundle.SuccessInput)) ([]byte, []byte) {
	t.Helper()
	f := failedInput(stamped("2026-11-02", failedLines()))
	if editF != nil {
		editF(&f)
	}
	b := baselineInput(stamped("2026-11-01", baselineLines()))
	if editB != nil {
		editB(&b)
	}
	return buildFailed(t, f), buildBaseline(t, b)
}

// compared builds the standard pair, with optional edits, and compares it.
func compared(t *testing.T, editF func(*logbundle.Input), editB func(*logbundle.SuccessInput)) *Result {
	t.Helper()
	failed, baseline := pairOf(t, editF, editB)
	return mustCompare(t, failed, baseline)
}

func mustCompare(t *testing.T, failed, baseline []byte) *Result {
	t.Helper()
	r, err := Compare(failed, baseline)
	if err != nil {
		t.Fatalf("Compare: %v", err)
	}
	return r
}

func i64(v int64) *int64 { return &v }
func iptr(v int) *int    { return &v }

func cite(src string, n int64) Citation { return Citation{SourceID: src, Start: n, End: n} }

func noMatch(search string) OtherSide {
	return OtherSide{Search: search, MatchingLines: []Citation{}, MatchingTotal: 0}
}

func match(search, src string, lines ...int64) OtherSide {
	o := OtherSide{Search: search, MatchingLines: []Citation{}, MatchingTotal: len(lines)}
	for _, n := range lines {
		o.MatchingLines = append(o.MatchingLines, cite(src, n))
	}
	return o
}

func markerCounts(set map[string]int) map[string]int {
	out := map[string]int{}
	for _, m := range []string{"gha_error", "npm_error", "go_test_fail", "pytest_failed", "python_traceback", "go_panic", "error_line", "timeout", "failed_count"} {
		out[m] = set[m]
	}
	return out
}

func TestCompareIdentityAndReference(t *testing.T) {
	failed, baseline := pairOf(t, nil, nil)
	r := mustCompare(t, failed, baseline)
	vf, vb := bundle.ValidateV1(failed), bundle.ValidateSuccessV0(baseline)
	if !vf.Accepted() || !vb.Accepted() {
		t.Fatal("the test inputs do not validate")
	}
	if r.Schema != Schema || r.Status != "indeterminate" {
		t.Errorf("schema %q, status %q", r.Schema, r.Status)
	}
	if want := (Document{Schema: "aftergreen.bundle.v1", EvidenceSHA256: vf.EvidenceSHA256, EvidenceClass: "simulated"}); r.Failed != want {
		t.Errorf("failed %+v; want %+v", r.Failed, want)
	}
	if want := (Document{Schema: "aftergreen.success.v0", EvidenceSHA256: vb.EvidenceSHA256, EvidenceClass: "simulated", Status: "provisional"}); r.Baseline != want {
		t.Errorf("baseline %+v; want %+v", r.Baseline, want)
	}
	want := []Check{{"repository_id", "match"}, {"run_id", "match"}, {"run_attempt", "match"}, {"job_id", "match"},
		{"attempt_started_at", "match"}, {"created_at", "not_checkable"}}
	if !reflect.DeepEqual(r.Reference, want) {
		t.Errorf("reference %+v; want %+v", r.Reference, want)
	}
}

func TestCompareMetadataRows(t *testing.T) {
	r := compared(t, nil, nil)
	want := []Row{
		{"repository_id", int64(4242), int64(4242), "same"},
		{"repository_full_name", nil, nil, "same"},
		{"workflow_id", int64(77), int64(77), "same"},
		{"workflow_path", nil, nil, "same"},
		{"event", "push", "push", "same"},
		{"branch", nil, nil, "same"},
		{"head_sha", shaFailed, shaBaseline, "different"},
		{"run_id", int64(9002), int64(9001), "different"},
		{"run_attempt", int64(1), int64(1), "same"},
		{"attempt_started_at", "2026-11-02T10:00:05Z", "2026-11-01T09:00:03Z", "different"},
		{"job_id", int64(90021), int64(90011), "different"},
		{"job_name", nil, nil, "same"},
		{"job_conclusion", "failure", "success", "different"},
		{"job_started_at", "2026-11-02T10:00:10Z", "2026-11-01T09:00:10Z", "different"},
		{"job_completed_at", "2026-11-02T10:04:00Z", "2026-11-01T09:06:00Z", "different"},
		{"job_duration_seconds", int64(230), int64(350), "different"},
		{"runner_os", "unknown", "unknown", "unknown"},
		{"runner_arch", "unknown", "unknown", "unknown"},
		{"runner_labels", nil, nil, "same"},
		{"evidence_class", "simulated", "simulated", "same"},
		{"redaction", "applied", "applied", "same"},
	}
	if len(r.Metadata) != len(want) {
		t.Fatalf("%d rows; want %d: %+v", len(r.Metadata), len(want), r.Metadata)
	}
	for i := range want {
		if !reflect.DeepEqual(r.Metadata[i], want[i]) {
			t.Errorf("row %d: %+v; want %+v", i, r.Metadata[i], want[i])
		}
	}
}

func TestCompareLogFacts(t *testing.T) {
	failed, baseline := pairOf(t, nil, nil)
	r := mustCompare(t, failed, baseline)
	fl, bl := stamped("2026-11-02", failedLines()), stamped("2026-11-01", baselineLines())
	sha := func(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }
	omitted := func(outside int64) map[string]int64 {
		return map[string]int64{"outside_selected_span": outside, "line_too_long": 0, "line_limit": 0, "redacted": 0}
	}
	wantF := LogFacts{SourceID: "failed.job_log", Status: "present", Extent: "complete", ReceivedBytes: i64(int64(len(fl))),
		ReceivedSHA256: sha(fl), LineCount: i64(20), IncludedLines: iptr(20), OmittedLines: omitted(0), OmittedRanges: iptr(0), InlineRedactions: iptr(0)}
	wantB := LogFacts{SourceID: "baseline.job_log", Status: "present", Extent: "complete", ReceivedBytes: i64(int64(len(bl))),
		ReceivedSHA256: sha(bl), LineCount: i64(100), IncludedLines: iptr(60), OmittedLines: omitted(40), OmittedRanges: iptr(1), InlineRedactions: iptr(0)}
	if !reflect.DeepEqual(r.Logs.Failed, wantF) {
		t.Errorf("failed log %s; want %s", js(r.Logs.Failed), js(wantF))
	}
	if !reflect.DeepEqual(r.Logs.Baseline, wantB) {
		t.Errorf("baseline log %s; want %s", js(r.Logs.Baseline), js(wantB))
	}
}

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

// TestCompareObservations checks the observations of both sides and their
// matches: timestamp-only differences match, a line at another number
// matches, and a failed line whose text the baseline holds only in an omitted
// line has no match, with the search scope saying so.
func TestCompareObservations(t *testing.T) {
	r := compared(t, nil, nil)
	const fs, bs = "failed.job_log", "baseline.job_log"
	inB := "included_lines_only" // the baseline omits lines 41-80
	inF := "all_lines"           // the failed log is complete and omits nothing
	wantF := []Observation{
		{Kind: "step_header", Citation: cite(fs, 2), OtherSide: match(inB, bs, 2)},
		{Kind: "step_header", Citation: cite(fs, 6), OtherSide: match(inB, bs, 6)},
		{Kind: "error_marker", Marker: "error_line", Citation: cite(fs, 11), OtherSide: match(inB, bs, 11)},
		{Kind: "error_marker", Marker: "npm_error", Citation: cite(fs, 12), OtherSide: noMatch(inB)},
		{Kind: "error_marker", Marker: "npm_error", Citation: cite(fs, 13), OtherSide: noMatch(inB)},
		{Kind: "error_marker", Marker: "gha_error", Citation: cite(fs, 14), OtherSide: noMatch(inB)},
		{Kind: "nonzero_exit", ExitCode: i64(1), Citation: cite(fs, 14), OtherSide: noMatch(inB)},
		{Kind: "step_header", Citation: cite(fs, 15), OtherSide: match(inB, bs, 90)},
	}
	wantB := []Observation{
		{Kind: "step_header", Citation: cite(bs, 2), OtherSide: match(inF, fs, 2)},
		{Kind: "step_header", Citation: cite(bs, 6), OtherSide: match(inF, fs, 6)},
		{Kind: "error_marker", Marker: "error_line", Citation: cite(bs, 11), OtherSide: match(inF, fs, 11)},
		{Kind: "step_header", Citation: cite(bs, 90), OtherSide: match(inF, fs, 15)},
	}
	if !reflect.DeepEqual(r.Observations.Failed, wantF) {
		t.Errorf("failed observations\n %s\nwant\n %s", js(r.Observations.Failed), js(wantF))
	}
	if !reflect.DeepEqual(r.Observations.Baseline, wantB) {
		t.Errorf("baseline observations\n %s\nwant\n %s", js(r.Observations.Baseline), js(wantB))
	}
	wantCF := Counts{Scope: "all_lines", ErrorMarker: markerCounts(map[string]int{"gha_error": 1, "npm_error": 2, "error_line": 1}), NonzeroExit: 1, StepHeader: 3, Observations: 8}
	wantCB := Counts{Scope: "included_lines_only", ErrorMarker: markerCounts(map[string]int{"error_line": 1}), NonzeroExit: 0, StepHeader: 3, Observations: 4}
	if !reflect.DeepEqual(r.Counts.Failed, wantCF) || !reflect.DeepEqual(r.Counts.Baseline, wantCB) {
		t.Errorf("counts %s / %s; want %s / %s", js(r.Counts.Failed), js(r.Counts.Baseline), js(wantCF), js(wantCB))
	}
}

func TestCompareUnresolvedAndLimitations(t *testing.T) {
	r := compared(t, nil, nil)
	unres := &State{Status: "unresolved", Reason: "workflow_not_collected"}
	want := []Unresolved{
		{Item: "whole_run_completion", Status: "unresolved", JobsListed: i64(2), JobsCompleted: i64(2),
			LatestJobCompletedAt: "2026-11-01T09:07:30Z", RunUpdatedAt: "2026-11-01T09:07:40Z"},
		{Item: "checkout", Failed: unres, Baseline: unres},
		{Item: "matrix", Failed: unres, Baseline: unres},
		{Item: "commit_ancestry", Status: "unresolved"},
		{Item: "source_missing", RunRole: "failed", Kind: "lockfile", MissingReason: "not_collected"},
		{Item: "source_missing", RunRole: "failed", Kind: "manifest", MissingReason: "not_collected"},
		{Item: "source_missing", RunRole: "failed", Kind: "workflow_file", MissingReason: "not_collected"},
		{Item: "source_missing", RunRole: "baseline", Kind: "lockfile", MissingReason: "not_collected"},
		{Item: "source_missing", RunRole: "baseline", Kind: "manifest", MissingReason: "not_collected"},
		{Item: "source_missing", RunRole: "baseline", Kind: "workflow_file", MissingReason: "not_collected"},
	}
	if !reflect.DeepEqual(r.Unresolved, want) {
		t.Errorf("unresolved\n %s\nwant\n %s", js(r.Unresolved), js(want))
	}
	if !reflect.DeepEqual(r.Limitations, []Limitation{{Code: "different_selection_rules"}}) {
		t.Errorf("limitations %s", js(r.Limitations))
	}
}

// refused returns the refusal Compare gives.
func refused(t *testing.T, failed, baseline []byte) *Refusal {
	t.Helper()
	r, err := Compare(failed, baseline)
	var ref *Refusal
	if !errors.As(err, &ref) || r != nil {
		t.Fatalf("result %v, error %v; want a refusal", r != nil, err)
	}
	return ref
}

func TestCompareRefuses(t *testing.T) {
	failed, baseline := pairOf(t, nil, nil)
	tamper := func(raw []byte, old, new string) []byte {
		if !bytes.Contains(raw, []byte(old)) {
			t.Fatalf("tamper: %q not found", old)
		}
		return bytes.Replace(raw, []byte(old), []byte(new), 1)
	}
	v0, err := os.ReadFile("../../contracts/cases/valid-simulated-stale-lockfile.json")
	if err != nil {
		v0 = nil // checked below
	}
	ref := func(edit func(*logbundle.FailedRef)) []byte {
		_, b := pairOf(t, nil, func(in *logbundle.SuccessInput) { edit(&in.Failed) })
		return b
	}
	for _, tc := range []struct {
		name             string
		failed, baseline []byte
		code, validator  string
		fields           []string
	}{
		{"repository", failed, func() []byte {
			_, b := pairOf(t, nil, func(in *logbundle.SuccessInput) { in.RepoID, in.Failed.RepoID = 4243, 4243 })
			return b
		}(), "reference_mismatch", "", []string{"repository_id"}},
		{"run", failed, ref(func(f *logbundle.FailedRef) { f.RunID = 9003 }), "reference_mismatch", "", []string{"run_id"}},
		{"attempt", failed, ref(func(f *logbundle.FailedRef) { f.RunAttempt = 2 }), "reference_mismatch", "", []string{"run_attempt"}},
		{"job", failed, ref(func(f *logbundle.FailedRef) { f.JobID = 90022 }), "reference_mismatch", "", []string{"job_id"}},
		{"attempt start", failed, ref(func(f *logbundle.FailedRef) { f.AttemptStartedAt = "2026-11-02T10:00:06Z" }), "reference_mismatch", "", []string{"attempt_started_at"}},
		{"job and attempt start", failed, ref(func(f *logbundle.FailedRef) { f.JobID, f.AttemptStartedAt = 90022, "2026-11-02T10:00:06Z" }),
			"reference_mismatch", "", []string{"job_id", "attempt_started_at"}},
		{"one job ID in both runs", failed, func() []byte {
			_, b := pairOf(t, nil, func(in *logbundle.SuccessInput) { in.JobID = 90021 })
			return b
		}(), "job_id_repeated", "", nil},
		{"swapped", baseline, failed, "inputs_swapped", "", nil},
		{"two success artifacts", baseline, baseline, "failed_is_success_artifact", "", nil},
		{"two bundles", failed, failed, "baseline_is_bundle", "", nil},
		{"failed digest", tamper(failed, "npm error code ERESOLVE", "npm error code EINTEGRITY"), baseline, "failed_invalid", "digest_mismatch", nil},
		{"baseline digest", failed, tamper(baseline, "added 812 packages", "added 813 packages"), "baseline_invalid", "digest_mismatch", nil},
		{"failed empty", []byte{}, baseline, "failed_invalid", bundle.ValidateV1([]byte{}).Code, nil},
		{"baseline not JSON", failed, []byte("not json"), "baseline_invalid", bundle.ValidateSuccessV0([]byte("not json")).Code, nil},
		{"failed is a v0 bundle", v0, baseline, "failed_invalid", bundle.ValidateV1(v0).Code, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.failed == nil {
				t.Fatal("missing test input")
			}
			r := refused(t, tc.failed, tc.baseline)
			if r.Code != tc.code || r.ValidatorCode != tc.validator || !reflect.DeepEqual(r.Fields, tc.fields) {
				t.Errorf("refusal %+v; want %s %q %v", r, tc.code, tc.validator, tc.fields)
			}
			if strings.Contains(r.Error(), "4242") || strings.Contains(r.Error(), "example") {
				t.Errorf("the refusal text holds input values: %q", r.Error())
			}
		})
	}
}

func TestCompareMissingAndIncompleteFailedLog(t *testing.T) {
	t.Run("missing", func(t *testing.T) {
		r := compared(t, func(in *logbundle.Input) {
			in.Log = logbundle.Log{MissingReason: "access_denied", Authentication: "gh_cli"}
		}, nil)
		if want := (LogFacts{SourceID: "failed.job_log", Status: "missing", MissingReason: "access_denied"}); !reflect.DeepEqual(r.Logs.Failed, want) {
			t.Errorf("failed log %s", js(r.Logs.Failed))
		}
		if len(r.Observations.Failed) != 0 || r.Observations.Failed == nil || r.Counts.Failed.Observations != 0 || r.Counts.Failed.Scope != "log_missing" {
			t.Errorf("failed observations %s, counts %s", js(r.Observations.Failed), js(r.Counts.Failed))
		}
		for _, o := range r.Observations.Baseline {
			if !reflect.DeepEqual(o.OtherSide, noMatch("log_missing")) {
				t.Errorf("baseline observation %s", js(o))
			}
		}
		if len(r.Observations.Baseline) != 4 {
			t.Errorf("%d baseline observations; want 4", len(r.Observations.Baseline))
		}
		wantL := []Limitation{{Code: "different_selection_rules"}, {Code: "log_missing", RunRole: "failed"}}
		if !reflect.DeepEqual(r.Limitations, wantL) {
			t.Errorf("limitations %s", js(r.Limitations))
		}
		if u := r.Unresolved[4]; u != (Unresolved{Item: "source_missing", RunRole: "failed", Kind: "job_log", MissingReason: "access_denied"}) {
			t.Errorf("first missing source %s", js(u))
		}
	})
	for _, extent := range []string{"prefix", "partial"} {
		t.Run(extent, func(t *testing.T) {
			r := compared(t, func(in *logbundle.Input) { in.Log.Extent = extent }, nil)
			wantL := []Limitation{{Code: "different_selection_rules"}, {Code: "log_incomplete", RunRole: "failed", Extent: extent}}
			if !reflect.DeepEqual(r.Limitations, wantL) {
				t.Errorf("limitations %s", js(r.Limitations))
			}
			// Every failed line is included, but the extent is not complete.
			for _, o := range r.Observations.Baseline {
				if o.OtherSide.Search != "included_lines_only" {
					t.Errorf("baseline observation %s; want search included_lines_only", js(o))
				}
			}
			if r.Counts.Failed.Scope != "included_lines_only" {
				t.Errorf("failed counts scope %q", r.Counts.Failed.Scope)
			}
		})
	}
	// A cut log whose last received line reports an exit code: the code may
	// be a cut 137, so the observation is flagged.
	t.Run("cut last line", func(t *testing.T) {
		lines := append(failedLines()[:19], "##[error]Process completed with exit code 13")
		raw := bytes.TrimSuffix(stamped("2026-11-02", lines), []byte("\n"))
		r := compared(t, func(in *logbundle.Input) { in.Log = logOf(raw); in.Log.Extent = "prefix" }, nil)
		wantL := []Limitation{{Code: "different_selection_rules"}, {Code: "log_incomplete", RunRole: "failed", Extent: "prefix"},
			{Code: "line_may_be_cut", RunRole: "failed", Line: i64(20)}}
		if !reflect.DeepEqual(r.Limitations, wantL) {
			t.Errorf("limitations %s", js(r.Limitations))
		}
		complete := compared(t, func(in *logbundle.Input) { in.Log = logOf(raw) }, nil)
		for _, l := range complete.Limitations {
			if l.Code == "line_may_be_cut" {
				t.Errorf("a complete log's last line is flagged: %s", js(complete.Limitations))
			}
		}
	})
}

func TestComparePairingAndRedactionDiffer(t *testing.T) {
	t.Run("branch and job name", func(t *testing.T) {
		r := compared(t, nil, func(in *logbundle.SuccessInput) { in.Branch, in.JobName = "release", "unit" })
		want := []Limitation{{Code: "different_selection_rules"}, {Code: "pairing_differs", Fields: []string{"branch", "job_name"}}}
		if !reflect.DeepEqual(r.Limitations, want) {
			t.Errorf("limitations %s", js(r.Limitations))
		}
		if r.Metadata[5] != (Row{Field: "branch", Outcome: "different"}) || r.Metadata[11] != (Row{Field: "job_name", Outcome: "different"}) {
			t.Errorf("rows %s / %s", js(r.Metadata[5]), js(r.Metadata[11]))
		}
	})
	t.Run("redaction", func(t *testing.T) {
		failed, baseline := pairOf(t, nil, nil)
		edited := bytes.Replace(baseline, []byte(`"redaction":{"status":"applied","rules":"aftergreen.redaction.1"}`), []byte(`"redaction":{"status":"none"}`), 1)
		if bytes.Equal(edited, baseline) {
			t.Fatal("the redaction member was not found")
		}
		baseline = redigestSuccess(t, edited)
		r := mustCompare(t, failed, baseline)
		want := []Limitation{{Code: "different_selection_rules"}, {Code: "redaction_differs"}}
		if !reflect.DeepEqual(r.Limitations, want) {
			t.Errorf("limitations %s", js(r.Limitations))
		}
		if row := r.Metadata[20]; row != (Row{Field: "redaction", Failed: "applied", Baseline: "none", Outcome: "different"}) {
			t.Errorf("redaction row %s", js(row))
		}
	})
}

// redigestSuccess stores the evidence digest of an edited success artifact.
func redigestSuccess(t *testing.T, raw []byte) []byte {
	t.Helper()
	var doc map[string]json.RawMessage
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	var old string
	json.Unmarshal(doc["evidence_sha256"], &old)
	digest, r := bundle.DigestSuccessV0(raw)
	if !r.Accepted() {
		t.Fatalf("the edited artifact does not validate: %s at %s", r.Code, r.Pointer)
	}
	return bytes.Replace(raw, []byte(old), []byte(digest), 1)
}

func TestCompareTruncatesObservations(t *testing.T) {
	var lines []string
	for i := range 230 {
		lines = append(lines, fmt.Sprintf("Error: case %d", i))
	}
	r := compared(t, func(in *logbundle.Input) { in.Log = logOf(stamped("2026-11-02", lines)) }, nil)
	if len(r.Observations.Failed) != MaxListed || r.Counts.Failed.Observations != 230 {
		t.Fatalf("%d listed, %d counted", len(r.Observations.Failed), r.Counts.Failed.Observations)
	}
	last := r.Limitations[len(r.Limitations)-1]
	if last.Code != "observations_truncated" || last.RunRole != "failed" || *last.Total != 230 || *last.Listed != MaxListed {
		t.Errorf("limitations %s", js(r.Limitations))
	}
	if r.Observations.Failed[MaxListed-1].Citation.Start != int64(MaxListed) {
		t.Errorf("the listed observations are not the first %d: last cites %d", MaxListed, r.Observations.Failed[MaxListed-1].Citation.Start)
	}
}

// TestCompareMatchesAreBounded: against a baseline of 12 identical step
// headers, a failed step header cites the first 3 and counts all 12.
func TestCompareMatchesAreBounded(t *testing.T) {
	var lines []string
	for range 12 {
		lines = append(lines, "##[group]Run make test")
	}
	_, baseline := pairOf(t, nil, func(in *logbundle.SuccessInput) { in.Log = logOf(stamped("2026-11-01", lines)) })
	failed := buildFailed(t, failedInput(stamped("2026-11-02", []string{"##[group]Run make test", "make: *** [test] Error 2"})))
	r := mustCompare(t, failed, baseline)
	if len(r.Observations.Failed) != 1 {
		t.Fatalf("failed observations %s; want the one step header", js(r.Observations.Failed))
	}
	want := match("all_lines", "baseline.job_log", 1, 2, 3)
	want.MatchingTotal = 12
	if f := r.Observations.Failed[0]; f.Kind != "step_header" || !reflect.DeepEqual(f.OtherSide, want) {
		t.Errorf("observation %s; want other side %s", js(f), js(want))
	}
}

// TestResultHoldsNoInputText puts sentinels in every free-text field of both
// documents and in the logs, and checks that none reaches the result.
func TestResultHoldsNoInputText(t *testing.T) {
	text := func(in *logbundle.Input) {
		in.FullName = "Sentinelorg/sentinel-repo"
		in.WorkflowPath = ".github/workflows/sentinel.yml"
		in.Branch = "sentinel/branch"
		in.JobName = "SENTINEL job"
		in.JobLabels = []string{"sentinel-label"}
	}
	failed, baseline := pairOf(t, text, func(in *logbundle.SuccessInput) { text(&in.Input) })
	r := mustCompare(t, failed, baseline)
	enc, err := Encode(r)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(bytes.ToLower(enc), []byte("sentinel")) {
		t.Errorf("the result holds input text")
	}
	for _, s := range []string{"ECONNREFUSED", "ERESOLVE", "npm ci", "checkout@v4", "2.329.0"} {
		if bytes.Contains(enc, []byte(s)) {
			t.Errorf("the result holds log text %q", s)
		}
	}
}

func TestEncodeIsDeterministicAndBounded(t *testing.T) {
	failed, baseline := pairOf(t, nil, nil)
	a, _ := Encode(mustCompare(t, failed, baseline))
	b, _ := Encode(mustCompare(t, failed, baseline))
	if len(a) == 0 || !bytes.Equal(a, b) || !bytes.HasSuffix(a, []byte("}\n")) {
		t.Fatalf("encodings differ or are malformed (%d, %d bytes)", len(a), len(b))
	}
	// A near-worst case: 500 identical step-header lines that also hold four
	// other patterns, on both sides. Both selections keep them all, every
	// line gives 5 observations, and every listed observation cites 3
	// matching lines. Section 7's limits bound any result further.
	line := "##[group]Run echo '##[error]Process completed with exit code 1. timed out 1 failed'"
	var lines []string
	for range 500 {
		lines = append(lines, line)
	}
	f, bl := pairOf(t, func(in *logbundle.Input) { in.Log = logOf(stamped("2026-11-02", lines)) },
		func(in *logbundle.SuccessInput) { in.Log = logOf(stamped("2026-11-01", lines)) })
	r := mustCompare(t, f, bl)
	for _, side := range [][]Observation{r.Observations.Failed, r.Observations.Baseline} {
		if len(side) != MaxListed {
			t.Fatalf("%d observations listed; want %d", len(side), MaxListed)
		}
		for _, o := range side {
			if len(o.OtherSide.MatchingLines) != MaxMatches {
				t.Fatalf("observation %s cites %d matches", js(o.Citation), len(o.OtherSide.MatchingLines))
			}
		}
	}
	big, err := Encode(r)
	if err != nil || len(big) > MaxResultBytes {
		t.Fatalf("result %d bytes (%v); the limit is %d", len(big), err, MaxResultBytes)
	}
}

// tokenKey is shaped like a GitHub token and built at run time, so no
// token-like literal is stored.
var tokenKey = "ghp_" + strings.Repeat("a1b2c3", 6)

func TestVerify(t *testing.T) {
	failed, baseline := pairOf(t, nil, nil)
	good, err := Encode(mustCompare(t, failed, baseline))
	if err != nil {
		t.Fatal(err)
	}
	other, _ := Encode(compared(t, nil, func(in *logbundle.SuccessInput) { in.Branch = "release" }))
	var compact bytes.Buffer
	json.Compact(&compact, good)
	for _, tc := range []struct {
		name             string
		failed, baseline []byte
		result           []byte
		want             []Problem
	}{
		{"the result of these inputs", failed, baseline, good, nil},
		{"another pair's result", failed, baseline, other, []Problem{{Code: "result_mismatch", Pointer: "/baseline/evidence_sha256"}}},
		{"a changed count", failed, baseline, bytes.Replace(good, []byte(`"included_lines": 60`), []byte(`"included_lines": 61`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/logs/baseline/included_lines"}}},
		// A member name the result schema does not define is never echoed:
		// the pointer stops at the enclosing object, here the top level.
		{"an added unknown member", failed, baseline, bytes.Replace(good, []byte(`"status": "indeterminate",`), []byte(`"status": "indeterminate", "comparable": "yes",`), 1),
			[]Problem{{Code: "result_mismatch"}}},
		{"compact encoding", failed, baseline, compact.Bytes(), []Problem{{Code: "result_not_canonical"}}},
		{"an extra newline", failed, baseline, append(append([]byte{}, good...), '\n'), []Problem{{Code: "result_not_canonical"}}},
		{"bytes after the document", failed, baseline, append(append([]byte{}, good...), 'x'), []Problem{{Code: "result_invalid"}}},
		{"reordered members", failed, baseline, bytes.Replace(good, []byte("\"schema\": \"aftergreen.pair-comparison.v0\",\n  \"status\": \"indeterminate\","),
			[]byte("\"status\": \"indeterminate\",\n  \"schema\": \"aftergreen.pair-comparison.v0\","), 1), []Problem{{Code: "result_mismatch", Pointer: "/status"}}},
		{"an unsafe member name at the top", failed, baseline, bytes.Replace(good, []byte(`"status": "indeterminate",`), []byte("\"status\": \"indeterminate\", \"Comparable\u202e\": 1,"), 1),
			[]Problem{{Code: "result_mismatch"}}},
		{"an unsafe member name inside", failed, baseline, bytes.Replace(good, []byte(`"source_id": "baseline.job_log",`), []byte("\"source_id\": \"baseline.job_log\", \"x\u202e\": 1,"), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/logs/baseline"}}},
		{"a secret-named key at the top", failed, baseline, bytes.Replace(good, []byte(`"status": "indeterminate",`), []byte(`"status": "indeterminate", "secret_token_value": 1,`), 1),
			[]Problem{{Code: "result_mismatch"}}},
		{"a token-shaped key inside", failed, baseline, bytes.Replace(good, []byte(`"source_id": "baseline.job_log",`), []byte(`"source_id": "baseline.job_log", "`+tokenKey+`": 1,`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/logs/baseline"}}},
		{"a secret-named key in an observation", failed, baseline, bytes.Replace(good, []byte(`"kind": "step_header",`), []byte(`"kind": "step_header", "aws_secret_access_key": 1,`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/observations/failed/0"}}},
		{"a token-shaped key at the end", failed, baseline, bytes.Replace(good, []byte("\n}\n"), []byte(",\n  \""+tokenKey+"\": 1\n}\n"), 1),
			[]Problem{{Code: "result_mismatch"}}},
		{"a token-shaped key in a marker count", failed, baseline, bytes.Replace(good, []byte(`"gha_error": 1,`), []byte(`"gha_error": 1, "`+tokenKey+`": 1,`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/counts/failed/error_marker"}}},
		{"a token-shaped key in an omission count", failed, baseline, bytes.Replace(good, []byte(`"outside_selected_span": 40,`), []byte(`"outside_selected_span": 40, "`+tokenKey+`": 1,`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/logs/baseline/omitted_lines"}}},
		// A name the schema defines only for another kind of object is unknown
		// here.
		{"a schema name of another object", failed, baseline, bytes.Replace(good, []byte(`"source_id": "baseline.job_log",`), []byte(`"source_id": "baseline.job_log", "code": 1,`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/logs/baseline"}}},
		// A schema name keeps its precise pointer, even where this result has
		// no such member.
		{"a schema name the observation does not have", failed, baseline, bytes.Replace(good, []byte(`"kind": "step_header",`), []byte(`"kind": "step_header", "marker": "gha_error",`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/observations/failed/0/marker"}}},
		{"a schema name the failed document does not have", failed, baseline, bytes.Replace(good, []byte(`"schema": "aftergreen.bundle.v1",`), []byte(`"schema": "aftergreen.bundle.v1", "status": "provisional",`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/failed/status"}}},
		// Members keyed by a marker name or an omission reason keep precise
		// pointers too.
		{"a changed marker count", failed, baseline, bytes.Replace(good, []byte(`"gha_error": 1,`), []byte(`"gha_error": 2,`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/counts/failed/error_marker/gha_error"}}},
		{"a changed omission count", failed, baseline, bytes.Replace(good, []byte(`"outside_selected_span": 40,`), []byte(`"outside_selected_span": 41,`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/logs/baseline/omitted_lines/outside_selected_span"}}},
		// A missing member that is not the last: the pointer names the member
		// that took its position.
		{"a missing known member", failed, baseline, bytes.Replace(good, []byte("\"status\": \"indeterminate\",\n  "), nil, 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/failed"}}},
		{"a number written another way", failed, baseline, bytes.Replace(good, []byte(`"included_lines": 60`), []byte(`"included_lines": 6e1`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/logs/baseline/included_lines"}}},
		{"a repeated member", failed, baseline, bytes.Replace(good, []byte(`"status": "indeterminate",`), []byte(`"status": "indeterminate", "status": "indeterminate",`), 1),
			[]Problem{{Code: "result_mismatch", Pointer: "/status"}}},
		{"a string escape", failed, baseline, bytes.Replace(good, []byte(`"status": "indeterminate",`), []byte(`"status": "\u0069ndeterminate",`), 1),
			[]Problem{{Code: "result_not_canonical"}}},
		{"nested too deep", failed, baseline, []byte(strings.Repeat("[", 40) + strings.Repeat("]", 40)), []Problem{{Code: "result_invalid"}}},
		{"a megabyte of brackets", failed, baseline, bytes.Repeat([]byte("["), MaxResultBytes), []Problem{{Code: "result_invalid"}}},
		{"not JSON", failed, baseline, []byte("{"), []Problem{{Code: "result_invalid"}}},
		{"too large", failed, baseline, bytes.Repeat([]byte(" "), MaxResultBytes+1), []Problem{{Code: "result_too_large"}}},
		{"swapped inputs", baseline, failed, good, []Problem{{Code: "inputs_swapped"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := Verify(tc.failed, tc.baseline, tc.result); !reflect.DeepEqual(got, tc.want) {
				t.Errorf("problems %+v; want %+v", got, tc.want)
			}
		})
	}
}

func TestCompareSameCommit(t *testing.T) {
	r := compared(t, nil, func(in *logbundle.SuccessInput) { in.HeadSHA = shaFailed })
	if row := r.Metadata[6]; row != (Row{Field: "head_sha", Failed: shaFailed, Baseline: shaFailed, Outcome: "same"}) {
		t.Errorf("head_sha row %s", js(row))
	}
	if u := r.Unresolved[1]; u.Item != "checkout" || u.Failed.Status != "unresolved" || u.Baseline.Status != "unresolved" {
		t.Errorf("checkout %s", js(u))
	}
}

// TestRows checks rows directly, with values the producers never write.
func TestRows(t *testing.T) {
	base := func() *runDoc {
		var r runDoc
		r.Runner.OS, r.Runner.Arch, r.Runner.Labels = "Linux", "X64", []string{"a", "b"}
		r.Job.StartedAt, r.Job.CompletedAt = "2026-11-02T10:00:10Z", "2026-11-02T10:04:00Z"
		return &r
	}
	row := func(rs []Row, field string) Row {
		for _, r := range rs {
			if r.Field == field {
				return r
			}
		}
		t.Fatalf("no row %s", field)
		return Row{}
	}
	var d docCommon
	f, b := base(), base()
	rs := rows(f, b, &d, &d)
	if row(rs, "runner_os") != (Row{"runner_os", "Linux", "Linux", "same"}) || row(rs, "runner_labels") != (Row{Field: "runner_labels", Outcome: "same"}) {
		t.Errorf("rows %s", js(rs))
	}
	b.Runner.OS, b.Runner.Arch, b.Runner.Labels = "macOS", "unknown", []string{"b", "a"}
	rs = rows(f, b, &d, &d)
	if row(rs, "runner_os") != (Row{"runner_os", "Linux", "macOS", "different"}) || row(rs, "runner_arch") != (Row{"runner_arch", "X64", "unknown", "unknown"}) ||
		row(rs, "runner_labels") != (Row{Field: "runner_labels", Outcome: "different"}) {
		t.Errorf("rows %s", js(rs))
	}
	// A duration longer than time.Duration can hold.
	f.Job.StartedAt = "1700-01-01T00:00:00Z"
	want := time.Date(2026, 11, 2, 10, 4, 0, 0, time.UTC).Unix() - time.Date(1700, 1, 1, 0, 0, 0, 0, time.UTC).Unix()
	if got := row(rows(f, b, &d, &d), "job_duration_seconds"); got.Failed != want {
		t.Errorf("duration %v; want %d", got.Failed, want)
	}
}

// TestCompareComparedFieldsDiffer gives each side its own repository name,
// workflow and labels, with the same repository ID. The rows say different,
// pairing_differs lists them, and no name reaches the result.
func TestCompareComparedFieldsDiffer(t *testing.T) {
	failed, baseline := pairOf(t, func(in *logbundle.Input) {
		in.FullName, in.WorkflowPath, in.JobLabels = "Sentinelorg/sentinel-one", ".github/workflows/sentinel-one.yml", []string{"sentinel-a"}
	}, func(in *logbundle.SuccessInput) {
		in.FullName, in.WorkflowID, in.WorkflowPath, in.JobLabels = "Sentinelorg/sentinel-two", 78, ".github/workflows/sentinel-two.yml", []string{"sentinel-b"}
	})
	r := mustCompare(t, failed, baseline)
	for i, want := range map[int]Row{
		1:  {Field: "repository_full_name", Outcome: "different"},
		2:  {"workflow_id", int64(77), int64(78), "different"},
		3:  {Field: "workflow_path", Outcome: "different"},
		18: {Field: "runner_labels", Outcome: "different"},
	} {
		if !reflect.DeepEqual(r.Metadata[i], want) {
			t.Errorf("row %d %s; want %s", i, js(r.Metadata[i]), js(want))
		}
	}
	want := Limitation{Code: "pairing_differs", Fields: []string{"repository_full_name", "workflow_id", "workflow_path"}}
	if !reflect.DeepEqual(r.Limitations[len(r.Limitations)-1], want) {
		t.Errorf("limitations %s", js(r.Limitations))
	}
	enc, _ := Encode(r)
	if bytes.Contains(bytes.ToLower(enc), []byte("sentinel")) {
		t.Error("the result holds input text")
	}
}

// TestCompareFailedRerun: a failed attempt 2 with a reference to attempt 2,
// against a baseline attempt 1, is compared.
func TestCompareFailedRerun(t *testing.T) {
	r := compared(t, func(in *logbundle.Input) {
		in.RunAttempt, in.AttemptStartedAt = 2, "2026-11-02T11:00:05Z"
		in.JobStartedAt, in.JobCompletedAt = "2026-11-02T11:00:10Z", "2026-11-02T11:04:00Z"
	}, func(in *logbundle.SuccessInput) {
		in.Failed.RunAttempt, in.Failed.AttemptStartedAt = 2, "2026-11-02T11:00:05Z"
	})
	if row := r.Metadata[8]; row != (Row{"run_attempt", int64(2), int64(1), "different"}) {
		t.Errorf("run_attempt row %s", js(row))
	}
	if row := r.Metadata[9]; row != (Row{"attempt_started_at", "2026-11-02T11:00:05Z", "2026-11-01T09:00:03Z", "different"}) {
		t.Errorf("attempt_started_at row %s", js(row))
	}
}

// TestCompareNearMissesDoNotMatch: baseline lines that differ from failed
// lines only in a port number or an exit code do not match them.
func TestCompareNearMissesDoNotMatch(t *testing.T) {
	lines := baselineLines()
	lines[12] = "Error: connect ECONNREFUSED 127.0.0.1:5433"   // another port
	lines[13] = "##[error]Process completed with exit code 2." // another exit code
	lines[14] = "Error: Connect ECONNREFUSED 127.0.0.1:5432"   // another letter case
	lines[15] = "Error: connect ECONNREFUSED  127.0.0.1:5432"  // another spacing
	r := compared(t, nil, func(in *logbundle.SuccessInput) { in.Log = logOf(stamped("2026-11-01", lines)) })
	const bs = "baseline.job_log"
	var failedSeen int
	for _, o := range r.Observations.Failed {
		switch o.Citation.Start {
		case 11:
			failedSeen++
			if !reflect.DeepEqual(o.OtherSide, match("included_lines_only", bs, 11)) {
				t.Errorf("failed line 11 %s", js(o))
			}
		case 14:
			failedSeen++
			if o.OtherSide.MatchingTotal != 0 {
				t.Errorf("failed line 14 %s", js(o))
			}
		}
	}
	if failedSeen != 3 { // error_line at 11; gha_error and nonzero_exit at 14
		t.Errorf("%d failed observations on lines 11 and 14; want 3", failedSeen)
	}
	var seen int
	for _, o := range r.Observations.Baseline {
		if o.Citation.Start >= 13 && o.Citation.Start <= 16 {
			seen++
			if !reflect.DeepEqual(o.OtherSide, noMatch("all_lines")) {
				t.Errorf("baseline line %d %s", o.Citation.Start, js(o))
			}
		}
	}
	if seen != 5 { // error_line at 13, 15 and 16; gha_error and nonzero_exit at 14
		t.Errorf("%d baseline observations on lines 13-16; want 5", seen)
	}
}

func TestCompareBaselineTruncated(t *testing.T) {
	var lines []string
	for i := range 230 {
		lines = append(lines, fmt.Sprintf("##[group]Run step %d", i))
	}
	r := compared(t, nil, func(in *logbundle.SuccessInput) { in.Log = logOf(stamped("2026-11-01", lines)) })
	last := r.Limitations[len(r.Limitations)-1]
	if len(r.Observations.Baseline) != MaxListed || last.Code != "observations_truncated" || last.RunRole != "baseline" || *last.Total != 230 {
		t.Errorf("%d listed, limitations %s", len(r.Observations.Baseline), js(r.Limitations))
	}
}

// TestCompareOmissionCounts: omitted lines of the reasons the standard pair
// does not cover (line_too_long, redacted, line_limit) are counted, and
// a failed log that omits lines makes every baseline search
// included_lines_only.
func TestCompareOmissionCounts(t *testing.T) {
	lines := failedLines()
	lines[2] = "registry token ghp_" + strings.Repeat("A1", 18) // redacted inline
	lines[3] = "-----BEGIN OPENSSH PRIVATE KEY-----"
	lines[4] = "MIIE" + strings.Repeat("Q", 60)
	lines[5] = "-----END OPENSSH PRIVATE KEY-----"
	lines[6] = strings.Repeat("x", 2100) // over-long
	var many []string
	for i := range 700 {
		many = append(many, fmt.Sprintf("##[group]Run step %d", i))
	}
	r := compared(t, func(in *logbundle.Input) { in.Log = logOf(stamped("2026-11-02", lines)) },
		func(in *logbundle.SuccessInput) { in.Log = logOf(stamped("2026-11-01", many)) })
	fl := r.Logs.Failed
	if fl.OmittedLines["redacted"] != 3 || fl.OmittedLines["line_too_long"] != 1 || *fl.InlineRedactions != 1 || *fl.IncludedLines != 16 {
		t.Errorf("failed log %s", js(fl))
	}
	if bl := r.Logs.Baseline; bl.OmittedLines["line_limit"] != 200 || *bl.IncludedLines != 500 {
		t.Errorf("baseline log %s", js(bl))
	}
	for _, o := range r.Observations.Baseline {
		if o.OtherSide.Search != "included_lines_only" {
			t.Fatalf("baseline observation %s", js(o))
		}
	}
}

// TestCompareFailedOmitsAStepHeader: a failed step header outside every
// selected span is omitted, so the same baseline header finds no match, and
// the search says so.
func TestCompareFailedOmitsAStepHeader(t *testing.T) {
	lines := make([]string, 200)
	for i := range lines {
		lines[i] = fmt.Sprintf("output line %d", i+1)
	}
	lines[1] = "##[group]Run actions/checkout@v4"
	lines[49] = "##[group]Run npm ci" // 50: no failure after it until line 100's step
	lines[99] = "##[group]Run npm test"
	lines[189] = "Error: 3 tests failed"
	r := compared(t, func(in *logbundle.Input) { in.Log = logOf(stamped("2026-11-02", lines)) }, nil)
	var npmCI *Observation
	for i, o := range r.Observations.Baseline {
		if o.Citation.Start == 6 {
			npmCI = &r.Observations.Baseline[i]
		}
	}
	if npmCI == nil || !reflect.DeepEqual(npmCI.OtherSide, noMatch("included_lines_only")) {
		t.Errorf("baseline step header at line 6: %+v", npmCI)
	}
	if r.Logs.Failed.OmittedLines["outside_selected_span"] == 0 {
		t.Errorf("failed log %s; want omitted lines", js(r.Logs.Failed))
	}
}

// TestCompareCheckoutSlots edits the failed bundle's checkout reason, and
// checks that each side's value lands in its own slot.
func TestCompareCheckoutSlots(t *testing.T) {
	failed, baseline := pairOf(t, nil, nil)
	edited := bytes.Replace(failed, []byte(`"checkout":{"status":"unresolved","reason":"workflow_not_collected"`),
		[]byte(`"checkout":{"status":"unresolved","reason":"dynamic_ref"`), 1)
	if bytes.Equal(edited, failed) {
		t.Fatal("the checkout member was not found")
	}
	r := mustCompare(t, redigestV1(t, edited), baseline)
	u := r.Unresolved[1]
	if u.Failed.Reason != "dynamic_ref" || u.Baseline.Reason != "workflow_not_collected" {
		t.Errorf("checkout %s", js(u))
	}
}

func redigestV1(t *testing.T, raw []byte) []byte {
	t.Helper()
	var doc map[string]json.RawMessage
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	var old string
	json.Unmarshal(doc["evidence_sha256"], &old)
	digest, r := bundle.DigestV1(raw)
	if !r.Accepted() {
		t.Fatalf("the edited bundle does not validate: %s at %s", r.Code, r.Pointer)
	}
	return bytes.Replace(raw, []byte(old), []byte(digest), 1)
}

// TestCompareFlagsACutLineCitedByTheBaseline: the failed log is cut and has
// more than 200 observations, so its last line is not among those listed;
// a baseline observation that cites it as a match still flags it.
func TestCompareFlagsACutLineCitedByTheBaseline(t *testing.T) {
	var lines []string
	for i := range 230 {
		lines = append(lines, fmt.Sprintf("Error: case %d", i))
	}
	lines = append(lines, "##[group]Run npm ci") // 231: the baseline's line 6
	raw := bytes.TrimSuffix(stamped("2026-11-02", lines), []byte("\n"))
	r := compared(t, func(in *logbundle.Input) { in.Log = logOf(raw); in.Log.Extent = "prefix" }, nil)
	var cited bool
	for _, o := range r.Observations.Baseline {
		for _, m := range o.OtherSide.MatchingLines {
			cited = cited || m.Start == 231
		}
	}
	if !cited {
		t.Fatalf("no baseline observation cites failed line 231")
	}
	want := Limitation{Code: "line_may_be_cut", RunRole: "failed", Line: i64(231)}
	found := false
	for _, l := range r.Limitations {
		found = found || reflect.DeepEqual(l, want)
	}
	if !found {
		t.Errorf("limitations %s; want %s", js(r.Limitations), js(want))
	}
}
