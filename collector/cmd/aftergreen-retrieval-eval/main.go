// Command aftergreen-retrieval-eval measures the BM25 baseline of
// aftergreen-retrieve on the synthetic, evaluator-only query set in
// eval/retrieval (see its README.md). It reads DIR/queries.json and the
// inputs in DIR/inputs, and builds a view for every question with
// retrieve.Build, which receives only the three inputs, the question and k:
// no label, note or diagnosis name reaches the index.
//
//	aftergreen-retrieval-eval DIR
//	aftergreen-retrieval-eval -rankings DIR
//	aftergreen-retrieval-eval -matches DIR
//
// With -matches it reads DIR/matches.json instead and prints what the v0 and
// v1 views (contracts/retrieval-v1.md) say for each of its questions, with
// and without useful evidence in the inputs (matches.go).
//
// It prints a report: Recall@1, 3, 5 and 10 and MRR@10, the first rank of
// every relevant span, the spans that the default view (k = 10) misses, the
// negative cases, forged views, and what the evaluation cannot measure. With
// -rankings it prints every question's full ranking instead, for
// eval/retrieval/check_ranking.py to recompute. The inputs and labels are
// synthetic and public; the output copies no line text.
//
// Exit status: 0 when the output was printed and every negative case,
// forgery and citation check held; 1 when one did not; 2 for invalid
// arguments or unusable labels or inputs. A missed relevant span is a
// measurement, not an error.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"aftergreen/collector/retrieve"
	"aftergreen/collector/source"
)

const (
	labelSchema  = "aftergreen.retrieval-eval-queries.v0"
	reportSchema = "aftergreen.retrieval-eval-report.v0"
	usageLine    = "usage: aftergreen-retrieval-eval [-rankings | -matches] DIR"
)

var cutoffs = []int{1, 3, 5, 10}

// About states what the report measures.
var About = []string{
	"Synthetic and evaluator-only: three invented failure scenarios and twelve questions, whose relevant spans were labeled by the coding agent that also wrote the ranker, not by a person. It measures whether labeled evidence spans are ranked high, not whether anything was diagnosed.",
	"A card hits a relevant span when its input, side and source agree and its span overlaps the span. Recall@k is the share of a question's relevant spans hit within the first k cards, averaged over questions. MRR@10 averages the reciprocal rank of a question's first hit, or 0 when none is within 10.",
	"Ranks come from views built with k = 50; the default view lists the first 10 cards, which the evaluation checks are the same.",
}

// Limits states what the evaluation cannot measure.
var Limits = []string{
	"Real-world retrieval or diagnosis accuracy: the logs, sources and questions are invented, short and clean, and twelve questions move an average by a twelfth each.",
	"Label independence: the labels were written by the coding agent that wrote the ranker, from the included lines, and no person reviewed them. That they were written before the ranker first ran on these questions is the agent's own record, which this repository cannot show.",
	"Neutral wording: several questions reuse exact identifiers from the evidence, such as a package name or an environment variable, which favours word matching, so the numbers are likely optimistic.",
	"Evidence the producers did not include: lines omitted by selection or withheld are never indexed, so they are not labeled; what selection lost is not measured.",
	"Whether a person or a model, given the cards, would reach a right answer, or how long it would take.",
	"Questions phrased in words the evidence does not use are only sampled; BM25 matches words, not meaning.",
	"Recall@1 cannot reach 1 for a question with several relevant spans unless one card overlaps them all.",
	"Ranking on long, noisy real logs, whose term statistics differ from these cases.",
}

// The label file (eval/retrieval/queries.json).

type labelSet struct {
	Schema    string     `json:"schema"`
	About     string     `json:"about"`
	Cases     []caseSet  `json:"cases"`
	Negatives []negative `json:"negatives"`
}

type caseSet struct {
	ID        string  `json:"id"`
	Diagnosis string  `json:"diagnosis"`
	Queries   []query `json:"queries"`
}

type query struct {
	ID       string      `json:"id"`
	Question string      `json:"question"`
	Relevant []labelSpan `json:"relevant"`
}

type labelSpan struct {
	Input  string `json:"input"`
	Side   string `json:"side"`
	Source string `json:"source"`
	Start  int    `json:"start"`
	End    int    `json:"end"`
	Note   string `json:"note"`
}

type negative struct {
	ID            string      `json:"id"`
	Kind          string      `json:"kind"`
	Case          string      `json:"case,omitempty"`
	Inputs        []string    `json:"inputs,omitempty"`
	Question      string      `json:"question"`
	Forbidden     []labelSpan `json:"forbidden,omitempty"`
	ExpectMatched *int        `json:"expect_matched,omitempty"`
	ExpectRefusal string      `json:"expect_refusal,omitempty"`
	Note          string      `json:"note,omitempty"`
}

