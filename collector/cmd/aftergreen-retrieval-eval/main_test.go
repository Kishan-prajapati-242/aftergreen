package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"aftergreen/collector/retrieve"
	"aftergreen/collector/source"
)

// The evaluation's labels and inputs are in eval/retrieval. Run with
// -update-report to rewrite eval/retrieval/report.json after a change that
// alters the rankings; the test fails until the stored report is current.

var updateReport = flag.Bool("update-report", false, "rewrite eval/retrieval/report.json")

const evalDir = "../../../eval/retrieval"

func runCmd(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func TestUsage(t *testing.T) {
	for name, args := range map[string][]string{
		"no arguments":    {},
		"two directories": {evalDir, evalDir},
		"an unknown flag": {"-SENTINEL", evalDir},
	} {
		t.Run(name, func(t *testing.T) {
			code, stdout, stderr := runCmd(args...)
			if code != 2 || stdout != "" || stderr != usageLine+"\n" {
				t.Errorf("exit %d, stdout %q, stderr %q", code, stdout, stderr)
			}
		})
	}
}

func TestStoredReportIsCurrent(t *testing.T) {
	code, stdout, stderr := runCmd(evalDir)
	if code != 0 || stderr != "" {
		t.Fatalf("exit %d, stderr %q", code, stderr)
	}
	path := filepath.Join(evalDir, "report.json")
	if *updateReport {
		if err := os.WriteFile(path, []byte(stdout), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	stored, err := os.ReadFile(path)
	if err != nil || string(stored) != stdout {
		t.Errorf("report.json is not the evaluator's output (run with -update-report after checking the change): %v", err)
	}
	var rep Report
	if err := json.Unmarshal([]byte(stdout), &rep); err != nil {
		t.Fatal(err)
	}
	// Every forgery kind must have been tried, or a kind that never applies
	// would pass unseen.
	if len(rep.Forgeries) != len(forgeryKinds) {
		t.Errorf("forgery kinds tried: %d of %d", len(rep.Forgeries), len(forgeryKinds))
	}
	for _, f := range rep.Forgeries {
		if f.Attempted != rep.Overall.Queries || f.Detected != f.Attempted {
			t.Errorf("forgery %+v", f)
		}
	}
	for _, n := range rep.Negatives {
		if !n.Passed {
			t.Errorf("negative %+v", n)
		}
	}
	if c := rep.Checks; !c.Deterministic || !c.ChecksPassed || !c.DefaultViewPrefix || c.CitationsInvalid != 0 || c.CardsCited == 0 {
		t.Errorf("checks %+v", c)
	}
}

func TestRankingsMatchTheReport(t *testing.T) {
	code, stdout, _ := runCmd("-rankings", evalDir)
	var rs []Ranking
	if code != 0 || json.Unmarshal([]byte(stdout), &rs) != nil {
		t.Fatalf("exit %d", code)
	}
	_, out, _ := runCmd(evalDir)
	var rep Report
	json.Unmarshal([]byte(out), &rep)
	top := map[string][]CardRef{}
	for _, c := range rep.Cases {
		for _, q := range c.Queries {
			top[q.ID] = q.Top
		}
	}
	if len(rs) != rep.Overall.Queries+4 {
		t.Errorf("rankings: %d", len(rs))
	}
	for _, r := range rs {
		for i, c := range top[r.Query] {
			got := []string{c.Input, c.Side, c.Source, itoa(c.Start), itoa(c.End)}
			if strings.Join(r.Cards[i][:5], " ") != strings.Join(got, " ") {
				t.Errorf("%s card %d: %v and %v", r.Query, i+1, r.Cards[i], got)
			}
		}
	}
}

func itoa(n int) string { b, _ := json.Marshal(n); return string(b) }

func TestMetrics(t *testing.T) {
	card := func(rank int, input, side, source string, start, end int) retrieve.Card {
		return retrieve.Card{Rank: rank, Input: input, Side: side, Source: source, Span: retrieve.Span{Start: start, End: end}}
	}
	v := &retrieve.View{Cards: []retrieve.Card{
		card(1, "success_artifact", "baseline", "baseline.job_log", 1, 8), // another source
		card(2, "failed_bundle", "failed", "failed.job_log", 1, 8),        // no overlap
		card(3, "failed_bundle", "failed", "failed.job_log", 9, 16),       // overlaps the first span
		card(4, "source_context", "baseline", "workflow", 10, 10),         // the other side
		card(7, "source_context", "failed", "workflow", 10, 10),           // the second span, at 7
	}}
	q := query{ID: "x1", Relevant: []labelSpan{
		{Input: "failed_bundle", Side: "failed", Source: "failed.job_log", Start: 16, End: 20},
		{Input: "source_context", Side: "failed", Source: "workflow", Start: 10, End: 10},
		{Input: "source_context", Side: "failed", Source: "manifest", Start: 9, End: 9},
	}}
	qr := score(q, v)
	if qr.FirstHitRank == nil || *qr.FirstHitRank != 3 || qr.Hits != (Hits{At1: 0, At3: 1, At5: 1, At10: 2}) {
		t.Errorf("first hit %v, hits %+v", qr.FirstHitRank, qr.Hits)
	}
	if qr.Spans[2].FirstRank != nil || *qr.Spans[1].FirstRank != 7 {
		t.Errorf("spans %+v", qr.Spans)
	}
	miss := score(query{ID: "x2", Relevant: q.Relevant[2:]}, v)
	m := average([]QueryResult{qr, miss})
	want := Metrics{Queries: 2, RecallAt: At{At1: 0, At3: round4(1.0 / 6), At5: round4(1.0 / 6), At10: round4(1.0 / 3)}, MRRAt10: round4(1.0 / 6)}
	if m != want {
		t.Errorf("metrics %+v, want %+v", m, want)
	}
}

// labelDir copies the inputs to a temporary directory with altered labels.
func labelDir(t *testing.T, alter func(*labelSet), extra map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "inputs"), 0o755); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(filepath.Join(evalDir, "inputs"))
	for _, e := range entries {
		b, _ := os.ReadFile(filepath.Join(evalDir, "inputs", e.Name()))
		os.WriteFile(filepath.Join(dir, "inputs", e.Name()), b, 0o644)
	}
	for name, text := range extra {
		os.WriteFile(filepath.Join(dir, "inputs", name), []byte(text), 0o644)
	}
	raw, _ := os.ReadFile(filepath.Join(evalDir, "queries.json"))
	var ls labelSet
	if err := json.Unmarshal(raw, &ls); err != nil {
		t.Fatal(err)
	}
	if alter != nil {
		alter(&ls)
	}
	out, _ := json.Marshal(ls)
	os.WriteFile(filepath.Join(dir, "queries.json"), out, 0o644)
	return dir
}

func TestLabelsAreChecked(t *testing.T) {
	if code, _, stderr := runCmd(labelDir(t, nil, nil)); code != 0 {
		t.Fatalf("the unaltered copy: exit %d, %s", code, stderr)
	}
	for _, tc := range []struct {
		name  string
		alter func(*labelSet)
		extra map[string]string
		want  string
	}{
		{"a relevant span over omitted lines", func(l *labelSet) {
			l.Cases[0].Queries[1].Relevant[0].Start, l.Cases[0].Queries[1].Relevant[0].End = 6, 16
		}, nil, "covers a line that is not indexed"},
		{"a forbidden span over indexed lines", func(l *labelSet) {
			l.Negatives[0].Forbidden[0].Start, l.Negatives[0].Forbidden[0].End = 14, 16
		}, nil, "covers an indexed line"},
		{"a source the input lacks", func(l *labelSet) { l.Cases[0].Queries[0].Relevant[0].Source = "failed.workflow" }, nil, "names no source line"},
		{"a span past the end", func(l *labelSet) { l.Cases[0].Queries[0].Relevant[0].End = 61 }, nil, "names no source line"},
		{"a span without a note", func(l *labelSet) { l.Cases[0].Queries[0].Relevant[0].Note = "" }, nil, "names no source line"},
		{"a diagnosis in a question", func(l *labelSet) {
			l.Cases[1].Queries[0].Question = "Was it a " + l.Cases[1].Diagnosis + "?"
		}, nil, "appears in a question"},
		{"a diagnosis in an input", func(l *labelSet) { l.Cases[0].Diagnosis = "NPM ERROR code EBADENGINE" }, nil, "appears in input"},
		{"a repeated query", func(l *labelSet) { l.Cases[1].Queries[0].ID = "a1" }, nil, "malformed or repeated"},
		{"an unknown negative kind", func(l *labelSet) { l.Negatives[0].Kind = "other" }, nil, "unknown kind"},
		{"a gap without included lines on both sides", func(l *labelSet) {
			l.Negatives[3].Forbidden[0].Start, l.Negatives[3].Forbidden[0].End = 33, 68
		}, nil, "included lines on both sides"},
		{"an unexpected input file", nil, map[string]string{"notes.txt": "x"}, "unexpected input"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, stdout, stderr := runCmd(labelDir(t, tc.alter, tc.extra))
			if code != 2 || stdout != "" || !strings.Contains(stderr, tc.want) {
				t.Errorf("exit %d, stdout %q, stderr %q", code, stdout, stderr)
			}
		})
	}
	dir := labelDir(t, nil, nil)
	os.WriteFile(filepath.Join(dir, "queries.json"), []byte(`{"schema":"aftergreen.retrieval-eval-queries.v0","extra":1}`), 0o644)
	if code, _, stderr := runCmd(dir); code != 2 || !strings.Contains(stderr, "is not a") {
		t.Errorf("an unknown member: exit %d, %s", code, stderr)
	}
}

