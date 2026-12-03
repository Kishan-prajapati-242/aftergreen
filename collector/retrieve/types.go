// Package retrieve builds an investigation retrieval view
// (contracts/retrieval-v0.md, and v1 in contracts/retrieval-v1.md). It
// indexes the included log lines of a failed bundle and its baseline, and the
// kept, changed source lines and entries of a source context supplement, as
// passages that never cross an omitted or withheld line. It ranks them for
// one question with a deterministic BM25 baseline. A score is retrieval
// relevance, never a probability or a cause. A v1 view ranks exactly as v0
// does, and also says which of the question's words are function words and
// how many matched passages share any other word with it. Nothing is
// fetched, and no model is used.
package retrieve

import "aftergreen/collector/source"

// The view's constants (contract sections 3, 4 and 6).
const (
	Schema            = "aftergreen.retrieval.v0"
	SchemaV1          = "aftergreen.retrieval.v1"
	SummarySchema     = "aftergreen.retrieval-summary.v0"
	SummarySchemaV1   = "aftergreen.retrieval-summary.v1"
	Tokenizer         = "aftergreen.tokens.1"
	PassageLines      = 8
	K1                = 1.2
	B                 = 0.75
	DefaultK          = 10
	MaxK              = 50
	MaxViewBytes      = 4 << 20
	MaxQuestionBytes  = 512
	MaxQuestionTokens = 64
)

// Statements are section 8's fixed statements, in order.
var Statements = []string{
	"Scores rank passages by BM25 retrieval relevance to the question's words. They are not probabilities, diagnoses or causes.",
	"Log passages hold only included lines. Omitted and withheld lines are never shown or filled in, and no passage crosses one.",
	"Source passages are the supplement's text of files it records as read at each run's head commit. A run's head SHA does not prove what its job checked out.",
	"The baseline is a provisional success artifact. Nothing here shows that the two runs are comparable.",
}

// StatementsV1 are contract v1's statements: v0's four, then one about
// function words.
var StatementsV1 = append(append([]string{}, Statements...),
	"Function words such as \"the\" and \"what\" count in the ranking as every word does. A passage that shares only function words with the question can still be listed, but that is not evidence that it bears on the question.")

// The ranks used to break ties (section 4).
var (
	inputRank = map[string]int{"failed_bundle": 0, "success_artifact": 1, "source_context": 2}
	sideRank  = map[string]int{"failed": 0, "baseline": 1}
)

const (
	kindLog = iota
	kindWorkflow
	kindManifest
	kindLockfile
)

type View struct {
	Schema     string   `json:"schema"`
	Statements []string `json:"statements"`
	Question   Question `json:"question"`
	K          int      `json:"k"`
	Inputs     Inputs   `json:"inputs"`
	Index      Index    `json:"index"`
	Ranking    Ranking  `json:"ranking"`
	Cards      []Card   `json:"cards"`
}

type Question struct {
	Text   string   `json:"text"`
	Tokens []string `json:"tokens"`
	// FunctionWords (v1 only) are the question's tokens that are function
	// words, in byte order. A v1 view always writes it, as [] when there are
	// none; a v0 view never does.
	FunctionWords *[]string `json:"function_words,omitempty"`
}

type InputDoc struct {
	Schema         string `json:"schema"`
	EvidenceClass  string `json:"evidence_class"`
	EvidenceSHA256 string `json:"evidence_sha256"`
	HeadSHA        string `json:"head_sha"`
}

// SupplementDoc binds the supplement. Requests is the number of requests it
// records: 0 for a supplement that was made without reading anything.
type SupplementDoc struct {
	Schema   string `json:"schema"`
	SHA256   string `json:"sha256"`
	Outcome  string `json:"outcome"`
	Requests int    `json:"requests"`
}

type Inputs struct {
	Failed     InputDoc      `json:"failed"`
	Baseline   InputDoc      `json:"baseline"`
	Supplement SupplementDoc `json:"supplement"`
}

