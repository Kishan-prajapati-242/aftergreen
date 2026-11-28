package source

import (
	"aftergreen/collector/github"
	"aftergreen/collector/pair"
)

// The command's summary (section 7) keeps no source text: no path, name,
// job, step, key or value. Every string in it is a fixed name, a code, a SHA
// or a digest.

type ArtifactFacts struct {
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
}

type SideFacts struct {
	EvidenceSHA256 string `json:"evidence_sha256"`
	HeadSHA        string `json:"head_sha"`
	TreeSHA        string `json:"tree_sha,omitempty"`
}

type FileFacts struct {
	Role      string `json:"role"`
	Side      string `json:"side"`
	Status    string `json:"status"`
	Reason    string `json:"reason,omitempty"`
	At        int    `json:"at,omitempty"`
	Mode      string `json:"mode,omitempty"`
	BlobSHA   string `json:"blob_sha,omitempty"`
	Bytes     *int64 `json:"bytes,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	Text      string `json:"text,omitempty"`
	LineCount *int   `json:"line_count,omitempty"`
	BOM       bool   `json:"bom,omitempty"`
}

type WorkflowFacts struct {
	Status       string         `json:"status"`
	Reason       string         `json:"reason,omitempty"`
	SameBytes    *bool          `json:"same_bytes,omitempty"`
	Structure    *Sides[string] `json:"structure,omitempty"`
	ChangedLines *Sides[int]    `json:"changed_lines,omitempty"`
	HunksTotal   *int           `json:"hunks_total,omitempty"`
	StepsTouched *int           `json:"steps_touched,omitempty"`
}

type DepFacts struct {
	Status          string                 `json:"status"`
	Reason          string                 `json:"reason,omitempty"`
	SameBytes       *bool                  `json:"same_bytes,omitempty"`
	LockfileVersion *Sides[int]            `json:"lockfile_version,omitempty"`
	Notes           *Sides[map[string]int] `json:"notes,omitempty"`
	Totals          *Totals                `json:"totals,omitempty"`
}

type Summary struct {
	Schema        string            `json:"schema"`
	Outcome       string            `json:"outcome"` // complete, incomplete, refused or stopped
	Code          string            `json:"code,omitempty"`
	ValidatorCode string            `json:"validator_code,omitempty"`
	Fields        []string          `json:"fields,omitempty"`
	Basis         string            `json:"basis,omitempty"`
	Statements    []string          `json:"statements,omitempty"`
	Stop          *StopDoc          `json:"stop,omitempty"`
	Artifact      *ArtifactFacts    `json:"artifact,omitempty"`
	Failed        *SideFacts        `json:"failed,omitempty"`
	Baseline      *SideFacts        `json:"baseline,omitempty"`
	Files         []FileFacts       `json:"files,omitempty"`
	Workflow      *WorkflowFacts    `json:"workflow,omitempty"`
	Manifest      *DepFacts         `json:"manifest,omitempty"`
	Lockfile      *DepFacts         `json:"lockfile,omitempty"`
	Requests      int               `json:"requests"`
	Allowance     *github.Allowance `json:"allowance,omitempty"`
}

// Summarize describes a written supplement.
func Summarize(a *Artifact, raw []byte, f *github.SourceFetch) *Summary {
	s := &Summary{Schema: SummarySchema, Outcome: a.Outcome, Basis: a.Basis, Statements: a.Statements, Stop: a.Stop,
		Artifact: &ArtifactFacts{SHA256: sha256Hex(raw), Bytes: int64(len(raw))},
		Failed:   &SideFacts{a.Failed.EvidenceSHA256, a.Failed.HeadSHA, a.Failed.TreeSHA},
		Baseline: &SideFacts{a.Baseline.EvidenceSHA256, a.Baseline.HeadSHA, a.Baseline.TreeSHA},
		Requests: len(f.Requests), Allowance: f.Allowance}
	for _, d := range a.Files {
		s.Files = append(s.Files, FileFacts{d.Role, d.Side, d.Status, d.Reason, d.At, d.Mode, d.BlobSHA, d.Bytes, d.SHA256, d.Text, d.LineCount, d.BOM})
	}
	switch w := a.Workflow.(type) {
	case *NotCompared:
		s.Workflow = &WorkflowFacts{Status: w.Status, Reason: w.Reason}
	case *WorkflowDoc:
		s.Workflow = &WorkflowFacts{Status: w.Status, SameBytes: &w.SameBytes, Structure: &w.Structure, ChangedLines: &w.ChangedLines, HunksTotal: &w.HunksTotal, StepsTouched: &w.StepsTouched}
	}
	switch m := a.Manifest.(type) {
	case *NotCompared:
		s.Manifest = &DepFacts{Status: m.Status, Reason: m.Reason}
	case *ManifestDoc:
		s.Manifest = &DepFacts{Status: m.Status, SameBytes: &m.SameBytes, Notes: &m.Notes, Totals: &m.Totals}
	}
	switch l := a.Lockfile.(type) {
	case *NotCompared:
		s.Lockfile = &DepFacts{Status: l.Status, Reason: l.Reason}
	case *LockfileDoc:
		s.Lockfile = &DepFacts{Status: l.Status, SameBytes: &l.SameBytes, LockfileVersion: &l.LockfileVersion, Notes: &l.Notes, Totals: &l.Totals}
	}
	return s
}

// Refused describes inputs that are not supplemented.
func Refused(r *pair.Refusal) *Summary {
	return &Summary{Schema: SummarySchema, Outcome: "refused", Code: r.Code, ValidatorCode: r.ValidatorCode, Fields: r.Fields}
}

// TooLarge describes a supplement that would exceed MaxArtifactBytes, so
// nothing was written.
func TooLarge(f *github.SourceFetch) *Summary {
	s := Stopped(f)
	s.Code, s.Stop = "artifact_too_large", &StopDoc{Stage: "write", Code: "artifact_too_large"}
	return s
}

// Stopped describes requests after which nothing is written.
func Stopped(f *github.SourceFetch) *Summary {
	s := &Summary{Schema: SummarySchema, Outcome: "stopped", Requests: len(f.Requests), Allowance: f.Allowance}
	if f.Stop != nil {
		s.Code = f.Stop.Code
		s.Stop = &StopDoc{Stage: f.Stop.Stage, Code: f.Stop.Code, HTTPStatus: f.Stop.HTTPStatus}
	}
	return s
}