// The report.

type FileHash struct {
	Name   string `json:"name"`
	SHA256 string `json:"sha256"`
}

type Ranker struct {
	Tokenizer    string  `json:"tokenizer"`
	PassageLines int     `json:"passage_lines"`
	K1           float64 `json:"k1"`
	B            float64 `json:"b"`
	RankedK      int     `json:"ranked_k"`
	DefaultK     int     `json:"default_k"`
}

type At struct {
	At1  float64 `json:"at_1"`
	At3  float64 `json:"at_3"`
	At5  float64 `json:"at_5"`
	At10 float64 `json:"at_10"`
}

type Hits struct {
	At1  int `json:"at_1"`
	At3  int `json:"at_3"`
	At5  int `json:"at_5"`
	At10 int `json:"at_10"`
}

type Metrics struct {
	Queries  int     `json:"queries"`
	RecallAt At      `json:"recall_at"`
	MRRAt10  float64 `json:"mrr_at_10"`
}

type SpanRef struct {
	Input  string `json:"input"`
	Side   string `json:"side"`
	Source string `json:"source"`
	Start  int    `json:"start"`
	End    int    `json:"end"`
}

type SpanResult struct {
	SpanRef
	FirstRank *int `json:"first_rank"` // null: no listed card hits it
}

type CardRef struct {
	Rank   int     `json:"rank"`
	Score  float64 `json:"score"`
	Input  string  `json:"input"`
	Side   string  `json:"side"`
	Source string  `json:"source"`
	Start  int     `json:"start"`
	End    int     `json:"end"`
	Hit    bool    `json:"hit"`
}

type QueryResult struct {
	ID           string       `json:"id"`
	Passages     int          `json:"passages"`
	Matched      int          `json:"matched"`
	Relevant     int          `json:"relevant"`
	Hits         Hits         `json:"hits"`
	FirstHitRank *int         `json:"first_hit_rank"` // null: no listed card hits a relevant span
	Spans        []SpanResult `json:"spans"`
	Top          []CardRef    `json:"top"`
}

type CaseResult struct {
	ID      string        `json:"id"`
	Metrics Metrics       `json:"metrics"`
	Queries []QueryResult `json:"queries"`
}

type Failure struct {
	Case      string  `json:"case"`
	Query     string  `json:"query"`
	Span      SpanRef `json:"span"`
	FirstRank *int    `json:"first_rank"` // null: no listed card hits it
}

// NegativeResult is one negative case. For a forbidden span, the case also
// needs a listed card of the same source next to the span
// (NeighbourListed), or it would pass without testing anything.
type NegativeResult struct {
	ID              string `json:"id"`
	Kind            string `json:"kind"`
	Passed          bool   `json:"passed"`
	Matched         *int   `json:"matched,omitempty"`
	Listed          *int   `json:"listed,omitempty"`
	NeighbourListed *bool  `json:"neighbour_listed,omitempty"`
	Refusal         string `json:"refusal,omitempty"`
}

type ForgeryCount struct {
	Kind      string `json:"kind"`
	Attempted int    `json:"attempted"`
	Detected  int    `json:"detected"`
}

type Checks struct {
	Views             int  `json:"views"`
	Deterministic     bool `json:"deterministic"`
	ChecksPassed      bool `json:"checks_passed"`
	DefaultViewPrefix bool `json:"default_view_prefix"`
	CardsCited        int  `json:"cards_cited"`
	CitationsInvalid  int  `json:"citations_invalid"`
}

type Report struct {
	Schema        string           `json:"schema"`
	About         []string         `json:"about"`
	QueriesSHA256 string           `json:"queries_sha256"`
	Inputs        []FileHash       `json:"inputs"`
	Ranker        Ranker           `json:"ranker"`
	Overall       Metrics          `json:"overall"`
	Cases         []CaseResult     `json:"cases"`
	Failures      []Failure        `json:"failures_at_default_k"`
	Negatives     []NegativeResult `json:"negatives"`
	Forgeries     []ForgeryCount   `json:"forgeries"`
	Checks        Checks           `json:"checks"`
	Limits        []string         `json:"limits"`
}

