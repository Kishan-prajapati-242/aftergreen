// Package pair compares one failed bundle v1 with one success artifact v0
// that was captured as its baseline (contracts/pair-comparison-v0.md). A
// result lists mechanical differences side by side, the observations of
// fixed patterns in each side's included log lines, and what neither
// document establishes. It is always indeterminate: it never says that the
// runs are comparable or what caused the failure. Computing it involves no
// network and no model.
package pair

import (
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"aftergreen/collector/markers"
	"aftergreen/contracts/bundle"
)

// Schema is the result contract's version string.
const Schema = "aftergreen.pair-comparison.v0"

// Limits of section 5 and section 7.
const (
	MaxListed      = 200     // observations listed per side
	MaxMatches     = 3       // matching lines cited per observation
	MaxResultBytes = 1 << 20 // the largest result Verify reads
)

// Reasons are the omission reasons of bundle v1 and success v0, in contract
// order.
var Reasons = []string{"outside_selected_span", "line_too_long", "line_limit", "redacted"}

// Result is a pair comparison (section 2).
type Result struct {
	Schema       string               `json:"schema"`
	Status       string               `json:"status"`
	Failed       Document             `json:"failed"`
	Baseline     Document             `json:"baseline"`
	Reference    []Check              `json:"reference"`
	Metadata     []Row                `json:"metadata"`
	Logs         Sides[LogFacts]      `json:"logs"`
	Observations Sides[[]Observation] `json:"observations"`
	Counts       Sides[Counts]        `json:"counts"`
	Unresolved   []Unresolved         `json:"unresolved"`
	Limitations  []Limitation         `json:"limitations"`
}

// Document identifies one validated input.
type Document struct {
	Schema         string `json:"schema"`
	EvidenceSHA256 string `json:"evidence_sha256"`
	EvidenceClass  string `json:"evidence_class"`
	Status         string `json:"status,omitempty"` // the baseline's: provisional
}

// Check is one check of the baseline's failed_reference.
type Check struct {
	Field  string `json:"field"`
	Result string `json:"result"`
}

// Row is one metadata row (section 3). Failed and Baseline are absent for a
// field that is only compared.
type Row struct {
	Field    string `json:"field"`
	Failed   any    `json:"failed,omitempty"`
	Baseline any    `json:"baseline,omitempty"`
	Outcome  string `json:"outcome"`
}

// Sides holds one value for each side.
type Sides[T any] struct {
	Failed   T `json:"failed"`
	Baseline T `json:"baseline"`
}

// LogFacts are a job log's facts (section 4). The pointer fields are set
// when the log is present, MissingReason when it is missing.
type LogFacts struct {
	SourceID         string           `json:"source_id"`
	Status           string           `json:"status"`
	MissingReason    string           `json:"missing_reason,omitempty"`
	Extent           string           `json:"extent,omitempty"`
	ReceivedBytes    *int64           `json:"received_bytes,omitempty"`
	ReceivedSHA256   string           `json:"received_sha256,omitempty"`
	LineCount        *int64           `json:"line_count,omitempty"`
	IncludedLines    *int             `json:"included_lines,omitempty"`
	OmittedLines     map[string]int64 `json:"omitted_lines,omitempty"`
	OmittedRanges    *int             `json:"omitted_ranges,omitempty"`
	InlineRedactions *int             `json:"inline_redactions,omitempty"`
}

// Citation cites lines of a source by original line number.
type Citation struct {
	SourceID string `json:"source_id"`
	Start    int64  `json:"start"`
	End      int64  `json:"end"`
}

// Observation says that a pattern matched an included line, and which
// included lines of the other side have an equal body (section 5).
type Observation struct {
	Kind      string    `json:"kind"`
	Marker    string    `json:"marker,omitempty"`
	ExitCode  *int64    `json:"exit_code,omitempty"`
	Citation  Citation  `json:"citation"`
	OtherSide OtherSide `json:"other_side"`
}

