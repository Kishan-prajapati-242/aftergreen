package main

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Run with -update-matches-report to rewrite eval/retrieval/matches-report.json
// after a change that alters it; the test fails until the stored report is
// current.
var updateMatchesReport = flag.Bool("update-matches-report", false, "rewrite eval/retrieval/matches-report.json")

func TestStoredMatchesReportIsCurrent(t *testing.T) {
	code, stdout, stderr := runCmd("-matches", evalDir)
	if code != 0 || stderr != "" {
		t.Fatalf("exit %d, stderr %q", code, stderr)
	}
	path := filepath.Join(evalDir, "matches-report.json")
	if *updateMatchesReport {
		if err := os.WriteFile(path, []byte(stdout), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	stored, err := os.ReadFile(path)
	if err != nil || string(stored) != stdout {
		t.Errorf("matches-report.json is not the evaluator's output (run with -update-matches-report after checking the change): %v", err)
	}
	var rep MatchesReport
	if err := json.Unmarshal(stored, &rep); err != nil {
		t.Fatal(err)
	}
	c := rep.Checks
	if !c.Deterministic || !c.ChecksPassed || !c.DefaultViewPrefix || !c.V1CardsEqualV0 || c.CitationsInvalid != 0 || c.CardsCited == 0 {
		t.Errorf("checks %+v", c)
	}
	if rep.Totals.Questions != len(rep.Questions) || len(rep.Forgeries) != len(v1ForgeryKinds) {
		t.Errorf("%d questions, totals %+v, %d forgery kinds", len(rep.Questions), rep.Totals, len(rep.Forgeries))
	}
	for _, f := range rep.Forgeries {
		if f.Attempted == 0 || f.Detected != f.Attempted {
			t.Errorf("forgery %+v", f)
		}
	}
}

func TestMatchesUsage(t *testing.T) {
	if code, stdout, stderr := runCmd("-rankings", "-matches", evalDir); code != 2 || stdout != "" || stderr != usageLine+"\n" {
		t.Errorf("exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
}

// matchesDir copies the evaluation's inputs and queries.json, with
// matches.json edited.
func matchesDir(t *testing.T, edit func(m map[string]any)) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "inputs"), 0o755); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(filepath.Join(evalDir, "inputs"))
	if err != nil {
		t.Fatal(err)
	}
	cp := func(from, to string) {
		b, err := os.ReadFile(from)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(to, b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, e := range entries {
		cp(filepath.Join(evalDir, "inputs", e.Name()), filepath.Join(dir, "inputs", e.Name()))
	}
	cp(filepath.Join(evalDir, "queries.json"), filepath.Join(dir, "queries.json"))
	raw, err := os.ReadFile(filepath.Join(evalDir, "matches.json"))
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	edit(m)
	out, _ := json.Marshal(m)
	if err := os.WriteFile(filepath.Join(dir, "matches.json"), out, 0o644); err != nil {
		t.Fatal(err)
	}
	return dir
}

// question gives matches.json's question with an ID.
func question(m map[string]any, id string) map[string]any {
	for _, q := range m["questions"].([]any) {
		if q := q.(map[string]any); q["id"] == id {
			return q
		}
	}
	panic("no question " + id)
}

// Labels that cannot be used are refused before anything is ranked.
func TestMatchesLabelsAreChecked(t *testing.T) {
	for name, edit := range map[string]func(map[string]any){
		"an unknown category":            func(m map[string]any) { question(m, "m1")["category"] = "other" },
		"a category without a meaning":   func(m map[string]any) { delete(m["categories"].(map[string]any), "mixed") },
		"useful evidence without a span": func(m map[string]any) { question(m, "m7")["relevant"] = []any{} },
		"a span on omitted lines": func(m map[string]any) {
			sp := question(m, "m7")["relevant"].([]any)[0].(map[string]any)
			sp["start"], sp["end"] = 6, 6
		},
		"a repeated ID":               func(m map[string]any) { question(m, "m2")["id"] = "m1" },
		"another function-word list":  func(m map[string]any) { m["function_words"] = "aftergreen.function-words.0" },
		"another list's digest":       func(m map[string]any) { m["function_words_sha256"] = strings.Repeat("0", 64) },
		"a question of queries.json":  func(m map[string]any) { question(m, "m1")["question"] = "Why did npm ci fail in the failed run?" },
		"a negative case's question":  func(m map[string]any) { question(m, "m1")["question"] = "Run npm ci after setting up node 18" },
		"an unknown expected outcome": func(m map[string]any) { question(m, "m1")["expected"] = "maybe" },
	} {
		t.Run(name, func(t *testing.T) {
			code, stdout, stderr := runCmd("-matches", matchesDir(t, edit))
			if code != 2 || stdout != "" || !strings.HasPrefix(stderr, "aftergreen-retrieval-eval: matches.json") {
				t.Errorf("exit %d, stdout %q, stderr %q", code, stdout, stderr)
			}
		})
	}
}