type Ranking struct {
	Case     string     `json:"case"`
	Query    string     `json:"query"`
	Question string     `json:"question"`
	Passages int        `json:"passages"`
	Matched  int        `json:"matched"`
	Cards    [][]string `json:"cards"` // input, side, source, start, end, score
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(args []string, stdout, stderr io.Writer) int {
	fl := flag.NewFlagSet("aftergreen-retrieval-eval", flag.ContinueOnError)
	fl.SetOutput(io.Discard)
	rankings := fl.Bool("rankings", false, "")
	matches := fl.Bool("matches", false, "")
	if fl.Parse(args) != nil || fl.NArg() != 1 || (*rankings && *matches) {
		fmt.Fprintln(stderr, usageLine)
		return 2
	}
	ev, err := load(fl.Arg(0))
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-retrieval-eval: "+err.Error())
		return 2
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	if *matches {
		me, err := loadMatches(fl.Arg(0), ev)
		if err != nil {
			fmt.Fprintln(stderr, "aftergreen-retrieval-eval: "+err.Error())
			return 2
		}
		rep, ok, err := me.report()
		if err != nil {
			fmt.Fprintln(stderr, "aftergreen-retrieval-eval: "+err.Error())
			return 2
		}
		enc.Encode(rep)
		if !ok {
			return 1
		}
		return 0
	}
	if *rankings {
		out, err := ev.rankings()
		if err != nil {
			fmt.Fprintln(stderr, "aftergreen-retrieval-eval: "+err.Error())
			return 2
		}
		enc.Encode(out)
		return 0
	}
	rep, ok, err := ev.report()
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-retrieval-eval: "+err.Error())
		return 2
	}
	enc.Encode(rep)
	if !ok {
		return 1
	}
	return 0
}

// An evaluation's loaded labels and inputs.
type evaluation struct {
	labels    labelSet
	labelsSum string
	files     map[string][]byte // inputs/NAME
	avail     map[string]map[string]availability
}

// availability is what one source of one case's inputs includes: its
// indexed lines (or entry lines) and their text, its original length, and,
// for a manifest or lockfile, each line's changed entries as identities.
type availability struct {
	lines   map[int]string
	count   int
	entries map[int][]string
}

var (
	caseRE  = regexp.MustCompile(`^case-[a-z]$`)
	queryRE = regexp.MustCompile(`^[a-z][0-9]{1,2}$`)
	fileRE  = regexp.MustCompile(`^case-[a-z]-(failed|baseline|supplement)\.json$`)
)

func load(dir string) (*evaluation, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "queries.json"))
	if err != nil {
		return nil, errors.New("cannot read queries.json")
	}
	ev := &evaluation{files: map[string][]byte{}, avail: map[string]map[string]availability{}}
	sum := sha256.Sum256(raw)
	ev.labelsSum = hex.EncodeToString(sum[:])
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(&ev.labels) != nil || ev.labels.Schema != labelSchema {
		return nil, errors.New("queries.json is not a " + labelSchema + " label set")
	}
	entries, err := os.ReadDir(filepath.Join(dir, "inputs"))
	if err != nil {
		return nil, errors.New("cannot read the inputs directory")
	}
	for _, e := range entries {
		if !fileRE.MatchString(e.Name()) {
			return nil, fmt.Errorf("unexpected input %q", e.Name())
		}
		b, err := os.ReadFile(filepath.Join(dir, "inputs", e.Name()))
		if err != nil {
			return nil, fmt.Errorf("cannot read input %q", e.Name())
		}
		ev.files[e.Name()] = b
	}
	if err := ev.validate(); err != nil {
		return nil, err
	}
	return ev, nil
}

func (ev *evaluation) caseInputs(id string) (f, b, s []byte) {
	return ev.files[id+"-failed.json"], ev.files[id+"-baseline.json"], ev.files[id+"-supplement.json"]
}

func key(input, side, source string) string { return input + "|" + side + "|" + source }

