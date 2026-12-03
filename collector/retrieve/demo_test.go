package retrieve

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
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
	// The labels of the no-match evaluation (matches.json) are kept out too:
	// their questions, reasons and notes.
	var matches struct {
		Questions []struct {
			Question string `json:"question"`
			Reason   string `json:"reason"`
			Relevant []span `json:"relevant"`
		} `json:"questions"`
	}
	mraw, err := os.ReadFile(filepath.Join(evalDir, "matches.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(mraw, &matches); err != nil || len(matches.Questions) == 0 {
		t.Fatal("no labels read from matches.json")
	}
	for _, q := range matches.Questions {
		questions[q.Question] = true
		phrases = append(phrases, strings.ToLower(q.Question), strings.ToLower(q.Reason))
		for _, s := range q.Relevant {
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
		// The demo views are checked above. The example's nine inputs are the
		// evaluation's own inputs, byte for byte (TestWebExamples), so a label
		// note that quotes them is not a leak; the example's other files are
		// scanned.
		if e.IsDir() && e.Name() == "views" {
			return filepath.SkipDir
		}
		if e.IsDir() || strings.HasSuffix(p, ".test.ts") {
			return nil
		}
		if input, _ := filepath.Match("case-[a-c]-*.json", e.Name()); input && filepath.Base(filepath.Dir(p)) == "examples" {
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
	// Nor is any question of the WebAssembly agreement set an evaluation
	// question.
	agreement, err := os.ReadFile(filepath.Join(examplesDir, "agreement.json"))
	if err != nil {
		t.Fatal(err)
	}
	var set agreementSet
	if err := json.Unmarshal(agreement, &set); err != nil {
		t.Fatal(err)
	}
	for _, a := range set.Questions {
		if questions[a.Question] {
			t.Errorf("the agreement set asks an evaluation question")
		}
	}
}

// The synthetic example of the web prototype's new-question page
// (web/src/lib/examples): each case's three evaluation inputs, byte for byte,
// which the page ranks with this package compiled to WebAssembly.
const examplesDir = "../../web/src/lib/examples"

var exampleCases = []string{"case-a", "case-b", "case-c"}

func TestWebExamples(t *testing.T) {
	want := map[string]bool{"files.ts": true, "agreement.json": true, "agreement-v1.json": true}
	for _, c := range exampleCases {
		for _, r := range []string{"failed", "baseline", "supplement"} {
			name := c + "-" + r + ".json"
			want[name] = true
			stored, err := os.ReadFile(filepath.Join(evalDir, "inputs", name))
			if err != nil {
				t.Fatal(err)
			}
			copied, err := os.ReadFile(filepath.Join(examplesDir, name))
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(stored, copied) {
				t.Errorf("%s differs from the evaluation's input", name)
			}
		}
	}
	entries, err := os.ReadDir(examplesDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if !want[e.Name()] {
			t.Errorf("%s/%s is not part of the example", examplesDir, e.Name())
		}
	}
}

// The questions on which the web prototype's tests compare the WebAssembly
// build with this package (web/src/lib/examples/agreement.json). For each
// case: questions made from the words of its own passages, so that most of
// them match, in one, two and several words, in capitals and with
// punctuation; questions at the edges (below); and three that share no word
// with any passage. Each carries the SHA-256 of the view this package builds.
// Run with -update-demo to rewrite.
type agreementSet struct {
	Note      string           `json:"note"`
	Questions []agreementEntry `json:"questions"`
}

type agreementEntry struct {
	Case       string `json:"case"`
	Question   string `json:"question"`
	ViewSHA256 string `json:"view_sha256"`
	Matched    int    `json:"matched"`
	Listed     int    `json:"listed"`
}

// vocabulary gives the distinct words of one case's passages, in byte order.
func vocabulary(t *testing.T, f, b, s []byte) []string {
	t.Helper()
	fl, err := jobLog(f)
	if err != nil {
		t.Fatal(err)
	}
	bl, err := jobLog(b)
	if err != nil {
		t.Fatal(err)
	}
	var sup supplementDoc
	if err := json.Unmarshal(s, &sup); err != nil {
		t.Fatal(err)
	}
	all := append(logPassages(fl, "failed_bundle", "failed"), logPassages(bl, "success_artifact", "baseline")...)
	src, err := sourcePassages(&sup)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, p := range append(all, src...) {
		for _, text := range p.text {
			for _, w := range tokens(text, p.logLines) {
				seen[w] = true
			}
		}
	}
	var out []string
	for w := range seen {
		out = append(out, w)
	}
	sort.Strings(out)
	return out
}

func agreementQuestions(vocab []string) []string {
	n := len(vocab)
	w := func(i int) string { return vocab[i%n] }
	var qs []string
	for i := 0; i < 20; i++ {
		qs = append(qs, w(i*n/20))
	}
	for i := 0; i < 16; i++ {
		qs = append(qs, w(i*37+5)+" "+w(i*61+11))
	}
	for i := 0; i < 10; i++ {
		qs = append(qs, "Which "+w(i*13+2)+" and "+w(i*29+7)+" lines mention "+w(i*43+3)+"?")
	}
	for i := 0; i < 4; i++ {
		qs = append(qs, strings.ToUpper(w(i*17+1))+"!!! "+w(i*19+4)+"...")
	}
	// The edges: the 64 shortest words, so that most passages match and the
	// cut at k and its tie-break are reached; a question of exactly 512
	// bytes; repeated words; capitals and letters outside ASCII; a word of 64
	// characters, one of them outside the Basic Multilingual Plane; and two
	// letters that Unicode added in version 17.
	short := append([]string(nil), vocab...)
	sort.SliceStable(short, func(i, j int) bool { return len(short[i]) < len(short[j]) })
	short = short[:min(64, len(short))]
	sort.Strings(short)
	qs = append(qs,
		strings.Join(short, " "),
		w(3)+" "+strings.Repeat("?", MaxQuestionBytes-len(w(3))-1),
		w(2)+" "+w(2)+" "+strings.ToUpper(w(2))+" "+w(9)+" "+w(9),
		"ÉCHEC "+strings.ToUpper(w(5))+" Straße Ünïcödé",
		strings.Repeat("x", 63)+"\U0001D41A "+w(7),
		"\U000323B0\U000323B1 "+w(11),
	)
	return append(qs, "zebra quokka", "xylophone vibraphone", "qwertyuiop asdfghjkl")
}

func TestWasmAgreement(t *testing.T) {
	set := agreementSet{Note: "Questions on which the web prototype's tests compare the retriever compiled to WebAssembly with the Go retriever, on the synthetic example; written by collector/retrieve/demo_test.go."}
	cut, full, longest := 0, 0, 0
	for i, c := range exampleCases {
		f, b, s := evalInputs(t, scenarios()[i])
		for _, q := range agreementQuestions(vocabulary(t, f, b, s)) {
			v, raw, err := Build(f, b, s, q, DefaultK)
			if err != nil {
				t.Fatalf("%s %q: %v", c, q, err)
			}
			if v.Ranking.Matched > v.Ranking.Listed {
				cut++
			}
			if len(v.Question.Tokens) == MaxQuestionTokens {
				full++
			}
			longest = max(longest, len(q))
			sum := sha256.Sum256(raw)
			set.Questions = append(set.Questions, agreementEntry{Case: c, Question: q, ViewSHA256: hex.EncodeToString(sum[:]), Matched: v.Ranking.Matched, Listed: v.Ranking.Listed})
		}
	}
	raw, err := json.MarshalIndent(set, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	raw = append(raw, '\n')
	path := filepath.Join(examplesDir, "agreement.json")
	if *updateDemo {
		if err := os.WriteFile(path, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	stored, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run with -update-demo to create it)", err)
	}
	if !bytes.Equal(stored, raw) {
		t.Errorf("agreement.json differs from the retriever's output")
	}
	zero := 0
	for _, a := range set.Questions {
		if a.Matched == 0 {
			zero++
		}
	}
	if len(set.Questions) < 150 || zero < 9 || cut < 1 || full < 1 || longest != MaxQuestionBytes {
		t.Errorf("%d questions, %d with no match, %d cut at k, %d of %d words, longest %d bytes", len(set.Questions), zero, cut, full, MaxQuestionTokens, longest)
	}
}
