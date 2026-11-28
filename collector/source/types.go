// Package source builds a source context supplement
// (contracts/source-context-v0.md): the workflow file and, when asked, one npm
// manifest and lockfile, read at each run's head commit, with line-cited
// differences from the baseline to the failed run. The files are run-head
// source context, never job-checkout evidence, and no difference is called a
// cause. The fetched bytes stay in memory; only selected, redacted text is
// kept.
package source

import (
	"encoding/json"
	"errors"
)

// Schema and SummarySchema are the version strings of the supplement and of
// the command's summary.
const (
	Schema        = "aftergreen.source-context.v0"
	SummarySchema = "aftergreen.source-context-summary.v0"
	Basis         = "run_head_sha"
)

// MaxArtifactBytes is the largest supplement (section 6).
const MaxArtifactBytes = 2 << 20

// Statements are section 8's fixed statements, in order.
var Statements = []string{
	"These files were read at each run's head commit (head_sha, run metadata). A run's head SHA does not prove what its job checked out; nothing here is job-checkout evidence.",
	"A difference is a fact to investigate. Nothing here says that a difference caused the failure or that the two runs are comparable.",
	"Kept text was cleaned and redacted with aftergreen.redaction.1. Redaction is rule-based and cannot guarantee that the text is free of secrets.",
}

// The listing limits of section 4.5, and the workflow line limit of section 4.
const (
	maxWorkflowLines   = 2000
	maxHunks           = 200
	maxLines           = 400
	maxSteps           = 200
	maxManifestChanges = 400
	maxLockfileChanges = 500
)

// Roles and sides, in the order of section 6.
var (
	roles = []string{"workflow", "manifest", "lockfile"}
	sides = []string{"failed", "baseline"}
)

// Sides holds one value per side, failed first.
type Sides[T any] struct {
	Failed   T `json:"failed"`
	Baseline T `json:"baseline"`
}

func (s *Sides[T]) at(side string) *T {
	if side == "failed" {
		return &s.Failed
	}
	return &s.Baseline
}

// Kept is a kept string (section 5): its text, or {"withheld": reason}.
type Kept struct {
	Text     string
	Withheld string // "redacted" or "too_long"
}

func (k Kept) MarshalJSON() ([]byte, error) {
	if k.Withheld != "" {
		return json.Marshal(struct {
			Withheld string `json:"withheld"`
		}{k.Withheld})
	}
	return json.Marshal(k.Text)
}

func (k *Kept) UnmarshalJSON(b []byte) error {
	if len(b) > 0 && b[0] == '"' {
		return json.Unmarshal(b, &k.Text)
	}
	var w struct {
		Withheld string `json:"withheld"`
	}
	if err := json.Unmarshal(b, &w); err != nil {
		return err
	}
	if w.Withheld != "redacted" && w.Withheld != "too_long" {
		return errors.New("a withheld string needs its reason")
	}
	k.Withheld = w.Withheld
	return nil
}

// Artifact is a supplement (section 6).
type Artifact struct {
	Schema     string       `json:"schema"`
	Basis      string       `json:"basis"`
	Statements []string     `json:"statements"`
	Outcome    string       `json:"outcome"`
	Stop       *StopDoc     `json:"stop,omitempty"`
	FetchedAt  string       `json:"fetched_at"`
	Failed     SideDoc      `json:"failed"`
	Baseline   SideDoc      `json:"baseline"`
	Repository RepoDoc      `json:"repository"`
	Files      []FileDoc    `json:"files"`
	Workflow   any          `json:"workflow"`
	Manifest   any          `json:"manifest"`
	Lockfile   any          `json:"lockfile"`
	Requests   []RequestDoc `json:"requests"`
}

type StopDoc struct {
	Stage      string `json:"stage"`
	Code       string `json:"code"`
	HTTPStatus int    `json:"http_status,omitempty"`
}

// SideDoc binds one side to its validated input and its fetched revision.
type SideDoc struct {
	Schema         string `json:"schema"`
	EvidenceSHA256 string `json:"evidence_sha256"`
	RunID          int64  `json:"run_id"`
	RunAttempt     int64  `json:"run_attempt"`
	JobID          int64  `json:"job_id"`
	HeadSHA        string `json:"head_sha"`
	TreeSHA        string `json:"tree_sha,omitempty"`
}

