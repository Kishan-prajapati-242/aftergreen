package retrieve

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"aftergreen/collector/github"
	"aftergreen/collector/logbundle"
	"aftergreen/collector/source"
)

// Expectations worked out from contracts/retrieval-v0.md, not taken from the
// code's output. The inputs are the synthetic pair of
// contracts/cases-pair-comparison-v0 and supplements built from the synthetic
// sources of contracts/cases-source-context-v0; none comes from GitHub.

func TestTokens(t *testing.T) {
	for _, tc := range []struct {
		text string
		log  bool
		want []string
	}{
		{"2026-11-02T10:00:11.0000000Z npm error code ERESOLVE", true, []string{"npm", "error", "code", "eresolve"}},
		{"2026-11-02T10:00:11Z Error: x", true, []string{"error"}}, // "x" is one character
		{"2026-11-02T10:00:11Z kept", false, []string{"2026", "11", "02t10", "00", "11z", "kept"}},
		{"run: curl [REDACTED:url-userinfo]@example.com/hook", false, []string{"run", "curl", "example", "com", "hook"}},
		{"node-version: 20 // TS2345 ünïcode", false, []string{"node", "version", "20", "ts2345", "ünïcode"}},
		{strings.Repeat("a", 64) + " " + strings.Repeat("b", 65), false, []string{strings.Repeat("a", 64)}},
		{"[REDACTED:unclosed text", false, []string{"redacted", "unclosed", "text"}},
		// Only the rules' form is a marker: a rule name of lower-case letters
		// and digits in hyphen-joined parts. Other bracketed text is words.
		{"npm [REDACTED: eresolve] fail", true, []string{"npm", "redacted", "eresolve", "fail"}},
		{"a [REDACTED:Bad_Rule] b", false, []string{"redacted", "bad", "rule"}},
		{"x[REDACTED:github-token]y z9 [REDACTED:-x-]", false, []string{"z9", "redacted"}},
	} {
		if got := tokens(tc.text, tc.log); !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%q: %q; want %q", tc.text, got, tc.want)
		}
	}
}

func TestQuestionTokens(t *testing.T) {
	got, ok := questionTokens("Why did npm ci fail? npm ERESOLVE")
	if want := []string{"ci", "did", "eresolve", "fail", "npm", "why"}; !ok || !reflect.DeepEqual(got, want) {
		t.Errorf("%q %v", got, ok)
	}
	for name, q := range map[string]string{
		"empty":     "",
		"too long":  strings.Repeat("a", MaxQuestionBytes+1),
		"a control": "npm\terror",
		"no token":  "? ! .",
		"too many tokens": strings.TrimSpace(strings.Repeat("ab ", 0) + func() string {
			var b strings.Builder
			for i := 0; i < 65; i++ {
				fmt.Fprintf(&b, "w%d ", i)
			}
			return b.String()
		}()),
		"not UTF-8": "caf\xe9",
	} {
		if _, ok := questionTokens(q); ok {
			t.Errorf("%s: accepted", name)
		}
	}
}

func logOf(lines []int, lineCount int, extent string, omitted ...[3]any) *logSource {
	s := &logSource{ID: "failed.job_log", Kind: "job_log", Status: "present", Extent: extent, LineCount: lineCount}
	for _, n := range lines {
		s.Lines = append(s.Lines, struct {
			N    int    `json:"n"`
			Text string `json:"text"`
		}{n, fmt.Sprintf("2026-11-02T10:00:00Z line %d", n)})
	}
	for _, o := range omitted {
		s.Omitted = append(s.Omitted, struct {
			Start  int    `json:"start"`
			End    int    `json:"end"`
			Reason string `json:"reason"`
		}{o[0].(int), o[1].(int), o[2].(string)})
	}
	return s
}

func span(a, b int) []int {
	var out []int
	for n := a; n <= b; n++ {
		out = append(out, n)
	}
	return out
}

// Passages never cross an omitted line; edges say what lies next to them.
func TestLogPassages(t *testing.T) {
	s := logOf(append(span(1, 3), span(5, 14)...), 20, "complete", [3]any{4, 4, "redacted"}, [3]any{15, 20, "outside_selected_span"})
	ps := logPassages(s, "failed_bundle", "failed")
	type got struct {
		start, end    int
		before, after Edge
	}
	var g []got
	for _, p := range ps {
		g = append(g, got{p.start, p.end, *p.cov.Before, *p.cov.After})
	}
	want := []got{
		{1, 3, Edge{State: "start_of_log"}, Edge{State: "omitted", Reason: "redacted", Lines: 1}},
		{5, 12, Edge{State: "omitted", Reason: "redacted", Lines: 1}, Edge{State: "continues"}},
		{13, 14, Edge{State: "continues"}, Edge{State: "omitted", Reason: "outside_selected_span", Lines: 6}},
	}
	if !reflect.DeepEqual(g, want) {
		t.Errorf("passages %+v; want %+v", g, want)
	}
	// A cut log: its last passage ends where nothing more was received.
	s = logOf(span(1, 5), 5, "prefix")
	ps = logPassages(s, "failed_bundle", "failed")
	if len(ps) != 1 || ps[0].cov.After.State != "not_received" || !*ps[0].cov.LastLineMayBeCut || *ps[0].cov.RedactedInline {
		t.Errorf("a cut log: %+v", ps[0].cov)
	}
	if ps := logPassages(&logSource{Status: "missing"}, "failed_bundle", "failed"); ps != nil {
		t.Error("a missing log gave passages")
	}
}

