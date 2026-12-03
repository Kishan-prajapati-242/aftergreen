package retrieve

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"

	"aftergreen/collector/pair"
	"aftergreen/collector/source"
)

// ErrTooLarge is returned when a view would exceed MaxViewBytes.
var ErrTooLarge = errors.New("the view would exceed the size limit")

// Build computes the v0 view for one question from the three inputs.
func Build(failedRaw, baselineRaw, supplementRaw []byte, question string, k int) (*View, []byte, error) {
	return build(Schema, failedRaw, baselineRaw, supplementRaw, question, k)
}

// BuildV1 computes the v1 view (contracts/retrieval-v1.md): the v0 view's
// passages, scores, ranking and cards, with the question's function words,
// the number of matched passages that share any other word with it, and v1's
// statements.
func BuildV1(failedRaw, baselineRaw, supplementRaw []byte, question string, k int) (*View, []byte, error) {
	return build(SchemaV1, failedRaw, baselineRaw, supplementRaw, question, k)
}

func build(schema string, failedRaw, baselineRaw, supplementRaw []byte, question string, k int) (*View, []byte, error) {
	in, err := source.Bind(failedRaw, baselineRaw)
	var ref *pair.Refusal
	if errors.As(err, &ref) {
		return nil, nil, &Refusal{Code: ref.Code, ValidatorCode: ref.ValidatorCode, Fields: ref.Fields}
	}
	if err != nil {
		return nil, nil, err // unreachable: Bind fails only by refusing
	}
	if p := source.Check(supplementRaw, failedRaw, baselineRaw); p != nil {
		return nil, nil, &Refusal{Code: "supplement_rejected", SupplementCode: p[0].Code}
	}
	q, ok := questionTokens(question)
	if !ok {
		return nil, nil, &Refusal{Code: "question_invalid"}
	}
	if k < 1 || k > MaxK {
		return nil, nil, &Refusal{Code: "k_invalid"}
	}
	fl, bl, sup, ps, err := indexed(failedRaw, baselineRaw, supplementRaw)
	if err != nil {
		return nil, nil, err
	}
	sum := sha256.Sum256(supplementRaw)
	v := &View{
		Schema: Schema, Statements: Statements, Question: Question{Text: question, Tokens: q}, K: k,
		Inputs: Inputs{
			Failed: InputDoc{Schema: in.Failed.Schema, EvidenceClass: evidenceClass(failedRaw),
				EvidenceSHA256: in.Failed.EvidenceSHA256, HeadSHA: in.Failed.HeadSHA},
			Baseline: InputDoc{Schema: in.Baseline.Schema, EvidenceClass: evidenceClass(baselineRaw),
				EvidenceSHA256: in.Baseline.EvidenceSHA256, HeadSHA: in.Baseline.HeadSHA},
			Supplement: SupplementDoc{Schema: sup.Schema, SHA256: hex.EncodeToString(sum[:]), Outcome: sup.Outcome, Requests: len(sup.Requests)},
		},
		Index: Index{Tokenizer: Tokenizer, PassageLines: PassageLines, K1: K1, B: B, Passages: len(ps), Sources: counts(ps, fl, bl, sup)},
	}
	var content int
	v.Cards, v.Ranking.Matched, content = rank(ps, q, k)
	v.Ranking.Listed = len(v.Cards)
	if schema == SchemaV1 {
		words := questionFunctionWords(q)
		v.Schema, v.Statements = SchemaV1, StatementsV1
		v.Question.FunctionWords = &words
		v.Ranking.ContentMatched = &content
	}
	raw, err := Encode(v)
	if err != nil {
		return nil, nil, err
	}
	return v, raw, nil
}

// indexed builds the passages of section 2 from inputs that were validated
// and bound, and tokenizes them; a passage with no token is not indexed.
func indexed(failedRaw, baselineRaw, supplementRaw []byte) (fl, bl *logSource, sup *supplementDoc, ps []passage, err error) {
	if fl, err = jobLog(failedRaw); err != nil {
		return
	}
	if bl, err = jobLog(baselineRaw); err != nil {
		return
	}
	sup = &supplementDoc{}
	if err = json.Unmarshal(supplementRaw, sup); err != nil {
		return // unreachable: the supplement was checked
	}
	all := append(logPassages(fl, "failed_bundle", "failed"), logPassages(bl, "success_artifact", "baseline")...)
	src, err := sourcePassages(sup)
	if err != nil {
		return
	}
	all = append(all, src...)
	for _, p := range all {
		for _, t := range p.text {
			p.tokens = append(p.tokens, tokens(t, p.logLines)...)
		}
		if len(p.tokens) > 0 {
			ps = append(ps, p)
		}
	}
	return
}