// OtherSide reports the other log's included lines with an equal body.
type OtherSide struct {
	Search        string     `json:"search"`
	MatchingLines []Citation `json:"matching_lines"`
	MatchingTotal int        `json:"matching_total"`
}

// Counts are over all included lines of one side.
type Counts struct {
	Scope        string         `json:"scope"`
	ErrorMarker  map[string]int `json:"error_marker"`
	NonzeroExit  int            `json:"nonzero_exit"`
	StepHeader   int            `json:"step_header"`
	Observations int            `json:"observations"`
}

// Unresolved is one item of section 6; the fields an item does not use are
// empty.
type Unresolved struct {
	Item                 string `json:"item"`
	Status               string `json:"status,omitempty"`
	JobsListed           *int64 `json:"jobs_listed,omitempty"`
	JobsCompleted        *int64 `json:"jobs_completed,omitempty"`
	LatestJobCompletedAt string `json:"latest_job_completed_at,omitempty"`
	RunUpdatedAt         string `json:"run_updated_at,omitempty"`
	Failed               *State `json:"failed,omitempty"`
	Baseline             *State `json:"baseline,omitempty"`
	RunRole              string `json:"run_role,omitempty"`
	Kind                 string `json:"kind,omitempty"`
	MissingReason        string `json:"missing_reason,omitempty"`
}

// State is a checkout or matrix status, with its reason when unresolved.
type State struct {
	Status string `json:"status"`
	Reason string `json:"reason,omitempty"`
}

// Limitation is one entry of section 6.
type Limitation struct {
	Code    string   `json:"code"`
	RunRole string   `json:"run_role,omitempty"`
	Extent  string   `json:"extent,omitempty"`
	Line    *int64   `json:"line,omitempty"`
	Fields  []string `json:"fields,omitempty"`
	Total   *int     `json:"total,omitempty"`
	Listed  *int     `json:"listed,omitempty"`
}

// Refusal reports inputs that are not compared (section 1). It holds fixed
// names only.
type Refusal struct {
	Code          string
	ValidatorCode string
	Fields        []string
}

func (r *Refusal) Error() string { return "the inputs are not compared: " + r.Code }

// RefusalDocument is a refusal as the command prints it.
type RefusalDocument struct {
	Schema        string   `json:"schema"`
	Compared      bool     `json:"compared"`
	Code          string   `json:"code"`
	ValidatorCode string   `json:"validator_code,omitempty"`
	Fields        []string `json:"fields,omitempty"`
}

// Document returns the refusal as the command prints it.
func (r *Refusal) Document() RefusalDocument {
	return RefusalDocument{Schema: Schema, Code: r.Code, ValidatorCode: r.ValidatorCode, Fields: r.Fields}
}

// Problem is one verification problem (section 8).
type Problem struct {
	Code    string `json:"code"`
	Pointer string `json:"pointer,omitempty"`
}

// The decoded inputs. encoding/json is used only after a validator has
// accepted the bytes.
type runDoc struct {
	Repository struct {
		ID       int64  `json:"id"`
		FullName string `json:"full_name"`
	} `json:"repository"`
	Workflow struct {
		ID   int64  `json:"id"`
		Path string `json:"path"`
	} `json:"workflow"`
	RunID            int64  `json:"run_id"`
	RunAttempt       int64  `json:"run_attempt"`
	AttemptStartedAt string `json:"attempt_started_at"`
	Event            string `json:"event"`
	Branch           string `json:"branch"`
	HeadSHA          string `json:"head_sha"`
	Job              struct {
		ID          int64  `json:"id"`
		Name        string `json:"name"`
		Conclusion  string `json:"conclusion"`
		StartedAt   string `json:"started_at"`
		CompletedAt string `json:"completed_at"`
	} `json:"job"`
	Checkout State `json:"checkout"`
	Matrix   State `json:"matrix"`
	Runner   struct {
		OS     string   `json:"os"`
		Arch   string   `json:"arch"`
		Labels []string `json:"labels"`
	} `json:"runner"`
}