func TestFailedNegativesAreReported(t *testing.T) {
	for name, alter := range map[string]func(*labelSet){
		"a match count": func(l *labelSet) { one := 1; l.Negatives[1].ExpectMatched = &one },
		"a refusal":     func(l *labelSet) { l.Negatives[4].ExpectRefusal = "supplement_rejected" },
		// A question that lists no card next to the forbidden span tests
		// nothing, so the case fails.
		"a vacuous forbidden span": func(l *labelSet) { l.Negatives[0].Question = "nothing here matches" },
		// Each span needs its own neighbour: lines 6-29 of the failed log
		// have none listed for this question, though 76-110 do.
		"a second span without a neighbour": func(l *labelSet) {
			n := &l.Negatives[3]
			n.Kind = "omitted_lines"
			n.Forbidden = append(n.Forbidden, labelSpan{Input: "failed_bundle", Side: "failed", Source: "failed.job_log", Start: 6, End: 29, Note: "x"})
		},
	} {
		t.Run(name, func(t *testing.T) {
			code, stdout, _ := runCmd(labelDir(t, alter, nil))
			var rep Report
			if code != 1 || json.Unmarshal([]byte(stdout), &rep) != nil {
				t.Fatalf("exit %d", code)
			}
			failed := 0
			for _, n := range rep.Negatives {
				if !n.Passed {
					failed++
				}
			}
			if failed != 1 {
				t.Errorf("failed negatives: %d", failed)
			}
		})
	}
}