// validate checks the labels before anything is ranked: every case has its
// three inputs, every span names a source that exists, a relevant span covers
// only indexed lines, a forbidden span only lines that are not indexed, and
// no diagnosis name appears in an input or a question.
func (ev *evaluation) validate() error {
	seenCase, seenQuery := map[string]bool{}, map[string]bool{}
	var questions []string
	for _, c := range ev.labels.Cases {
		if !caseRE.MatchString(c.ID) || seenCase[c.ID] || c.Diagnosis == "" || len(c.Queries) == 0 {
			return fmt.Errorf("case %q is malformed or repeated", c.ID)
		}
		seenCase[c.ID] = true
		f, b, s := ev.caseInputs(c.ID)
		if f == nil || b == nil || s == nil {
			return fmt.Errorf("case %q lacks an input", c.ID)
		}
		av, err := available(f, b, s)
		if err != nil {
			return fmt.Errorf("case %q: %v", c.ID, err)
		}
		ev.avail[c.ID] = av
		for _, q := range c.Queries {
			if !queryRE.MatchString(q.ID) || seenQuery[q.ID] || q.Question == "" || len(q.Relevant) == 0 {
				return fmt.Errorf("query %q is malformed or repeated", q.ID)
			}
			seenQuery[q.ID] = true
			questions = append(questions, q.Question)
			for _, sp := range q.Relevant {
				if err := checkSpan(av, sp, true); err != nil {
					return fmt.Errorf("query %s: %v", q.ID, err)
				}
			}
		}
	}
	for _, n := range ev.labels.Negatives {
		if !queryRE.MatchString(n.ID) || seenQuery[n.ID] || n.Question == "" {
			return fmt.Errorf("negative %q is malformed or repeated", n.ID)
		}
		seenQuery[n.ID] = true
		questions = append(questions, n.Question)
		switch {
		case n.Kind == "mismatched_inputs":
			if len(n.Inputs) != 3 || n.ExpectRefusal == "" || n.Case != "" {
				return fmt.Errorf("negative %s is malformed", n.ID)
			}
			for _, name := range n.Inputs {
				if ev.files[name] == nil {
					return fmt.Errorf("negative %s names a missing input", n.ID)
				}
			}
		case n.Kind == "withheld_lines" || n.Kind == "omitted_lines" || n.Kind == "across_gap" || n.Kind == "redaction_marker":
			av := ev.avail[n.Case]
			if av == nil || len(n.Inputs) != 0 || n.ExpectRefusal != "" || (len(n.Forbidden) == 0) == (n.ExpectMatched == nil) {
				return fmt.Errorf("negative %s is malformed", n.ID)
			}
			for _, sp := range n.Forbidden {
				if err := checkSpan(av, sp, false); err != nil {
					return fmt.Errorf("negative %s: %v", n.ID, err)
				}
				// A gap lies between included lines, or nothing could cross it.
				a := av[key(sp.Input, sp.Side, sp.Source)]
				_, before := a.lines[sp.Start-1]
				_, after := a.lines[sp.End+1]
				if n.Kind == "across_gap" && !(before && after) {
					return fmt.Errorf("negative %s: a gap needs included lines on both sides", n.ID)
				}
			}
		default:
			return fmt.Errorf("negative %s has an unknown kind", n.ID)
		}
	}
	for _, c := range ev.labels.Cases {
		d := strings.ToLower(c.Diagnosis)
		for name, b := range ev.files {
			if bytes.Contains(bytes.ToLower(b), []byte(d)) {
				return fmt.Errorf("the diagnosis name of %s appears in input %s", c.ID, name)
			}
		}
		for _, q := range questions {
			if strings.Contains(strings.ToLower(q), d) {
				return fmt.Errorf("the diagnosis name of %s appears in a question", c.ID)
			}
		}
	}
	return nil
}

var sourceOf = map[string]map[string][]string{
	"failed_bundle":    {"failed": {"failed.job_log"}},
	"success_artifact": {"baseline": {"baseline.job_log"}},
	"source_context":   {"failed": {"workflow", "manifest", "lockfile"}, "baseline": {"workflow", "manifest", "lockfile"}},
}

func checkSpan(av map[string]availability, sp labelSpan, relevant bool) error {
	ok := false
	for _, s := range sourceOf[sp.Input][sp.Side] {
		ok = ok || s == sp.Source
	}
	a, found := av[key(sp.Input, sp.Side, sp.Source)]
	if !ok || !found || sp.Start < 1 || sp.End < sp.Start || sp.End > a.count || sp.Note == "" {
		return fmt.Errorf("span %s %d-%d names no source line", key(sp.Input, sp.Side, sp.Source), sp.Start, sp.End)
	}
	for n := sp.Start; n <= sp.End; n++ {
		if _, in := a.lines[n]; in != relevant {
			if relevant {
				return fmt.Errorf("relevant span %s %d-%d covers a line that is not indexed", key(sp.Input, sp.Side, sp.Source), sp.Start, sp.End)
			}
			return fmt.Errorf("forbidden span %s %d-%d covers an indexed line", key(sp.Input, sp.Side, sp.Source), sp.Start, sp.End)
		}
	}
	return nil
}

