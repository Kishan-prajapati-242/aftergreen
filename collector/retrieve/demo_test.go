package retrieve

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// The synthetic demo of the web prototype (web/src/lib/demo/views): views
// built by this package from the synthetic inputs of eval/retrieval, for
// questions written for the demo, and each checked with Check. The questions
// are not the evaluation's, and no relevance label or diagnosis name is used.
// Run with -update-demo to rewrite the views.

var updateDemo = flag.Bool("update-demo", false, "rewrite the web prototype's demo views")

const demoDir = "../../web/src/lib/demo/views"

var demoQuestions = []struct {
	file     string
	scenario int
	question string
}{
	{"case-a-1", 0, "What did npm print when the install stopped?"},
	{"case-a-2", 0, "Which node-version does each workflow set?"},
	{"case-a-3", 0, "Which packages did npm fetch from the registry?"},
	{"case-b-1", 1, "Which TypeScript errors were reported?"},
	{"case-b-2", 1, "typescript version in the manifest and lockfile"},
	{"case-b-3", 1, "What did the test step print in the baseline?"},
	{"case-c-1", 2, "Why did the test process abort?"},
	{"case-c-2", 2, "NODE_OPTIONS max-old-space-size"},
	{"case-c-3", 2, "Where was an Authorization header redacted?"},
}

func TestDemoViews(t *testing.T) {
	sc := scenarios()
	want := map[string]bool{}
	for _, d := range demoQuestions {
		f, b, s := evalInputs(t, sc[d.scenario])
		_, raw, err := Build(f, b, s, d.question, DefaultK)
		if err != nil {
			t.Fatalf("%s: %v", d.file, err)
		}
		if p := Check(raw, f, b, s); p != nil {
			t.Fatalf("%s does not check: %+v", d.file, p)
		}
		name := d.file + ".json"
		want[name] = true
		path := filepath.Join(demoDir, name)
		if *updateDemo {
			if err := os.MkdirAll(demoDir, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, raw, 0o644); err != nil {
				t.Fatal(err)
			}
			continue
		}
		stored, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("%s: %v (run with -update-demo to create it)", name, err)
		}
		if !bytes.Equal(stored, raw) {
			t.Errorf("%s differs from the retriever's output", name)
		}
	}
	entries, _ := os.ReadDir(demoDir)
	var extra []string
	for _, e := range entries {
		if !want[e.Name()] {
			extra = append(extra, e.Name())
		}
	}
	sort.Strings(extra)
	if len(extra) > 0 {
		t.Errorf("files in %s that no demo question makes: %v", demoDir, extra)
	}
}

// The demo stays apart from the evaluation: no demo question is one of its
// questions, and no diagnosis name appears in a demo view.
func TestDemoKeepsLabelsOut(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(evalDir, "queries.json"))
	if err != nil {
		t.Fatal(err)
	}
	type span struct {
		Note string `json:"note"`
	}
	var labels struct {
		Cases []struct {
			Diagnosis string `json:"diagnosis"`
			Queries   []struct {
				Question string `json:"question"`
				Relevant []span `json:"relevant"`
			} `json:"queries"`
		} `json:"cases"`
		Negatives []struct {
			Question  string `json:"question"`
			Note      string `json:"note"`
			Forbidden []span `json:"forbidden"`
		} `json:"negatives"`
	}
	if err := json.Unmarshal(raw, &labels); err != nil {
		t.Fatal(err)
	}
	questions := map[string]bool{}
	var diagnoses, phrases []string
	for _, c := range labels.Cases {
		diagnoses = append(diagnoses, strings.ToLower(c.Diagnosis))
		for _, q := range c.Queries {
			questions[q.Question] = true
			phrases = append(phrases, strings.ToLower(q.Question))
			for _, s := range q.Relevant {
				phrases = append(phrases, strings.ToLower(s.Note))
			}
		}
	}
	for _, n := range labels.Negatives {
		questions[n.Question] = true
		phrases = append(phrases, strings.ToLower(n.Question), strings.ToLower(n.Note))
		for _, s := range n.Forbidden {
			phrases = append(phrases, strings.ToLower(s.Note))
		}
	}
	phrases = append(phrases, diagnoses...)
	if len(questions) == 0 || len(diagnoses) == 0 {
		t.Fatal("no labels read")
	}
	for _, d := range demoQuestions {
		if questions[d.question] {
			t.Errorf("%s asks an evaluation question", d.file)
		}
		view, err := os.ReadFile(filepath.Join(demoDir, d.file+".json"))
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range diagnoses {
			if bytes.Contains(bytes.ToLower(view), []byte(name)) {
				t.Errorf("%s holds a diagnosis name", d.file)
			}
		}
		for _, ph := range phrases {
			if len(ph) >= 12 && bytes.Contains(bytes.ToLower(view), []byte(ph)) {
				t.Errorf("%s holds an evaluation phrase", d.file)
			}
		}
	}
	// No evaluation question, diagnosis name or label note appears, whole, in
	// the prototype's own source either. Paraphrases cannot be caught this
	// way; the demo's text is written from what its views show.
	scanned := 0
	err = filepath.WalkDir("../../web/src", func(p string, e os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if e.IsDir() && e.Name() == "views" {
			return filepath.SkipDir
		}
		if e.IsDir() || strings.HasSuffix(p, ".test.ts") {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		scanned++
		text := strings.ToLower(string(b))
		for _, ph := range phrases {
			if len(ph) >= 12 && strings.Contains(text, ph) {
				t.Errorf("%s holds an evaluation phrase", p)
			}
		}
		return nil
	})
	if err != nil || scanned < 5 {
		t.Fatalf("scanned %d files: %v", scanned, err)
	}
}