func TestRankBM25(t *testing.T) {
	ps := []passage{
		{input: "failed_bundle", side: "failed", source: "a", start: 1, tokens: []string{"alpha", "beta"}},
		{input: "failed_bundle", side: "failed", source: "a", start: 9, tokens: []string{"alpha", "alpha", "gamma"}},
		{input: "failed_bundle", side: "failed", source: "a", start: 17, tokens: []string{"gamma", "delta", "epsilon"}},
		{input: "failed_bundle", side: "failed", source: "a", start: 25, tokens: []string{"zeta"}},
	}
	// Scores computed separately from the formula of section 4, with a
	// Python script that was not kept. The fourth passage matches no word.
	ps = ps[:3]
	cards, matched, _ := rank(ps, []string{"alpha", "gamma"}, 10)
	var got []float64
	var starts []int
	for _, c := range cards {
		got = append(got, c.Score)
		starts = append(starts, c.Span.Start)
	}
	if matched != 3 || !reflect.DeepEqual(got, []float64{1.071445, 0.523548, 0.447139}) || !reflect.DeepEqual(starts, []int{9, 1, 17}) {
		t.Errorf("matched %d, scores %v, starts %v", matched, got, starts)
	}
	if !reflect.DeepEqual(cards[0].MatchedTerms, []string{"alpha", "gamma"}) || !reflect.DeepEqual(cards[1].MatchedTerms, []string{"alpha"}) {
		t.Errorf("terms %v %v", cards[0].MatchedTerms, cards[1].MatchedTerms)
	}
	// Only passages with a score above 0 are ranked, and k bounds the list.
	ps = append(ps, passage{input: "failed_bundle", side: "failed", source: "a", start: 25, tokens: []string{"zeta"}})
	cards, matched, _ = rank(ps, []string{"alpha", "gamma"}, 2)
	if matched != 3 || len(cards) != 2 || cards[1].Rank != 2 {
		t.Errorf("top 2: matched %d, %d cards", matched, len(cards))
	}
}

// Equal scores are ordered by input, side, source kind and first line.
func TestRankTies(t *testing.T) {
	tok := []string{"same"}
	// Two manifest entries on one line, as in a one-line package.json, tie on
	// every key but the passage number.
	ps := []passage{
		{input: "source_context", side: "failed", kind: kindManifest, start: 3, tokens: tok, path: "#1"},
		{input: "source_context", side: "failed", kind: kindWorkflow, start: 9, tokens: tok},
		{input: "success_artifact", side: "baseline", kind: kindLog, start: 1, tokens: tok},
		{input: "failed_bundle", side: "failed", kind: kindLog, start: 7, tokens: tok},
		{input: "failed_bundle", side: "failed", kind: kindLog, start: 2, tokens: tok},
		{input: "source_context", side: "baseline", kind: kindWorkflow, start: 1, tokens: tok},
		{input: "source_context", side: "failed", kind: kindManifest, start: 3, tokens: tok, path: "#2"},
	}
	cards, _, _ := rank(ps, tok, 10)
	var order []string
	for _, c := range cards {
		order = append(order, fmt.Sprintf("%s/%s/%d%s", c.Input, c.Side, c.Span.Start, c.Path))
	}
	want := []string{"failed_bundle/failed/2", "failed_bundle/failed/7", "success_artifact/baseline/1",
		"source_context/failed/9", "source_context/failed/3#1", "source_context/failed/3#2", "source_context/baseline/1"}
	if !reflect.DeepEqual(order, want) {
		t.Errorf("order %v; want %v", order, want)
	}
}

// The synthetic pair inputs, and a supplement built for them from the
// synthetic sources of one source context case.
const (
	pairInputs  = "../../contracts/cases-pair-comparison-v0/inputs"
	sourceCases = "../../contracts/cases-source-context-v0"
)

func readFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func gitBlobID(b []byte) string {
	h := sha1.New()
	fmt.Fprintf(h, "blob %d\x00", len(b))
	h.Write(b)
	return hex.EncodeToString(h.Sum(nil))
}