// evidenceClass returns a validated input's evidence class.
func evidenceClass(raw []byte) string {
	var d struct {
		EvidenceClass string `json:"evidence_class"`
	}
	json.Unmarshal(raw, &d) // the input was validated
	return d.EvidenceClass
}

// counts gives the eight sources of section 6 with their state, passages and
// lines.
func counts(ps []passage, fl, bl *logSource, sup *supplementDoc) []SourceCount {
	logRow := func(input, side string, s *logSource) SourceCount {
		r := SourceCount{Input: input, Side: side, Source: s.ID, Status: s.Status}
		if s.Status == "present" {
			r.Extent = s.Extent
		}
		return r
	}
	rows := []SourceCount{logRow("failed_bundle", "failed", fl), logRow("success_artifact", "baseline", bl)}
	for _, src := range []string{"workflow", "manifest", "lockfile"} {
		status, reason := sup.status(src)
		for _, side := range []string{"failed", "baseline"} {
			file, _ := sup.file(src, side)
			rows = append(rows, SourceCount{Input: "source_context", Side: side, Source: src, Status: status, Reason: reason, FileStatus: file})
		}
	}
	for _, p := range ps {
		for i := range rows {
			if rows[i].Input == p.input && rows[i].Side == p.side && rows[i].Source == p.source {
				rows[i].Passages++
				if p.entry != nil {
					rows[i].Lines++
				} else {
					rows[i].Lines += p.end - p.start + 1
				}
			}
		}
	}
	return rows
}

// rank scores every passage by BM25 (section 4) and returns the first k
// cards, the number of passages that match, and how many of those hold a
// question token that is not a function word (contract v1; it has no part in
// the ranking).
func rank(ps []passage, q []string, k int) ([]Card, int, int) {
	cards := []Card{}
	if len(ps) == 0 {
		return cards, 0, 0
	}
	n := float64(len(ps))
	df := map[string]int{}
	tfs := make([]map[string]int, len(ps))
	total := 0
	for i, p := range ps {
		tfs[i] = map[string]int{}
		for _, t := range p.tokens {
			tfs[i][t]++
		}
		for t := range tfs[i] {
			df[t]++
		}
		total += len(p.tokens)
	}
	avgdl := float64(total) / n
	type scored struct {
		i     int
		score float64
	}
	var matched []scored
	content := 0
	for i, p := range ps {
		s := 0.0
		other := false
		for _, t := range q { // q is in byte order
			tf := float64(tfs[i][t])
			if tf == 0 {
				continue
			}
			other = other || !functionWords[t]
			d := float64(df[t])
			idf := math.Log(1 + (n-d+0.5)/(d+0.5))
			// The explicit conversion rounds the product, so that no
			// architecture fuses it into the addition (a fused multiply-add
			// rounds once, which could change a score in its last bit).
			s += idf * tf * (K1 + 1) / (tf + float64(K1*(1-B+B*float64(len(p.tokens))/avgdl)))
		}
		s = math.Round(s*1e6) / 1e6
		if s > 0 {
			matched = append(matched, scored{i, s})
			if other {
				content++
			}
		}
	}
	sort.SliceStable(matched, func(a, b int) bool {
		x, y := matched[a], matched[b]
		if x.score != y.score {
			return x.score > y.score
		}
		px, py := ps[x.i], ps[y.i]
		switch {
		case inputRank[px.input] != inputRank[py.input]:
			return inputRank[px.input] < inputRank[py.input]
		case sideRank[px.side] != sideRank[py.side]:
			return sideRank[px.side] < sideRank[py.side]
		case px.kind != py.kind:
			return px.kind < py.kind
		case px.start != py.start:
			return px.start < py.start
		}
		return x.i < y.i
	})
	for r, m := range matched {
		if r == k {
			break
		}
		p := ps[m.i]
		terms := []string{}
		for _, t := range q {
			if tfs[m.i][t] > 0 {
				terms = append(terms, t)
			}
		}
		cards = append(cards, Card{Rank: r + 1, Score: m.score, Input: p.input, Side: p.side, Source: p.source, Path: p.path,
			Span: Span{p.start, p.end}, Lines: p.lines, Entry: p.entry, MatchedTerms: terms, Coverage: p.cov})
	}
	return cards, len(matched), content
}