type sourceDoc struct {
	ID             string `json:"id"`
	Kind           string `json:"kind"`
	Status         string `json:"status"`
	MissingReason  string `json:"missing_reason"`
	Extent         string `json:"extent"`
	ReceivedBytes  int64  `json:"received_bytes"`
	ReceivedSHA256 string `json:"received_sha256"`
	LineCount      int64  `json:"line_count"`
	Redactions     int    `json:"redactions"`
	Lines          []struct {
		N    int64  `json:"n"`
		Text string `json:"text"`
	} `json:"lines"`
	Omitted []struct {
		Start  int64  `json:"start"`
		End    int64  `json:"end"`
		Reason string `json:"reason"`
	} `json:"omitted"`
}

type docCommon struct {
	EvidenceClass string `json:"evidence_class"`
	Redaction     struct {
		Status string `json:"status"`
	} `json:"redaction"`
	Sources []sourceDoc `json:"sources"`
}

type bundleDoc struct {
	docCommon
	Runs []runDoc `json:"runs"`
}

type successDoc struct {
	docCommon
	FailedReference struct {
		RepositoryID     int64  `json:"repository_id"`
		RunID            int64  `json:"run_id"`
		RunAttempt       int64  `json:"run_attempt"`
		JobID            int64  `json:"job_id"`
		AttemptStartedAt string `json:"attempt_started_at"`
	} `json:"failed_reference"`
	Run           runDoc `json:"run"`
	RunCompletion struct {
		JobsListed           int64  `json:"jobs_listed"`
		JobsCompleted        int64  `json:"jobs_completed"`
		LatestJobCompletedAt string `json:"latest_job_completed_at"`
		RunUpdatedAt         string `json:"run_updated_at"`
	} `json:"run_completion"`
}