type RepoDoc struct {
	ID       int64  `json:"id"`
	FullName string `json:"full_name"`
}

// FileDoc is one file's outcome (section 3).
type FileDoc struct {
	Role      string `json:"role"`
	Side      string `json:"side"`
	Path      string `json:"path,omitempty"`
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

// NotCompared is a comparison that did not take place.
type NotCompared struct {
	Status string `json:"status"`
	Reason string `json:"reason"`
}

type Range struct {
	Start int `json:"start"`
	Count int `json:"count"`
}

type HunkDoc struct {
	Baseline Range `json:"baseline"`
	Failed   Range `json:"failed"`
}

type LineDoc struct {
	Side       string `json:"side"`
	Line       int    `json:"line"`
	LineSHA256 string `json:"line_sha256,omitempty"`
	Text       Kept   `json:"text"`
	Job        *Kept  `json:"job,omitempty"`
	Step       int    `json:"step,omitempty"`
	Key        *Kept  `json:"key,omitempty"`
}

type StepDoc struct {
	Side   string `json:"side"`
	Job    Kept   `json:"job"`
	Step   int    `json:"step"`
	Start  int    `json:"start"`
	End    int    `json:"end"`
	Change string `json:"change"`
	Keys   []Kept `json:"keys"`
	Name   *Kept  `json:"name,omitempty"`
	ID     *Kept  `json:"id,omitempty"`
	Uses   *Kept  `json:"uses,omitempty"`
}

type WorkflowDoc struct {
	Status       string        `json:"status"`
	SameBytes    bool          `json:"same_bytes"`
	Structure    Sides[string] `json:"structure"`
	ChangedLines Sides[int]    `json:"changed_lines"`
	HunksTotal   int           `json:"hunks_total"`
	Hunks        []HunkDoc     `json:"hunks"`
	Lines        []LineDoc     `json:"lines"`
	StepsTouched int           `json:"steps_touched"`
	Steps        []StepDoc     `json:"steps"`
}

type Totals struct {
	Added   int `json:"added"`
	Removed int `json:"removed"`
	Changed int `json:"changed"`
}

type DepSide struct {
	Value      Kept   `json:"value"`
	Line       int    `json:"line"`
	LineSHA256 string `json:"line_sha256,omitempty"`
}

type DepChange struct {
	Section  string   `json:"section"`
	Name     Kept     `json:"name"`
	Change   string   `json:"change"`
	Baseline *DepSide `json:"baseline,omitempty"`
	Failed   *DepSide `json:"failed,omitempty"`
}

type ManifestDoc struct {
	Status    string                `json:"status"`
	SameBytes bool                  `json:"same_bytes"`
	Notes     Sides[map[string]int] `json:"notes"`
	Totals    Totals                `json:"totals"`
	Changes   []DepChange           `json:"changes"`
}

type PkgSide struct {
	Version    *Kept  `json:"version,omitempty"`
	Resolved   *Kept  `json:"resolved,omitempty"`
	Integrity  *Kept  `json:"integrity,omitempty"`
	Link       *bool  `json:"link,omitempty"`
	Line       int    `json:"line"`
	LineSHA256 string `json:"line_sha256,omitempty"`
}

type PkgChange struct {
	Path     Kept     `json:"path"`
	Change   string   `json:"change"`
	Fields   []string `json:"fields"`
	Baseline *PkgSide `json:"baseline,omitempty"`
	Failed   *PkgSide `json:"failed,omitempty"`
}

type LockfileDoc struct {
	Status          string                `json:"status"`
	SameBytes       bool                  `json:"same_bytes"`
	LockfileVersion Sides[int]            `json:"lockfile_version"`
	Notes           Sides[map[string]int] `json:"notes"`
	Totals          Totals                `json:"totals"`
	Changes         []PkgChange           `json:"changes"`
}

type RequestDoc struct {
	Stage  string `json:"stage"`
	Route  string `json:"route"`
	Status int    `json:"status,omitempty"`
}