var fileNames = map[string]string{"workflow": "workflow.yml", "manifest": "package.json", "lockfile": "package-lock.json"}

// supplementFor builds a supplement for the bound pair from a source case's
// files: each role is requested when its file exists on a side.
func supplementFor(t *testing.T, failed, baseline []byte, caseDir string) []byte {
	t.Helper()
	in, err := source.Bind(failed, baseline)
	if err != nil {
		t.Fatal(err)
	}
	paths := map[string]string{"workflow": in.FailedWorkflow, "manifest": "", "lockfile": ""}
	f := &github.SourceFetch{RepositoryChecked: true, Requests: []*github.Request{}}
	for _, side := range []string{"failed", "baseline"} {
		res := github.SourceSideResult{Name: side, Commit: map[string]string{"failed": in.Failed.HeadSHA, "baseline": in.Baseline.HeadSHA}[side],
			Tree: strings.Repeat(map[string]string{"failed": "f", "baseline": "b"}[side], 40), Revision: "resolved"}
		for _, role := range []string{"workflow", "manifest", "lockfile"} {
			data, err := os.ReadFile(filepath.Join(caseDir, side, fileNames[role]))
			switch {
			case err == nil:
				p := map[string]string{"workflow": in.FailedWorkflow, "manifest": "package.json", "lockfile": "package-lock.json"}[role]
				if role != "workflow" {
					paths[role] = p
				}
				res.Files = append(res.Files, github.SourceFile{Role: role, Path: p, Status: "fetched", Mode: "100644", BlobSHA: gitBlobID(data), Size: int64(len(data)), Bytes: data})
			case errors.Is(err, fs.ErrNotExist):
				res.Files = append(res.Files, github.SourceFile{Role: role, Status: "not_requested"})
			default:
				t.Fatal(err)
			}
		}
		f.Sides = append(f.Sides, res)
	}
	_, raw, err := source.Build(in, paths["manifest"], paths["lockfile"], f, time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func npmPair(t *testing.T) ([]byte, []byte) {
	return readFile(t, filepath.Join(pairInputs, "npm-failure-failed.json")), readFile(t, filepath.Join(pairInputs, "npm-failure-baseline.json"))
}

func TestBuildFindsTheFailure(t *testing.T) {
	f, b := npmPair(t)
	sup := supplementFor(t, f, b, filepath.Join(sourceCases, "sources", "npm-step-change"))
	v, raw, err := Build(f, b, sup, "npm error ERESOLVE could not resolve", 5)
	if err != nil {
		t.Fatal(err)
	}
	c := v.Cards[0]
	// The failed log's 20 lines are all included: passages 1-8, 9-16, 17-20.
	if c.Input != "failed_bundle" || c.Side != "failed" || c.Source != "failed.job_log" || c.Span != (Span{9, 16}) ||
		c.Coverage.Before.State != "continues" || c.Coverage.After.State != "continues" || c.Coverage.Extent != "complete" {
		t.Fatalf("the first card: %+v", c)
	}
	var bundle struct {
		Sources []logSource `json:"sources"`
	}
	json.Unmarshal(f, &bundle)
	for _, l := range c.Lines {
		if l.Text != bundle.Sources[0].Lines[l.N-1].Text {
			t.Errorf("line %d is not the bundle's text", l.N)
		}
	}
	if !reflect.DeepEqual(v.Statements, Statements) || v.Inputs.Failed.EvidenceSHA256 == "" || v.Inputs.Supplement.Schema != source.Schema ||
		v.Inputs.Failed.EvidenceClass != "simulated" || v.Inputs.Baseline.EvidenceClass != "simulated" {
		t.Errorf("view header %+v", v.Inputs)
	}
	// Each source's state is given, whether or not it has passages.
	want := []SourceCount{
		{Input: "failed_bundle", Side: "failed", Source: "failed.job_log", Status: "present", Extent: "complete"},
		{Input: "success_artifact", Side: "baseline", Source: "baseline.job_log", Status: "present", Extent: "complete"},
		{Input: "source_context", Side: "failed", Source: "workflow", Status: "compared", FileStatus: "fetched"},
		{Input: "source_context", Side: "baseline", Source: "workflow", Status: "compared", FileStatus: "fetched"},
		{Input: "source_context", Side: "failed", Source: "manifest", Status: "compared", FileStatus: "fetched"},
		{Input: "source_context", Side: "baseline", Source: "manifest", Status: "compared", FileStatus: "fetched"},
		{Input: "source_context", Side: "failed", Source: "lockfile", Status: "compared", FileStatus: "fetched"},
		{Input: "source_context", Side: "baseline", Source: "lockfile", Status: "compared", FileStatus: "fetched"},
	}
	if len(v.Index.Sources) != len(want) || v.Inputs.Supplement.Requests != 0 {
		t.Fatalf("%d source rows, %d requests", len(v.Index.Sources), v.Inputs.Supplement.Requests)
	}
	for i := range v.Index.Sources {
		got := v.Index.Sources[i]
		got.Passages, got.Lines = 0, 0
		if got != want[i] {
			t.Errorf("source row %d: %+v", i, v.Index.Sources[i])
		}
	}
	// Source entries answer a question about a dependency's version.
	v, _, _ = Build(f, b, sup, "typescript version", 4)
	srcs := map[string]bool{}
	for _, c := range v.Cards {
		srcs[c.Source+"/"+c.Side] = true
		if c.Input == "source_context" && (c.Coverage.Basis != "run_head_sha" || c.Path == "") {
			t.Errorf("a source card without its basis or path: %+v", c)
		}
	}
	if !srcs["lockfile/failed"] || !srcs["lockfile/baseline"] {
		t.Errorf("cards %v", srcs)
	}
	// Deterministic: the same inputs and question give the same bytes.
	if _, raw2, _ := Build(f, b, sup, "npm error ERESOLVE could not resolve", 5); !bytes.Equal(raw, raw2) {
		t.Error("two builds differ")
	}
}

// The baseline log omits lines 41-80: no passage crosses them, no card holds
// one of them, and the edges say so.
func TestNoPassageCrossesAGap(t *testing.T) {
	f, b := npmPair(t)
	sup := supplementFor(t, f, b, filepath.Join(sourceCases, "sources", "unchanged"))
	v, _, err := Build(f, b, sup, "output line 40 output line 81", 50)
	if err != nil {
		t.Fatal(err)
	}
	saw := map[int]bool{}
	for _, c := range v.Cards {
		if c.Input != "success_artifact" {
			continue
		}
		if c.Span.Start <= 80 && c.Span.End >= 41 {
			t.Errorf("a card spans the gap: %+v", c.Span)
		}
		for _, l := range c.Lines {
			if l.N >= 41 && l.N <= 80 {
				t.Errorf("a card holds omitted line %d", l.N)
			}
		}
		saw[c.Span.Start] = true
		if c.Span == (Span{33, 40}) && *c.Coverage.After != (Edge{State: "omitted", Reason: "outside_selected_span", Lines: 40}) {
			t.Errorf("the edge before the gap: %+v", c.Coverage.After)
		}
		if c.Span == (Span{81, 88}) && *c.Coverage.Before != (Edge{State: "omitted", Reason: "outside_selected_span", Lines: 40}) {
			t.Errorf("the edge after the gap: %+v", c.Coverage.Before)
		}
	}
	if !saw[33] || !saw[81] {
		t.Errorf("the passages on both sides of the gap were not both listed: %v", saw)
	}
}

// Withheld source lines are never indexed, and a redacted secret cannot be
// found.
func TestWithheldAndRedactedTextIsNotIndexed(t *testing.T) {
	f, b := npmPair(t)
	sup := supplementFor(t, f, b, filepath.Join(sourceCases, "sources", "kept-redaction"))
	// The words of the withheld key block and the redacted secrets appear in
	// no other passage.
	for _, q := range []string{"b3BlbnNzaC1rZXktdjEAexample", "hunter2", "abc123", "pass99"} {
		v, _, err := Build(f, b, sup, q, 10)
		if err != nil {
			t.Fatal(err)
		}
		if v.Ranking.Matched != 0 {
			t.Errorf("%q matched %d passages", q, v.Ranking.Matched)
		}
	}
	v, _, _ := Build(f, b, sup, "DB_PASSWORD curl Authorization deploy", 10)
	for _, c := range v.Cards {
		for _, l := range c.Lines {
			if c.Input == "source_context" && l.N >= 12 && l.N <= 14 {
				t.Errorf("withheld line %d was indexed", l.N)
			}
		}
	}
	if v.Ranking.Matched == 0 || v.Cards[0].Input != "source_context" {
		t.Fatalf("the redacted lines' other words were not found: %+v", v.Ranking)
	}
	shown := false
	for _, l := range v.Cards[0].Lines {
		shown = shown || strings.Contains(l.Text, "[REDACTED:")
	}
	if !shown {
		t.Errorf("the card does not show the redaction: %+v", v.Cards[0].Lines)
	}
}

func TestRefusals(t *testing.T) {
	f, b := npmPair(t)
	sup := supplementFor(t, f, b, filepath.Join(sourceCases, "sources", "npm-step-change"))
	other := readFile(t, filepath.Join(pairInputs, "same-commit-baseline.json"))
	for _, tc := range []struct {
		name                 string
		f, b, s              []byte
		q                    string
		k                    int
		code, supplementCode string
	}{
		{"swapped inputs", b, f, sup, "npm", 10, "inputs_swapped", ""},
		{"a supplement for another baseline", f, other, sup, "npm", 10, "supplement_rejected", "input_mismatch"},
		{"a supplement that is not one", f, b, []byte("{}"), "npm", 10, "supplement_rejected", "artifact_invalid"},
		{"no question", f, b, sup, "", 10, "question_invalid", ""},
		{"k of 0", f, b, sup, "npm", 0, "k_invalid", ""},
		{"k over the limit", f, b, sup, "npm", MaxK + 1, "k_invalid", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := Build(tc.f, tc.b, tc.s, tc.q, tc.k)
			var r *Refusal
			if !errors.As(err, &r) || r.Code != tc.code || r.SupplementCode != tc.supplementCode {
				t.Errorf("%v; want %s %s", err, tc.code, tc.supplementCode)
			}
		})
	}
}

// A view whose cards were changed in any way fails the check: a forged
// citation cannot pass.
func TestCheckDetectsForgedCitations(t *testing.T) {
	f, b := npmPair(t)
	sup := supplementFor(t, f, b, filepath.Join(sourceCases, "sources", "npm-step-change"))
	_, raw, err := Build(f, b, sup, "output line 40 npm error ERESOLVE", 10)
	if err != nil {
		t.Fatal(err)
	}
	if p := Check(raw, f, b, sup); p != nil {
		t.Fatalf("the view does not check: %+v", p)
	}
	var v View
	json.Unmarshal(raw, &v)
	edit := func(e func(v *View)) []byte {
		var w View
		json.Unmarshal(raw, &w)
		e(&w)
		out, _ := Encode(&w)
		return out
	}
	gap := -1
	for i, c := range v.Cards {
		if c.Input == "success_artifact" && c.Span.End == 40 {
			gap = i
		}
	}
	if gap < 0 {
		t.Fatal("no card ends at the baseline's gap")
	}
	for _, tc := range []struct {
		name, pointer string
		view          []byte
	}{
		{"changed text", "/cards/0/lines", edit(func(w *View) { w.Cards[0].Lines[0].Text += " (edited)" })},
		{"a shifted line number", "/cards/0/lines", edit(func(w *View) { w.Cards[0].Lines[0].N++ })},
		{"a span into the gap", fmt.Sprintf("/cards/%d/span", gap), edit(func(w *View) { w.Cards[gap].Span.End = 45 })},
		{"an invented omitted line", fmt.Sprintf("/cards/%d/lines", gap), edit(func(w *View) {
			w.Cards[gap].Lines = append(w.Cards[gap].Lines, Line{N: 41, Text: "a line that was never included"})
		})},
		{"another score", "/cards/1/score", edit(func(w *View) { w.Cards[1].Score += 0.5 })},
		{"another edge", "/cards/0/coverage", edit(func(w *View) { w.Cards[0].Coverage.After = &Edge{State: "end_of_log"} })},
		{"a dropped card", "/cards/0/rank", edit(func(w *View) { w.Cards = w.Cards[1:] })},
		{"a dropped card and its count", "/ranking", edit(func(w *View) { w.Cards = w.Cards[1:]; w.Ranking.Listed-- })},
		{"another supplement digest", "/inputs", edit(func(w *View) { w.Inputs.Supplement.SHA256 = strings.Repeat("0", 64) })},
		{"another evidence class", "/inputs", edit(func(w *View) { w.Inputs.Failed.EvidenceClass = "collected_public" })},
		{"another source state", "/index", edit(func(w *View) { w.Index.Sources[0].Status = "missing" })},
		{"a rewritten statement", "/statements", edit(func(w *View) { w.Statements[3] = "The runs are comparable." })},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := Check(tc.view, f, b, sup)
			if len(p) != 1 || p[0].Code != "view_mismatch" || p[0].Pointer != tc.pointer {
				t.Errorf("problems %+v; want view_mismatch at %s", p, tc.pointer)
			}
		})
	}
	if p := Check([]byte("{"), f, b, sup); len(p) != 1 || p[0].Code != "view_invalid" {
		t.Errorf("not JSON: %+v", p)
	}
	// A view whose own question or k is not valid is not a view.
	for name, view := range map[string][]byte{
		"no k":                bytes.Replace(raw, []byte("\n  \"k\": 10,"), nil, 1),
		"k over the limit":    edit(func(w *View) { w.K = MaxK + 1 }),
		"a control character": edit(func(w *View) { w.Question.Text = "npm\x01error" }),
	} {
		if bytes.Equal(view, raw) {
			t.Fatalf("%s: the view is unchanged", name)
		}
		if p := Check(view, f, b, sup); len(p) != 1 || p[0].Code != "view_invalid" {
			t.Errorf("%s: %+v", name, p)
		}
	}
	if p := Check(raw, f, b, []byte("{}")); len(p) != 1 || p[0].Code != "supplement_rejected" {
		t.Errorf("another supplement: %+v", p)
	}
	if p := Check(bytes.Repeat([]byte(" "), MaxViewBytes+1), f, b, sup); len(p) != 1 || p[0].Code != "view_too_large" {
		t.Errorf("too large: %+v", p)
	}
}