// Compare returns the comparison of the failed bundle and the baseline, or a
// *Refusal when the inputs are not compared (section 1).
func Compare(failedRaw, baselineRaw []byte) (*Result, error) {
	vf, vb := bundle.ValidateV1(failedRaw), bundle.ValidateSuccessV0(baselineRaw)
	failedIsSuccess := !vf.Accepted() && bundle.ValidateSuccessV0(failedRaw).Accepted()
	baselineIsBundle := !vb.Accepted() && bundle.ValidateV1(baselineRaw).Accepted()
	switch {
	case failedIsSuccess && baselineIsBundle:
		return nil, &Refusal{Code: "inputs_swapped"}
	case failedIsSuccess:
		return nil, &Refusal{Code: "failed_is_success_artifact"}
	case !vf.Accepted():
		return nil, &Refusal{Code: "failed_invalid", ValidatorCode: vf.Code}
	case baselineIsBundle:
		return nil, &Refusal{Code: "baseline_is_bundle"}
	case !vb.Accepted():
		return nil, &Refusal{Code: "baseline_invalid", ValidatorCode: vb.Code}
	}
	var f bundleDoc
	var b successDoc
	if err := json.Unmarshal(failedRaw, &f); err != nil {
		return nil, fmt.Errorf("decoding an accepted bundle: %w", err) // unreachable
	}
	if err := json.Unmarshal(baselineRaw, &b); err != nil {
		return nil, fmt.Errorf("decoding an accepted success artifact: %w", err) // unreachable
	}
	fr, ref := &f.Runs[0], b.FailedReference
	var mismatch []string
	for _, c := range []struct {
		field string
		ok    bool
	}{
		{"repository_id", ref.RepositoryID == fr.Repository.ID},
		{"run_id", ref.RunID == fr.RunID},
		{"run_attempt", ref.RunAttempt == fr.RunAttempt},
		{"job_id", ref.JobID == fr.Job.ID},
		{"attempt_started_at", ref.AttemptStartedAt == fr.AttemptStartedAt},
	} {
		if !c.ok {
			mismatch = append(mismatch, c.field)
		}
	}
	if len(mismatch) > 0 {
		return nil, &Refusal{Code: "reference_mismatch", Fields: mismatch}
	}
	if b.Run.Job.ID == fr.Job.ID {
		return nil, &Refusal{Code: "job_id_repeated"} // one job cannot belong to two runs
	}

	r := &Result{
		Schema:   Schema,
		Status:   "indeterminate",
		Failed:   Document{Schema: bundle.SchemaVersionV1, EvidenceSHA256: vf.EvidenceSHA256, EvidenceClass: f.EvidenceClass},
		Baseline: Document{Schema: bundle.SchemaVersionSuccessV0, EvidenceSHA256: vb.EvidenceSHA256, EvidenceClass: b.EvidenceClass, Status: "provisional"},
		Reference: []Check{{"repository_id", "match"}, {"run_id", "match"}, {"run_attempt", "match"}, {"job_id", "match"},
			{"attempt_started_at", "match"}, {"created_at", "not_checkable"}},
	}
	r.Metadata = rows(fr, &b.Run, &f.docCommon, &b.docCommon)

	fl, bl := jobLog(f.Sources), jobLog(b.Sources)
	r.Logs = Sides[LogFacts]{Failed: facts(fl), Baseline: facts(bl)}
	fIndex, bIndex := bodies(fl), bodies(bl)
	var fTotal, bTotal int
	r.Observations.Failed, r.Counts.Failed, fTotal = observe(fl, bIndex, search(bl), bl.ID)
	r.Observations.Baseline, r.Counts.Baseline, bTotal = observe(bl, fIndex, search(fl), fl.ID)
	r.Counts.Failed.Scope, r.Counts.Baseline.Scope = search(fl), search(bl)

	rc := b.RunCompletion
	r.Unresolved = []Unresolved{
		{Item: "whole_run_completion", Status: "unresolved", JobsListed: &rc.JobsListed, JobsCompleted: &rc.JobsCompleted,
			LatestJobCompletedAt: rc.LatestJobCompletedAt, RunUpdatedAt: rc.RunUpdatedAt},
		{Item: "checkout", Failed: state(fr.Checkout), Baseline: state(b.Run.Checkout)},
		{Item: "matrix", Failed: state(fr.Matrix), Baseline: state(b.Run.Matrix)},
		{Item: "commit_ancestry", Status: "unresolved"},
	}
	for _, side := range []struct {
		role    string
		sources []sourceDoc
	}{{"failed", f.Sources}, {"baseline", b.Sources}} {
		for _, s := range side.sources { // already in id order: the validators require it
			if s.Status == "missing" {
				r.Unresolved = append(r.Unresolved, Unresolved{Item: "source_missing", RunRole: side.role, Kind: s.Kind, MissingReason: s.MissingReason})
			}
		}
	}

	r.Limitations = []Limitation{{Code: "different_selection_rules"}}
	switch {
	case fl.Status == "missing":
		r.Limitations = append(r.Limitations, Limitation{Code: "log_missing", RunRole: "failed"})
	case fl.Extent != "complete":
		r.Limitations = append(r.Limitations, Limitation{Code: "log_incomplete", RunRole: "failed", Extent: fl.Extent})
		if citesLine(r.Observations.Failed, r.Observations.Baseline, fl.LineCount) {
			r.Limitations = append(r.Limitations, Limitation{Code: "line_may_be_cut", RunRole: "failed", Line: ptr(fl.LineCount)})
		}
	}
	if f.Redaction.Status != b.Redaction.Status {
		r.Limitations = append(r.Limitations, Limitation{Code: "redaction_differs"})
	}
	var pairing []string
	for _, row := range r.Metadata {
		switch row.Field {
		case "repository_full_name", "workflow_id", "workflow_path", "event", "branch", "job_name":
			if row.Outcome == "different" {
				pairing = append(pairing, row.Field)
			}
		}
	}
	if len(pairing) > 0 {
		r.Limitations = append(r.Limitations, Limitation{Code: "pairing_differs", Fields: pairing})
	}
	for _, t := range []struct {
		role  string
		total int
	}{{"failed", fTotal}, {"baseline", bTotal}} {
		if t.total > MaxListed {
			r.Limitations = append(r.Limitations, Limitation{Code: "observations_truncated", RunRole: t.role, Total: ptr(t.total), Listed: ptr(MaxListed)})
		}
	}
	return r, nil
}