// The product never reads the labels: no non-test file of the retrieve
// package, aftergreen-retrieve or the WebAssembly bridge names a label file
// or their directory.
func TestProductReadsNoLabels(t *testing.T) {
	for _, dir := range []string{"../../retrieve", "../aftergreen-retrieve", "../aftergreen-wasm"} {
		files, _ := filepath.Glob(filepath.Join(dir, "*.go"))
		if len(files) == 0 {
			t.Fatalf("no Go files in %s", dir)
		}
		for _, f := range files {
			if strings.HasSuffix(f, "_test.go") {
				continue
			}
			b, _ := os.ReadFile(f)
			for _, s := range []string{"queries.json", "matches.json", "eval/retrieval", "retrieval-eval"} {
				if bytes.Contains(b, []byte(s)) {
					t.Errorf("%s names %q", f, s)
				}
			}
		}
	}
}

// The independent citation check compares a card's lines and entry with the
// inputs, not only its line numbers.
func TestCitedChecksContents(t *testing.T) {
	read := func(name string) []byte {
		b, err := os.ReadFile(filepath.Join(evalDir, "inputs", name))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	f, b, s := read("case-b-failed.json"), read("case-b-baseline.json"), read("case-b-supplement.json")
	av, err := available(f, b, s)
	if err != nil {
		t.Fatal(err)
	}
	v, _, err := retrieve.Build(f, b, s, "typescript errors build", retrieve.MaxK)
	if err != nil {
		t.Fatal(err)
	}
	entries, logs := 0, 0
	for _, c := range v.Cards {
		if !cited(av, c) {
			t.Errorf("a genuine card is refused: %+v", c)
		}
		forged := c
		switch {
		case c.Entry != nil:
			entries++
			e := *c.Entry
			if e.Value != nil {
				e.Value = &source.Kept{Text: e.Value.Text + "0"}
			} else {
				e.Version = &source.Kept{Text: e.Version.Text + "0"}
				// The changed fields are compared too.
				g := *c.Entry
				g.Fields = g.Fields[1:]
				fields := c
				fields.Entry = &g
				if cited(av, fields) {
					t.Errorf("a card with other fields is accepted: %+v", g)
				}
			}
			forged.Entry = &e
		default:
			logs++
			forged.Lines = append([]retrieve.Line{}, c.Lines...)
			forged.Lines[0].Text += " edited"
		}
		if cited(av, forged) {
			t.Errorf("a forged card is accepted: %+v", forged)
		}
	}
	if entries != 4 || logs == 0 {
		t.Errorf("cards checked: %d entries, %d with lines", entries, logs)
	}
}