func TestSummaryHoldsNoText(t *testing.T) {
	f, b := npmPair(t)
	sup := supplementFor(t, f, b, filepath.Join(sourceCases, "sources", "npm-step-change"))
	question := "npm error ERESOLVE typescript version"
	v, raw, err := Build(f, b, sup, question, 10)
	if err != nil {
		t.Fatal(err)
	}
	out, _ := json.Marshal(Summarize(v, raw))
	for _, text := range []string{"ERESOLVE", "eresolve", "typescript", "npm error", "package-lock.json", ".github", "example-org", "resolve"} {
		if bytes.Contains(out, []byte(text)) {
			t.Errorf("the summary holds %q", text)
		}
	}
	var s Summary
	json.Unmarshal(out, &s)
	if s.Outcome != "written" || s.QuestionTokens != 5 || len(s.Cards) != v.Ranking.Listed || s.View.Bytes != int64(len(raw)) {
		t.Errorf("summary %+v", s)
	}
}

// A log card's coverage names an inline redaction and the omitted ranges next
// to it, here on the third evaluation case: lines 69-75 sit between two
// ranges omitted by selection, and line 75 holds a redaction marker.
func TestCoverageNamesRedactionsAndGaps(t *testing.T) {
	f, b, s := evalInputs(t, scenarios()[2])
	v, _, err := Build(f, b, s, "Authorization worker aborted cleanup", MaxK)
	if err != nil {
		t.Fatal(err)
	}
	cov := map[int]Coverage{}
	for _, c := range v.Cards {
		if c.Source == "failed.job_log" {
			cov[c.Span.Start] = c.Coverage
		}
	}
	edge := func(e *Edge) string {
		if e == nil {
			return "none"
		}
		return fmt.Sprintf("%s/%s/%d", e.State, e.Reason, e.Lines)
	}
	for _, tc := range []struct {
		start         int
		before, after string
		redacted, cut bool
	}{
		{69, "omitted/outside_selected_span/36", "omitted/outside_selected_span/35", true, false},
		{111, "omitted/outside_selected_span/35", "continues//0", false, false},
		{119, "continues//0", "continues//0", false, false},
		{127, "continues//0", "end_of_log//0", false, false},
	} {
		c, ok := cov[tc.start]
		if !ok {
			t.Errorf("no card starts at %d", tc.start)
			continue
		}
		if edge(c.Before) != tc.before || edge(c.After) != tc.after || c.RedactedInline == nil || *c.RedactedInline != tc.redacted ||
			c.LastLineMayBeCut == nil || *c.LastLineMayBeCut != tc.cut || c.Extent != "complete" {
			t.Errorf("card at %d: before %s, after %s, redacted %v, cut %v, extent %q", tc.start, edge(c.Before), edge(c.After),
				c.RedactedInline, c.LastLineMayBeCut, c.Extent)
		}
	}
}