// available reads, independently of the retrieve package, which lines each
// source of one case's inputs includes. Entry lines map to no text.
func available(f, b, s []byte) (map[string]availability, error) {
	out := map[string]availability{}
	for _, side := range []struct {
		raw          []byte
		input, label string
	}{{f, "failed_bundle", "failed"}, {b, "success_artifact", "baseline"}} {
		var doc struct {
			Sources []struct {
				ID, Kind  string
				LineCount int `json:"line_count"`
				Lines     []struct {
					N    int
					Text string
				}
			}
		}
		if json.Unmarshal(side.raw, &doc) != nil {
			return nil, errors.New("an input is not JSON")
		}
		for _, src := range doc.Sources {
			if src.Kind != "job_log" {
				continue
			}
			a := availability{lines: map[int]string{}, count: src.LineCount}
			for _, l := range src.Lines {
				a.lines[l.N] = l.Text
			}
			out[key(side.input, side.label, src.ID)] = a
		}
	}
	type sideEntry struct {
		Line      int             `json:"line"`
		Value     json.RawMessage `json:"value"`
		Version   json.RawMessage `json:"version"`
		Resolved  json.RawMessage `json:"resolved"`
		Integrity json.RawMessage `json:"integrity"`
		Link      *bool           `json:"link"`
	}
	type change struct {
		Section, Change  string
		Name, Path       json.RawMessage
		Fields           []string
		Failed, Baseline *sideEntry
	}
	var sup struct {
		Files []struct {
			Role, Side string
			LineCount  int `json:"line_count"`
		}
		Workflow struct {
			Lines []struct {
				Side string
				Line int
				Text json.RawMessage // a string, or {"withheld": reason}
			}
		}
		Manifest struct {
			Changes []change
		}
		Lockfile struct {
			Changes []change
		}
	}
	if json.Unmarshal(s, &sup) != nil {
		return nil, errors.New("the supplement is not JSON")
	}
	for _, f := range sup.Files {
		out[key("source_context", f.Side, f.Role)] = availability{lines: map[int]string{}, count: f.LineCount, entries: map[int][]string{}}
	}
	for _, l := range sup.Workflow.Lines {
		var text string
		if a, ok := out[key("source_context", l.Side, "workflow")]; ok && json.Unmarshal(l.Text, &text) == nil {
			a.lines[l.Line] = text
		}
	}
	for role, changes := range map[string][]change{"manifest": sup.Manifest.Changes, "lockfile": sup.Lockfile.Changes} {
		for _, c := range changes {
			for side, e := range map[string]*sideEntry{"failed": c.Failed, "baseline": c.Baseline} {
				if a, ok := out[key("source_context", side, role)]; ok && e != nil {
					a.lines[e.Line] = ""
					id := entryID(role, c.Section, c.Change, rawKept(c.Name), rawKept(c.Path), rawKept(e.Value), rawKept(e.Version), rawKept(e.Resolved),
						rawKept(e.Integrity), strings.Join(c.Fields, ","), linkText(e.Link))
					a.entries[e.Line] = append(a.entries[e.Line], id)
				}
			}
		}
	}
	return out, nil
}

// rawKept reads a supplement string: its text, "withheld:" and the reason,
// or "" when absent.
func rawKept(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var w struct {
		Withheld string `json:"withheld"`
	}
	json.Unmarshal(raw, &w)
	return "withheld:" + w.Withheld
}

// cardKept reads a card's string the same way.
func cardKept(k *source.Kept) string {
	switch {
	case k == nil:
		return ""
	case k.Withheld != "":
		return "withheld:" + k.Withheld
	}
	return k.Text
}

// linkText reads a lockfile entry's link flag: "true", "false", or "" when
// absent.
func linkText(b *bool) string {
	if b == nil {
		return ""
	}
	return fmt.Sprint(*b)
}

// entryID identifies a changed entry by everything a card shows of it.
func entryID(role, section, change, name, path, value, version, resolved, integrity, fields, link string) string {
	if role == "manifest" {
		return strings.Join([]string{role, section, change, name, value}, "\x00")
	}
	return strings.Join([]string{role, change, path, version, resolved, integrity, fields, link}, "\x00")
}

func overlaps(c retrieve.Card, sp labelSpan) bool {
	return c.Input == sp.Input && c.Side == sp.Side && c.Source == sp.Source && c.Span.Start <= sp.End && sp.Start <= c.Span.End
}

func round4(x float64) float64 { return math.Round(x*1e4) / 1e4 }

func ref(sp labelSpan) SpanRef {
	return SpanRef{Input: sp.Input, Side: sp.Side, Source: sp.Source, Start: sp.Start, End: sp.End}
}

// built is one question's views: ranked with k = 50 and the default k.
type built struct {
	v       *retrieve.View
	raw     []byte
	defView *retrieve.View
	defRaw  []byte
}

// build makes both views and checks the properties every view must have:
// the same bytes when built again, a passing Check, the default view as the
// first cards of the ranked one, and citations that match the inputs.
func (ev *evaluation) build(c string, question string, ck *Checks, ok *bool) (*built, error) {
	return ev.buildWith(retrieve.Build, c, question, ck, ok)
}