type Index struct {
	Tokenizer    string        `json:"tokenizer"`
	PassageLines int           `json:"passage_lines"`
	K1           float64       `json:"k1"`
	B            float64       `json:"b"`
	Passages     int           `json:"passages"`
	Sources      []SourceCount `json:"sources"`
}

// SourceCount gives one source's state in its input, and counts its indexed
// passages and their lines (or entries). For a job log, Status is the log's
// status and Extent a present log's extent. For a source file, Status and
// Reason are its comparison's, and FileStatus is that side's file status.
type SourceCount struct {
	Input      string `json:"input"`
	Side       string `json:"side"`
	Source     string `json:"source"`
	Status     string `json:"status"`
	Extent     string `json:"extent,omitempty"`
	Reason     string `json:"reason,omitempty"`
	FileStatus string `json:"file_status,omitempty"`
	Passages   int    `json:"passages"`
	Lines      int    `json:"lines"`
}

type Ranking struct {
	Matched int `json:"matched"`
	Listed  int `json:"listed"`
	// ContentMatched (v1 only) counts the matched passages, listed or not,
	// that hold a question token that is not a function word. A v1 view
	// always writes it, 0 included; a v0 view never does.
	ContentMatched *int `json:"content_matched,omitempty"`
}

type Span struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

// Line is one original line of a passage. Job, Step and Key are the
// supplement's workflow context, for source lines.
type Line struct {
	N    int          `json:"n"`
	Text string       `json:"text"`
	Job  *source.Kept `json:"job,omitempty"`
	Step int          `json:"step,omitempty"`
	Key  *source.Kept `json:"key,omitempty"`
}

// Entry is a changed manifest or lockfile entry, as the supplement keeps it.
type Entry struct {
	Section   string       `json:"section,omitempty"`
	Name      *source.Kept `json:"name,omitempty"`
	Path      *source.Kept `json:"path,omitempty"`
	Change    string       `json:"change"`
	Fields    []string     `json:"fields,omitempty"`
	Value     *source.Kept `json:"value,omitempty"`
	Version   *source.Kept `json:"version,omitempty"`
	Resolved  *source.Kept `json:"resolved,omitempty"`
	Integrity *source.Kept `json:"integrity,omitempty"`
	Link      *bool        `json:"link,omitempty"`
}

// Edge is what lies next to a passage (section 5).
type Edge struct {
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
	Lines  int    `json:"lines,omitempty"`
}

// Coverage states what a card does not show. Each member is given only for
// the kinds of passage that section 5 gives it for.
type Coverage struct {
	Extent           string `json:"extent,omitempty"`
	Basis            string `json:"basis,omitempty"`
	Before           *Edge  `json:"before,omitempty"`
	After            *Edge  `json:"after,omitempty"`
	RedactedInline   *bool  `json:"redacted_inline,omitempty"`
	LastLineMayBeCut *bool  `json:"last_line_may_be_cut,omitempty"`
	LinesComplete    *bool  `json:"lines_complete,omitempty"`
	EntryFieldsOnly  *bool  `json:"entry_fields_only,omitempty"`
}

type Card struct {
	Rank         int      `json:"rank"`
	Score        float64  `json:"score"`
	Input        string   `json:"input"`
	Side         string   `json:"side"`
	Source       string   `json:"source"`
	Path         string   `json:"path,omitempty"`
	Span         Span     `json:"span"`
	Lines        []Line   `json:"lines,omitempty"`
	Entry        *Entry   `json:"entry,omitempty"`
	MatchedTerms []string `json:"matched_terms"`
	Coverage     Coverage `json:"coverage"`
}

// Refusal reports inputs that give no view (section 1).
type Refusal struct {
	Code           string
	ValidatorCode  string
	Fields         []string
	SupplementCode string
}

func (r *Refusal) Error() string { return "no retrieval view: " + r.Code }

// Problem is what Check found (section 7). Pointer names only members this
// contract defines, and array indexes.
type Problem struct {
	Code           string `json:"code"`
	Pointer        string `json:"pointer,omitempty"`
	SupplementCode string `json:"supplement_code,omitempty"`
}