func ptr[T any](v T) *T { return &v }

// citesLine reports whether the failed log's line n is cited: by a listed
// failed observation, or as a matching line of a listed baseline observation.
func citesLine(failed, baseline []Observation, n int64) bool {
	for _, o := range failed {
		if o.Citation.Start == n {
			return true
		}
	}
	for _, o := range baseline {
		for _, m := range o.OtherSide.MatchingLines {
			if m.Start == n {
				return true
			}
		}
	}
	return false
}

// rows gives the metadata rows of section 3, in table order.
func rows(f, b *runDoc, fd, bd *docCommon) []Row {
	var out []Row
	value := func(field string, fv, bv any) {
		o := "different"
		if fv == bv {
			o = "same"
		}
		out = append(out, Row{Field: field, Failed: fv, Baseline: bv, Outcome: o})
	}
	// known is value for a field whose value can be "unknown": then the
	// outcome is unknown, not same.
	known := func(field, fv, bv string) {
		if fv == "unknown" || bv == "unknown" {
			out = append(out, Row{Field: field, Failed: fv, Baseline: bv, Outcome: "unknown"})
			return
		}
		value(field, fv, bv)
	}
	compared := func(field string, same bool) {
		o := "different"
		if same {
			o = "same"
		}
		out = append(out, Row{Field: field, Outcome: o})
	}
	value("repository_id", f.Repository.ID, b.Repository.ID)
	compared("repository_full_name", f.Repository.FullName == b.Repository.FullName)
	value("workflow_id", f.Workflow.ID, b.Workflow.ID)
	compared("workflow_path", f.Workflow.Path == b.Workflow.Path)
	value("event", f.Event, b.Event)
	compared("branch", f.Branch == b.Branch)
	value("head_sha", f.HeadSHA, b.HeadSHA)
	value("run_id", f.RunID, b.RunID)
	value("run_attempt", f.RunAttempt, b.RunAttempt)
	value("attempt_started_at", f.AttemptStartedAt, b.AttemptStartedAt)
	value("job_id", f.Job.ID, b.Job.ID)
	compared("job_name", f.Job.Name == b.Job.Name)
	value("job_conclusion", f.Job.Conclusion, b.Job.Conclusion)
	value("job_started_at", f.Job.StartedAt, b.Job.StartedAt)
	value("job_completed_at", f.Job.CompletedAt, b.Job.CompletedAt)
	value("job_duration_seconds", seconds(f.Job.StartedAt, f.Job.CompletedAt), seconds(b.Job.StartedAt, b.Job.CompletedAt))
	known("runner_os", f.Runner.OS, b.Runner.OS)
	known("runner_arch", f.Runner.Arch, b.Runner.Arch)
	compared("runner_labels", slices.Equal(f.Runner.Labels, b.Runner.Labels))
	value("evidence_class", fd.EvidenceClass, bd.EvidenceClass)
	value("redaction", fd.Redaction.Status, bd.Redaction.Status)
	return out
}

// seconds is the whole seconds from one validated timestamp to another.
func seconds(from, to string) int64 {
	a, errA := time.Parse(time.RFC3339, from)
	b, errB := time.Parse(time.RFC3339, to)
	if errA != nil || errB != nil {
		return 0 // unreachable: the validators accept only this timestamp form
	}
	return b.Unix() - a.Unix() // not Sub, which saturates past about 292 years
}