// builder is retrieve.Build or retrieve.BuildV1.
type builder func(f, b, s []byte, question string, k int) (*retrieve.View, []byte, error)

// buildWith is build, in the contract version of the given builder.
func (ev *evaluation) buildWith(builder builder, c string, question string, ck *Checks, ok *bool) (*built, error) {
	f, b, s := ev.caseInputs(c)
	v, raw, err := builder(f, b, s, question, retrieve.MaxK)
	if err != nil {
		return nil, fmt.Errorf("a question of %s gave no view", c)
	}
	_, again, _ := builder(f, b, s, question, retrieve.MaxK)
	dv, draw, err := builder(f, b, s, question, retrieve.DefaultK)
	if err != nil {
		return nil, fmt.Errorf("a question of %s gave no default view", c)
	}
	ck.Views += 2
	if !bytes.Equal(raw, again) {
		ck.Deterministic, *ok = false, false
	}
	if retrieve.Check(raw, f, b, s) != nil || retrieve.Check(draw, f, b, s) != nil {
		ck.ChecksPassed, *ok = false, false
	}
	prefix := dv.Ranking.Matched == v.Ranking.Matched && len(dv.Cards) == min(len(v.Cards), retrieve.DefaultK)
	for i := 0; prefix && i < len(dv.Cards); i++ {
		x, _ := json.Marshal(dv.Cards[i])
		y, _ := json.Marshal(v.Cards[i])
		prefix = bytes.Equal(x, y)
	}
	if !prefix {
		ck.DefaultViewPrefix, *ok = false, false
	}
	av := ev.avail[c]
	for _, card := range v.Cards {
		ck.CardsCited++
		if !cited(av, card) {
			ck.CitationsInvalid++
			*ok = false
		}
	}
	return &built{v: v, raw: raw, defView: dv, defRaw: draw}, nil
}

// cited reports whether a card's span and lines are what the inputs hold:
// consecutive indexed lines with the same text, or one changed entry's line.
func cited(av map[string]availability, c retrieve.Card) bool {
	a, ok := av[key(c.Input, c.Side, c.Source)]
	if !ok || c.Span.Start < 1 || c.Span.End < c.Span.Start {
		return false
	}
	if c.Entry != nil {
		e := c.Entry
		id := entryID(c.Source, e.Section, e.Change, cardKept(e.Name), cardKept(e.Path), cardKept(e.Value), cardKept(e.Version), cardKept(e.Resolved),
			cardKept(e.Integrity), strings.Join(e.Fields, ","), linkText(e.Link))
		found := false
		for _, have := range a.entries[c.Span.Start] {
			found = found || have == id
		}
		return found && c.Span.End == c.Span.Start && len(c.Lines) == 0
	}
	if len(c.Lines) != c.Span.End-c.Span.Start+1 {
		return false
	}
	for i, l := range c.Lines {
		text, in := a.lines[c.Span.Start+i]
		if !in || l.N != c.Span.Start+i || l.Text != text {
			return false
		}
	}
	return true
}

func (ev *evaluation) report() (*Report, bool, error) {
	ok := true
	rep := &Report{Schema: reportSchema, About: About, QueriesSHA256: ev.labelsSum, Limits: Limits,
		Ranker: Ranker{Tokenizer: retrieve.Tokenizer, PassageLines: retrieve.PassageLines, K1: retrieve.K1, B: retrieve.B,
			RankedK: retrieve.MaxK, DefaultK: retrieve.DefaultK},
		Failures: []Failure{}, Checks: Checks{Deterministic: true, ChecksPassed: true, DefaultViewPrefix: true}}
	for _, name := range sortedKeys(ev.files) {
		sum := sha256.Sum256(ev.files[name])
		rep.Inputs = append(rep.Inputs, FileHash{Name: "inputs/" + name, SHA256: hex.EncodeToString(sum[:])})
	}
	forged := map[string]*ForgeryCount{}
	var all []QueryResult
	for _, c := range ev.labels.Cases {
		cr := CaseResult{ID: c.ID}
		for _, q := range c.Queries {
			bv, err := ev.build(c.ID, q.Question, &rep.Checks, &ok)
			if err != nil {
				return nil, false, err
			}
			qr := score(q, bv.v)
			for _, sr := range qr.Spans {
				if sr.FirstRank == nil || *sr.FirstRank > retrieve.DefaultK {
					rep.Failures = append(rep.Failures, Failure{Case: c.ID, Query: q.ID, Span: sr.SpanRef, FirstRank: sr.FirstRank})
				}
			}
			cr.Queries = append(cr.Queries, qr)
			f, b, s := ev.caseInputs(c.ID)
			if !forge(bv.defRaw, f, b, s, forged) {
				ok = false
			}
		}
		cr.Metrics = average(cr.Queries)
		all = append(all, cr.Queries...)
		rep.Cases = append(rep.Cases, cr)
	}
	rep.Overall = average(all)
	for _, kind := range forgeryKinds {
		if fc := forged[kind]; fc != nil {
			rep.Forgeries = append(rep.Forgeries, *fc)
			if fc.Detected != fc.Attempted {
				ok = false
			}
		}
	}
	for _, n := range ev.labels.Negatives {
		nr, err := ev.negative(n, &rep.Checks, &ok)
		if err != nil {
			return nil, false, err
		}
		ok = ok && nr.Passed
		rep.Negatives = append(rep.Negatives, nr)
	}
	return rep, ok, nil
}