// sourceCard returns the first card of a source and side.
func sourceCard(t *testing.T, v *View, src, side string) Card {
	t.Helper()
	for _, c := range v.Cards {
		if c.Input == "source_context" && c.Source == src && c.Side == side {
			return c
		}
	}
	t.Fatalf("no %s card on the %s side", src, side)
	return Card{}
}

func edgeOf(e *Edge) string {
	if e == nil {
		return "none"
	}
	return e.State
}

// Workflow and entry cards: their edges, redaction flag and listing
// completeness, worked out from the synthetic sources.
func TestSourceCardCoverage(t *testing.T) {
	f, b := npmPair(t)
	t.Run("withheld lines next to kept ones", func(t *testing.T) {
		// Failed lines 6 to 14 are added; 8 and 9 are kept redacted and 12
		// to 14, a key block, are withheld. Line 5 is unchanged.
		sup := supplementFor(t, f, b, filepath.Join(sourceCases, "sources", "kept-redaction"))
		v, _, err := Build(f, b, sup, "notify deploy key", MaxK)
		if err != nil {
			t.Fatal(err)
		}
		c := sourceCard(t, v, "workflow", "failed")
		cov := c.Coverage
		if c.Span != (Span{6, 11}) || len(c.Lines) != 6 || c.Path == "" || cov.Basis != "run_head_sha" || edgeOf(cov.Before) != "not_listed" ||
			edgeOf(cov.After) != "withheld" || cov.RedactedInline == nil || !*cov.RedactedInline || cov.LinesComplete == nil || !*cov.LinesComplete ||
			cov.Extent != "" || cov.EntryFieldsOnly != nil || cov.LastLineMayBeCut != nil {
			t.Errorf("card %+v, coverage %+v", c, cov)
		}
		for _, l := range c.Lines {
			if strings.Contains(l.Text, "hunter2") || strings.Contains(l.Text, "abc123") || strings.Contains(l.Text, "pass99") {
				t.Errorf("line %d holds a secret", l.N)
			}
		}
		if len(v.Index.Sources) != 8 {
			t.Fatalf("%d source rows", len(v.Index.Sources))
		}
		for _, r := range v.Index.Sources[4:] {
			if r.Status != "not_compared" || r.Reason != "not_requested" || r.FileStatus != "not_requested" || r.Passages != 0 {
				t.Errorf("an npm row: %+v", r)
			}
		}
	})
	t.Run("the first and last lines of a file", func(t *testing.T) {
		dir := t.TempDir()
		for side, text := range map[string]string{"failed": "alpha: nine\nbeta: two\ngamma: nine\n", "baseline": "alpha: one\nbeta: two\ngamma: three\n"} {
			os.MkdirAll(filepath.Join(dir, side), 0o755)
			os.WriteFile(filepath.Join(dir, side, "workflow.yml"), []byte(text), 0o644)
		}
		v, _, err := Build(f, b, supplementFor(t, f, b, dir), "alpha gamma", MaxK)
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]string{}
		for _, c := range v.Cards {
			if c.Source == "workflow" {
				got[fmt.Sprintf("%s %d-%d", c.Side, c.Span.Start, c.Span.End)] = edgeOf(c.Coverage.Before) + " " + edgeOf(c.Coverage.After)
				if c.Coverage.RedactedInline == nil || *c.Coverage.RedactedInline {
					t.Errorf("%s %d: redacted_inline %v", c.Side, c.Span.Start, c.Coverage.RedactedInline)
				}
			}
		}
		want := map[string]string{
			"failed 1-1": "start_of_file not_listed", "failed 3-3": "not_listed end_of_file",
			"baseline 1-1": "start_of_file not_listed", "baseline 3-3": "not_listed end_of_file",
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("edges %v; want %v", got, want)
		}
	})
	t.Run("a listing over its limit", func(t *testing.T) {
		// 250 changed lines on each side are 500, over the listing limit
		// of 400, so the cards say that not every changed line is listed.
		dir := t.TempDir()
		for side, v := range map[string]string{"failed": "new", "baseline": "old"} {
			var text strings.Builder
			for i := 0; i < 250; i++ {
				fmt.Fprintf(&text, "key%d: %s\n", i, v)
			}
			os.MkdirAll(filepath.Join(dir, side), 0o755)
			os.WriteFile(filepath.Join(dir, side, "workflow.yml"), []byte(text.String()), 0o644)
		}
		v, _, err := Build(f, b, supplementFor(t, f, b, dir), "key0 key100", MaxK)
		if err != nil {
			t.Fatal(err)
		}
		c := sourceCard(t, v, "workflow", "failed")
		if c.Coverage.LinesComplete == nil || *c.Coverage.LinesComplete {
			t.Errorf("lines_complete %v", c.Coverage.LinesComplete)
		}
		// key0 is on line 1, in the passage 1-8, which the passage 9-16
		// continues; key100 is on line 101, in the passage 97-104.
		edges := map[int]string{}
		for _, c := range v.Cards {
			if c.Source == "workflow" && c.Side == "failed" {
				edges[c.Span.Start] = fmt.Sprintf("%d %s %s", c.Span.End, edgeOf(c.Coverage.Before), edgeOf(c.Coverage.After))
			}
		}
		if edges[1] != "8 start_of_file continues" || edges[97] != "104 continues continues" {
			t.Errorf("edges %v", edges)
		}
	})
	t.Run("entries", func(t *testing.T) {
		// The second evaluation case changes typescript in the manifest
		// (line 9) and the lockfile (line 11).
		ef, eb, es := evalInputs(t, scenarios()[1])
		v, _, err := Build(ef, eb, es, "typescript", MaxK)
		if err != nil {
			t.Fatal(err)
		}
		kept := func(s string) *source.Kept { return &source.Kept{Text: s} }
		for _, tc := range []struct {
			src, side, path string
			line            int
			entry           Entry
		}{
			{"manifest", "failed", "package.json", 9, Entry{Section: "devDependencies", Name: kept("typescript"), Change: "changed", Value: kept("~5.6.2")}},
			{"manifest", "baseline", "package.json", 9, Entry{Section: "devDependencies", Name: kept("typescript"), Change: "changed", Value: kept("~5.4.5")}},
			{"lockfile", "failed", "package-lock.json", 11, Entry{Path: kept("node_modules/typescript"), Change: "changed", Fields: []string{"version", "resolved", "integrity"},
				Version: kept("5.6.2"), Resolved: kept("https://registry.npmjs.org/typescript/-/typescript-5.6.2.tgz"), Integrity: kept("sha512-EXAMPLE-typescript-562")}},
			{"lockfile", "baseline", "package-lock.json", 11, Entry{Path: kept("node_modules/typescript"), Change: "changed", Fields: []string{"version", "resolved", "integrity"},
				Version: kept("5.4.5"), Resolved: kept("https://registry.npmjs.org/typescript/-/typescript-5.4.5.tgz"), Integrity: kept("sha512-EXAMPLE-typescript-545")}},
		} {
			c := sourceCard(t, v, tc.src, tc.side)
			want := Coverage{Basis: "run_head_sha", EntryFieldsOnly: yes()}
			if c.Path != tc.path || c.Span != (Span{tc.line, tc.line}) || len(c.Lines) != 0 || c.Entry == nil || !reflect.DeepEqual(*c.Entry, tc.entry) ||
				!reflect.DeepEqual(c.Coverage, want) {
				t.Errorf("%s %s: card %+v, entry %+v", tc.src, tc.side, c, c.Entry)
			}
		}
	})
}