// Encode is the canonical encoding: two-space indentation and a final
// newline.
func Encode(v *View) ([]byte, error) {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return nil, err
	}
	b = append(b, '\n')
	if len(b) > MaxViewBytes {
		return nil, fmt.Errorf("%w: %d bytes; the limit is %d", ErrTooLarge, len(b), MaxViewBytes)
	}
	return b, nil
}

// Check recomputes a view from the three inputs and its own question and k,
// in the contract version its schema names (v0 or v1), and compares the
// bytes (section 7).
func Check(viewRaw, failedRaw, baselineRaw, supplementRaw []byte) []Problem {
	if len(viewRaw) > MaxViewBytes {
		return []Problem{{Code: "view_too_large"}}
	}
	var v struct {
		Schema   string `json:"schema"`
		Question struct {
			Text string `json:"text"`
		} `json:"question"`
		K int `json:"k"`
	}
	if json.Unmarshal(viewRaw, &v) != nil || (v.Schema != Schema && v.Schema != SchemaV1) {
		return []Problem{{Code: "view_invalid"}}
	}
	rebuild := Build
	if v.Schema == SchemaV1 {
		rebuild = BuildV1
	}
	_, want, err := rebuild(failedRaw, baselineRaw, supplementRaw, v.Question.Text, v.K)
	var ref *Refusal
	if errors.As(err, &ref) {
		if ref.Code == "question_invalid" || ref.Code == "k_invalid" {
			return []Problem{{Code: "view_invalid"}} // the view's own question or k
		}
		return []Problem{{Code: ref.Code, SupplementCode: ref.SupplementCode}}
	}
	if errors.Is(err, ErrTooLarge) {
		return []Problem{{Code: "view_too_large"}} // the rebuild; the given view cannot match it
	}
	if err != nil {
		return []Problem{{Code: "view_invalid"}}
	}
	if !bytes.Equal(want, viewRaw) {
		return []Problem{{Code: "view_mismatch", Pointer: firstDifference(want, viewRaw)}}
	}
	return nil
}

// CheckedSchema names the contract version that Check rebuilds a view in: v1
// for a view of at most MaxViewBytes whose schema is v1, and v0 for any
// other, including one too large to read. It never repeats the view's own
// string.
func CheckedSchema(viewRaw []byte) string {
	var v struct {
		Schema string `json:"schema"`
	}
	if len(viewRaw) <= MaxViewBytes && json.Unmarshal(viewRaw, &v) == nil && v.Schema == SchemaV1 {
		return SchemaV1
	}
	return Schema
}

var (
	viewMembers = []string{"schema", "statements", "question", "k", "inputs", "index", "ranking", "cards"}
	cardMembers = []string{"rank", "score", "input", "side", "source", "path", "span", "lines", "entry", "matched_terms", "coverage"}
)

// firstDifference names the first member of section 6, or the first card and
// its member, where got differs from want. It echoes no name from got.
func firstDifference(want, got []byte) string {
	var w, g map[string]json.RawMessage
	if json.Unmarshal(want, &w) != nil || json.Unmarshal(got, &g) != nil {
		return ""
	}
	for _, name := range viewMembers {
		if sameJSON(w[name], g[name]) {
			continue
		}
		if name != "cards" {
			return "/" + name
		}
		var wc, gc []map[string]json.RawMessage
		if json.Unmarshal(w[name], &wc) != nil || json.Unmarshal(g[name], &gc) != nil {
			return "/cards"
		}
		for i := 0; i < len(wc) && i < len(gc); i++ {
			for _, m := range cardMembers {
				if !sameJSON(wc[i][m], gc[i][m]) {
					return fmt.Sprintf("/cards/%d/%s", i, m)
				}
			}
			if len(wc[i]) != len(gc[i]) {
				return fmt.Sprintf("/cards/%d", i)
			}
		}
		return fmt.Sprintf("/cards/%d", min(len(wc), len(gc)))
	}
	return "" // another member, or other bytes for the same value
}

func sameJSON(a, b json.RawMessage) bool {
	var x, y bytes.Buffer
	if (a == nil) != (b == nil) {
		return false
	}
	if a == nil {
		return true
	}
	if json.Compact(&x, a) != nil || json.Compact(&y, b) != nil {
		return false
	}
	return bytes.Equal(x.Bytes(), y.Bytes())
}