func (ev *evaluation) negative(n negative, ck *Checks, ok *bool) (NegativeResult, error) {
	nr := NegativeResult{ID: n.ID, Kind: n.Kind}
	if n.Kind == "mismatched_inputs" {
		_, _, err := retrieve.Build(ev.files[n.Inputs[0]], ev.files[n.Inputs[1]], ev.files[n.Inputs[2]], n.Question, retrieve.DefaultK)
		var r *retrieve.Refusal
		if errors.As(err, &r) {
			nr.Refusal = r.Code
		}
		nr.Passed = nr.Refusal == n.ExpectRefusal
		return nr, nil
	}
	bv, err := ev.build(n.Case, n.Question, ck, ok)
	if err != nil {
		return nr, err
	}
	nr.Matched, nr.Listed = &bv.v.Ranking.Matched, &bv.v.Ranking.Listed
	nr.Passed = true
	if n.ExpectMatched != nil {
		nr.Passed = bv.v.Ranking.Matched == *n.ExpectMatched
	}
	// Every forbidden span needs its own listed neighbour.
	every := len(n.Forbidden) > 0
	for _, sp := range n.Forbidden {
		neighbour := false
		for _, card := range bv.v.Cards {
			if overlaps(card, sp) {
				nr.Passed = false
			}
			same := card.Input == sp.Input && card.Side == sp.Side && card.Source == sp.Source
			neighbour = neighbour || (same && (card.Span.End == sp.Start-1 || card.Span.Start == sp.End+1))
		}
		every = every && neighbour
	}
	if len(n.Forbidden) > 0 {
		nr.NeighbourListed = &every
		nr.Passed = nr.Passed && every
	}
	return nr, nil
}

// score measures one question's ranked view against its labels.
func score(q query, v *retrieve.View) QueryResult {
	qr := QueryResult{ID: q.ID, Passages: v.Index.Passages, Matched: v.Ranking.Matched, Relevant: len(q.Relevant), Top: []CardRef{}}
	first := 0
	for _, sp := range q.Relevant {
		r := 0
		for _, c := range v.Cards {
			if overlaps(c, sp) {
				r = c.Rank
				break
			}
		}
		if r > 0 && (first == 0 || r < first) {
			first = r
		}
		for _, k := range cutoffs {
			if r > 0 && r <= k {
				*hitsAt(&qr.Hits, k)++
			}
		}
		qr.Spans = append(qr.Spans, SpanResult{SpanRef: ref(sp), FirstRank: rankOrNull(r)})
	}
	qr.FirstHitRank = rankOrNull(first)
	for _, c := range v.Cards {
		if c.Rank > 5 {
			break
		}
		hit := false
		for _, sp := range q.Relevant {
			hit = hit || overlaps(c, sp)
		}
		qr.Top = append(qr.Top, CardRef{Rank: c.Rank, Score: c.Score, Input: c.Input, Side: c.Side, Source: c.Source,
			Start: c.Span.Start, End: c.Span.End, Hit: hit})
	}
	return qr
}

// rankOrNull gives nil for rank 0, which means that no listed card hits.
func rankOrNull(r int) *int {
	if r == 0 {
		return nil
	}
	return &r
}

func hitsAt(h *Hits, k int) *int {
	switch k {
	case 1:
		return &h.At1
	case 3:
		return &h.At3
	case 5:
		return &h.At5
	}
	return &h.At10
}

// average macro-averages the questions' recall and reciprocal rank.
func average(qs []QueryResult) Metrics {
	m := Metrics{Queries: len(qs)}
	if len(qs) == 0 {
		return m
	}
	var r [4]float64
	mrr := 0.0
	for _, q := range qs {
		for i, k := range cutoffs {
			r[i] += float64(*hitsAt(&q.Hits, k)) / float64(q.Relevant)
		}
		if q.FirstHitRank != nil && *q.FirstHitRank <= 10 {
			mrr += 1 / float64(*q.FirstHitRank)
		}
	}
	n := float64(len(qs))
	m.RecallAt = At{At1: round4(r[0] / n), At3: round4(r[1] / n), At5: round4(r[2] / n), At10: round4(r[3] / n)}
	m.MRRAt10 = round4(mrr / n)
	return m
}