func state(s State) *State {
	if s.Status != "unresolved" {
		return &State{Status: s.Status}
	}
	return &State{Status: s.Status, Reason: s.Reason}
}

func jobLog(sources []sourceDoc) *sourceDoc {
	for i := range sources {
		if sources[i].Kind == "job_log" {
			return &sources[i]
		}
	}
	return &sourceDoc{} // unreachable: both validators require exactly one
}

func facts(s *sourceDoc) LogFacts {
	lf := LogFacts{SourceID: s.ID, Status: s.Status}
	if s.Status != "present" {
		lf.MissingReason = s.MissingReason
		return lf
	}
	omitted := map[string]int64{}
	for _, r := range Reasons {
		omitted[r] = 0
	}
	for _, o := range s.Omitted {
		omitted[o.Reason] += o.End - o.Start + 1
	}
	lf.Extent, lf.ReceivedBytes, lf.ReceivedSHA256, lf.LineCount = s.Extent, ptr(s.ReceivedBytes), s.ReceivedSHA256, ptr(s.LineCount)
	lf.IncludedLines, lf.OmittedLines, lf.OmittedRanges, lf.InlineRedactions = ptr(len(s.Lines)), omitted, ptr(len(s.Omitted)), ptr(s.Redactions)
	return lf
}

// search is the scope of a search in log s (section 5).
func search(s *sourceDoc) string {
	switch {
	case s.Status != "present":
		return "log_missing"
	case s.Extent == "complete" && len(s.Omitted) == 0:
		return "all_lines"
	}
	return "included_lines_only"
}

// bodies maps each included line's body to its line numbers, ascending.
func bodies(s *sourceDoc) map[string][]int64 {
	idx := map[string][]int64{}
	for _, l := range s.Lines {
		b := markers.Body(l.Text)
		idx[b] = append(idx[b], l.N)
	}
	return idx
}

// observe matches the patterns on log s's included lines, in contract
// order, and finds each observed line's body among the other log's included
// lines. It returns the first MaxListed observations, the counts, and the
// number of observations.
func observe(s *sourceDoc, other map[string][]int64, scope, otherID string) ([]Observation, Counts, int) {
	c := Counts{ErrorMarker: map[string]int{}}
	for _, m := range markers.Names {
		c.ErrorMarker[m] = 0
	}
	out := []Observation{}
	total := 0
	for _, l := range s.Lines {
		body := markers.Body(l.Text)
		cite := Citation{SourceID: s.ID, Start: l.N, End: l.N}
		var obs []Observation
		for _, m := range markers.ErrorMarkers(body) {
			c.ErrorMarker[m]++
			obs = append(obs, Observation{Kind: "error_marker", Marker: m, Citation: cite})
		}
		if code, ok := markers.ExitCode(body); ok {
			c.NonzeroExit++
			obs = append(obs, Observation{Kind: "nonzero_exit", ExitCode: ptr(code), Citation: cite})
		}
		if markers.StepHeader(body) {
			c.StepHeader++
			obs = append(obs, Observation{Kind: "step_header", Citation: cite})
		}
		if len(obs) == 0 {
			continue
		}
		side := OtherSide{Search: scope, MatchingLines: []Citation{}}
		if scope != "log_missing" {
			lines := other[body]
			side.MatchingTotal = len(lines)
			for _, n := range lines[:min(len(lines), MaxMatches)] {
				side.MatchingLines = append(side.MatchingLines, Citation{SourceID: otherID, Start: n, End: n})
			}
		}
		for _, o := range obs {
			total++
			if len(out) < MaxListed {
				o.OtherSide = side
				out = append(out, o)
			}
		}
	}
	c.Observations = total
	return out, c, total
}

// Encode returns the canonical encoding of r (section 7).
func Encode(r *Result) ([]byte, error) {
	b, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}
