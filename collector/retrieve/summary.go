package retrieve

import (
	"crypto/sha256"
	"encoding/hex"
)

// The command's summary (section 6) holds no question text, token, path,
// line text, field or term: only codes, counts, digests and line numbers.

type ViewFacts struct {
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
}

type IndexFacts struct {
	Passages int           `json:"passages"`
	Sources  []SourceCount `json:"sources"`
}

type CardFacts struct {
	Rank   int     `json:"rank"`
	Score  float64 `json:"score"`
	Input  string  `json:"input"`
	Side   string  `json:"side"`
	Source string  `json:"source"`
	Span   Span    `json:"span"`
}

type Summary struct {
	Schema         string      `json:"schema"`
	Outcome        string      `json:"outcome"` // written or refused
	Code           string      `json:"code,omitempty"`
	ValidatorCode  string      `json:"validator_code,omitempty"`
	Fields         []string    `json:"fields,omitempty"`
	SupplementCode string      `json:"supplement_code,omitempty"`
	Statements     []string    `json:"statements,omitempty"`
	View           *ViewFacts  `json:"view,omitempty"`
	QuestionTokens int         `json:"question_tokens,omitempty"`
	Index          *IndexFacts `json:"index,omitempty"`
	Ranking        *Ranking    `json:"ranking,omitempty"`
	Cards          []CardFacts `json:"cards,omitempty"`
}

// Summarize describes a written view.
func Summarize(v *View, raw []byte) *Summary {
	sum := sha256.Sum256(raw)
	s := &Summary{Schema: SummarySchema, Outcome: "written", Statements: v.Statements,
		View: &ViewFacts{SHA256: hex.EncodeToString(sum[:]), Bytes: int64(len(raw))}, QuestionTokens: len(v.Question.Tokens),
		Index: &IndexFacts{Passages: v.Index.Passages, Sources: v.Index.Sources}, Ranking: &v.Ranking, Cards: []CardFacts{}}
	for _, c := range v.Cards {
		s.Cards = append(s.Cards, CardFacts{Rank: c.Rank, Score: c.Score, Input: c.Input, Side: c.Side, Source: c.Source, Span: c.Span})
	}
	return s
}

// Refused describes inputs that give no view.
func Refused(r *Refusal) *Summary {
	return &Summary{Schema: SummarySchema, Outcome: "refused", Code: r.Code, ValidatorCode: r.ValidatorCode, Fields: r.Fields, SupplementCode: r.SupplementCode}
}