var forgeryKinds = []string{"line_text", "span", "side", "score", "invented_line", "coverage", "dropped_card", "order", "statement"}

// forge alters one view in each of forgeryKinds' ways, re-encodes it
// canonically, and counts how many retrieve.Check finds. It returns false
// when the view does not survive a decode and re-encode unchanged, which
// would make a forgery's detection meaningless.
func forge(raw, f, b, s []byte, counts map[string]*ForgeryCount) bool {
	decode := func() *retrieve.View {
		var v retrieve.View
		if json.Unmarshal(raw, &v) != nil {
			return nil
		}
		return &v
	}
	if v := decode(); v == nil {
		return false
	} else if again, err := retrieve.Encode(v); err != nil || !bytes.Equal(again, raw) {
		return false
	}
	for _, kind := range forgeryKinds {
		v := decode()
		if !alter(v, kind) {
			continue
		}
		forgedRaw, err := retrieve.Encode(v)
		if err != nil || bytes.Equal(forgedRaw, raw) {
			continue
		}
		fc := counts[kind]
		if fc == nil {
			fc = &ForgeryCount{Kind: kind}
			counts[kind] = fc
		}
		fc.Attempted++
		if p := retrieve.Check(forgedRaw, f, b, s); len(p) > 0 && p[0].Code == "view_mismatch" {
			fc.Detected++
		}
	}
	return true
}

// alter applies one forgery, or returns false when the view has nothing it
// applies to.
func alter(v *retrieve.View, kind string) bool {
	if len(v.Cards) == 0 {
		return false
	}
	c := &v.Cards[0]
	switch kind {
	case "line_text":
		for i := range v.Cards {
			if len(v.Cards[i].Lines) > 0 {
				v.Cards[i].Lines[0].Text += " edited"
				return true
			}
		}
		return false
	case "span":
		c.Span.End++
	case "side":
		c.Side = map[string]string{"failed": "baseline", "baseline": "failed"}[c.Side]
	case "score":
		c.Score += 0.5
	case "invented_line":
		for i := range v.Cards {
			if v.Cards[i].Input != "source_context" {
				d := &v.Cards[i]
				d.Lines = append(d.Lines, retrieve.Line{N: d.Span.End + 1, Text: "invented line"})
				d.Span.End++
				return true
			}
		}
		return false
	case "coverage":
		if c.Coverage.Before != nil {
			c.Coverage.Before = nil
		} else {
			c.Coverage.Before = &retrieve.Edge{State: "continues"}
		}
	case "dropped_card":
		v.Cards = v.Cards[:len(v.Cards)-1]
		v.Ranking.Listed--
	case "order":
		if len(v.Cards) < 2 {
			return false
		}
		v.Cards[0], v.Cards[1] = v.Cards[1], v.Cards[0]
	case "statement":
		v.Statements = append([]string{"Scores are the probability that a passage caused the failure."}, v.Statements[1:]...)
	}
	return true
}

// rankings gives every question's full ranking for check_ranking.py.
func (ev *evaluation) rankings() ([]Ranking, error) {
	out := []Ranking{}
	add := func(c, id, question string) error {
		f, b, s := ev.caseInputs(c)
		v, _, err := retrieve.Build(f, b, s, question, retrieve.MaxK)
		if err != nil {
			return fmt.Errorf("a question of %s gave no view", c)
		}
		r := Ranking{Case: c, Query: id, Question: question, Passages: v.Index.Passages, Matched: v.Ranking.Matched, Cards: [][]string{}}
		for _, card := range v.Cards {
			r.Cards = append(r.Cards, []string{card.Input, card.Side, card.Source, fmt.Sprint(card.Span.Start), fmt.Sprint(card.Span.End),
				fmt.Sprintf("%.6f", card.Score)})
		}
		out = append(out, r)
		return nil
	}
	for _, c := range ev.labels.Cases {
		for _, q := range c.Queries {
			if err := add(c.ID, q.ID, q.Question); err != nil {
				return nil, err
			}
		}
	}
	for _, n := range ev.labels.Negatives {
		if n.Case != "" {
			if err := add(n.Case, n.ID, n.Question); err != nil {
				return nil, err
			}
		}
	}
	return out, nil
}

func sortedKeys(m map[string][]byte) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