// A missing log gives no passage, and its row says so.
func TestMissingLogRow(t *testing.T) {
	f := readFile(t, filepath.Join(pairInputs, "failed-log-missing-failed.json"))
	b := readFile(t, filepath.Join(pairInputs, "failed-log-missing-baseline.json"))
	sup := supplementFor(t, f, b, filepath.Join(sourceCases, "sources", "npm-step-change"))
	v, _, err := Build(f, b, sup, "npm error typescript", MaxK)
	if err != nil {
		t.Fatal(err)
	}
	if r := v.Index.Sources[0]; r.Status != "missing" || r.Extent != "" || r.Passages != 0 || r.Lines != 0 {
		t.Errorf("the failed log's row: %+v", r)
	}
	for _, c := range v.Cards {
		if c.Input == "failed_bundle" {
			t.Errorf("a card from the missing log: %+v", c)
		}
	}
	if v.Ranking.Matched == 0 {
		t.Error("nothing else matched")
	}
}

// Every rule name of the redaction rule set writes a marker in the form the
// tokenizer drops, so no rule's marker is indexed as words.
func TestMarkerFitsEveryRule(t *testing.T) {
	names := logbundle.RuleNames()
	if len(names) == 0 {
		t.Fatal("no rule names")
	}
	for _, name := range names {
		m := "[REDACTED:" + name + "]"
		if got := markerRE.FindString("ab " + m + " cd"); got != m {
			t.Errorf("%s: the marker matches as %q", name, got)
		}
		if got := tokens("ab "+m+" cd", false); !reflect.DeepEqual(got, []string{"ab", "cd"}) {
			t.Errorf("%s: tokens %q", name, got)
		}
	}
}

// A view gives the number of requests its supplement records: 0 for the
// synthetic supplements, which read nothing, and here 2.
func TestSupplementRequestCount(t *testing.T) {
	f, b := npmPair(t)
	in, err := source.Bind(f, b)
	if err != nil {
		t.Fatal(err)
	}
	fetch := &github.SourceFetch{RepositoryChecked: true, Requests: []*github.Request{
		{N: 1, Stage: "allowance", Route: "/rate_limit", Host: "api.github.com", Status: 200},
		{N: 2, Stage: "repository", Route: "/repos/{owner}/{repo}", Host: "api.github.com", Status: 200},
	}}
	for _, side := range []string{"failed", "baseline"} {
		data := []byte("jobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npm test -- --side " + side + "\n")
		fetch.Sides = append(fetch.Sides, github.SourceSideResult{Name: side, Commit: map[string]string{"failed": in.Failed.HeadSHA, "baseline": in.Baseline.HeadSHA}[side],
			Tree: strings.Repeat("c", 40), Revision: "resolved", Files: []github.SourceFile{
				{Role: "workflow", Path: in.FailedWorkflow, Status: "fetched", Mode: "100644", BlobSHA: gitBlobID(data), Size: int64(len(data)), Bytes: data},
				{Role: "manifest", Status: "not_requested"}, {Role: "lockfile", Status: "not_requested"}}})
	}
	_, sup, err := source.Build(in, "", "", fetch, time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	v, _, err := Build(f, b, sup, "npm test side", MaxK)
	if err != nil {
		t.Fatal(err)
	}
	if v.Inputs.Supplement.Requests != 2 {
		t.Errorf("requests %d", v.Inputs.Supplement.Requests)
	}
}
