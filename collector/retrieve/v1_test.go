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

// Contract v1 (contracts/retrieval-v1.md): the v0 ranking, with the
// question's function words and the number of matched passages that share
// any other word.

var updateAgreementV1 = flag.Bool("update-agreement-v1", false, "rewrite the v1 digests of the WebAssembly agreement set")

func storedCase(t *testing.T, c string) (f, b, s []byte) {
	t.Helper()
	dir := filepath.Join(evalDir, "inputs")
	return readFile(t, filepath.Join(dir, c+"-failed.json")), readFile(t, filepath.Join(dir, c+"-baseline.json")), readFile(t, filepath.Join(dir, c+"-supplement.json"))
}

// The list in the code is the contract's: the same classes, in order, 206
// distinct words, each one token of its own.
func TestFunctionWordsAreTheContracts(t *testing.T) {
	doc := string(readFile(t, "../../contracts/retrieval-v1.md"))
	_, section, ok := strings.Cut(doc, "## 3.1 Function words")
	if !ok {
		t.Fatal("the contract has no section 3.1")
	}
	_, block, ok1 := strings.Cut(section, "```text\n")
	block, _, ok2 := strings.Cut(block, "```")
	if !ok1 || !ok2 {
		t.Fatal("section 3.1 has no list")
	}
	lines := strings.Split(strings.TrimSuffix(block, "\n"), "\n")
	if len(lines) != len(functionWordClasses) {
		t.Fatalf("the contract lists %d classes; the code %d", len(lines), len(functionWordClasses))
	}
	seen := map[string]bool{}
	for i, l := range lines {
		class, words, _ := strings.Cut(l, ": ")
		if class != functionWordClasses[i].class || words != functionWordClasses[i].words {
			t.Errorf("class %d (%s) differs from the contract", i, functionWordClasses[i].class)
		}
		for _, w := range strings.Fields(words) {
			if seen[w] {
				t.Errorf("%q is listed twice", w)
			}
			seen[w] = true
			if got := tokens(w, false); len(got) != 1 || got[0] != w {
				t.Errorf("%q is not one token", w)
			}
		}
	}
	if len(seen) != 206 || len(functionWords) != 206 || !strings.Contains(doc, "206 English words") {
		t.Errorf("%d words in the contract's list, %d in the code; the contract must say 206", len(seen), len(functionWords))
	}
}

// Both new members are always written, in their place: [] and 0 included.
func TestV1WritesItsMembers(t *testing.T) {
	f, b, s := storedCase(t, "case-a")
	v, raw, err := BuildV1(f, b, s, "engine node", DefaultK)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(raw, []byte(`"function_words": []`)) || v.Ranking.Matched == 0 || *v.Ranking.ContentMatched != v.Ranking.Matched {
		t.Errorf("no function word: function_words must be [] and content_matched equal matched (%d), got %d", v.Ranking.Matched, *v.Ranking.ContentMatched)
	}
	v, raw, err = BuildV1(f, b, s, "of the", DefaultK)
	if err != nil {
		t.Fatal(err)
	}
	if v.Ranking.Matched == 0 || !bytes.Contains(raw, []byte(`"content_matched": 0`)) {
		t.Errorf("only function words shared: matched %d, content_matched must be written as 0", v.Ranking.Matched)
	}
	order := []string{`"text"`, `"tokens"`, `"function_words"`, `"k"`, `"matched"`, `"listed"`, `"content_matched"`, `"cards"`}
	last := -1
	for _, m := range order {
		i := bytes.Index(raw, []byte(m))
		if i < last {
			t.Errorf("%s is out of order", m)
		}
		last = i
	}
	if v.Schema != SchemaV1 || len(v.Statements) != 5 || v.Statements[4] != StatementsV1[4] || !strings.Contains(string(raw), `"aftergreen.retrieval.v1"`) {
		t.Error("a v1 view names v1 and holds five statements")
	}
	_, raw0, err := Build(f, b, s, "of the", DefaultK)
	if err != nil || bytes.Contains(raw0, []byte("function_words")) || bytes.Contains(raw0, []byte("content_matched")) {
		t.Error("a v0 view holds neither v1 member")
	}
}

type caseQuestion struct{ c, q string }

// questionsOf gives the agreement set's, the demo's and the evaluation's
// labeled questions, with their cases.
func questionsOf(t *testing.T) []caseQuestion {
	t.Helper()
	var out []caseQuestion
	for i, c := range exampleCases {
		f, b, s := evalInputs(t, scenarios()[i])
		for _, q := range agreementQuestions(vocabulary(t, f, b, s)) {
			out = append(out, caseQuestion{c, q})
		}
	}
	for _, d := range demoQuestions {
		out = append(out, caseQuestion{exampleCases[d.scenario], d.question})
	}
	var labels struct {
		Cases []struct {
			ID      string `json:"id"`
			Queries []struct {
				Question string `json:"question"`
			} `json:"queries"`
		} `json:"cases"`
		Negatives []struct {
			Case     string `json:"case"`
			Question string `json:"question"`
		} `json:"negatives"`
	}
	if err := json.Unmarshal(readFile(t, filepath.Join(evalDir, "queries.json")), &labels); err != nil {
		t.Fatal(err)
	}
	for _, c := range labels.Cases {
		for _, q := range c.Queries {
			out = append(out, caseQuestion{c.ID, q.Question})
		}
	}
	for _, n := range labels.Negatives {
		if n.Case != "" {
			out = append(out, caseQuestion{n.Case, n.Question})
		}
	}
	return out
}

// A v1 view, without its two members and fifth statement and named v0, is
// the v0 view byte for byte, for every k; its counts keep their invariants.
func TestV1RanksAsV0(t *testing.T) {
	qs := questionsOf(t)
	if len(qs) < 190 {
		t.Fatalf("only %d questions", len(qs))
	}
	for _, cq := range qs {
		f, b, s := storedCase(t, cq.c)
		content := -1
		for _, k := range []int{1, DefaultK, MaxK} {
			_, raw0, err0 := Build(f, b, s, cq.q, k)
			v1, raw1, err1 := BuildV1(f, b, s, cq.q, k)
			if (err0 == nil) != (err1 == nil) {
				t.Errorf("%s %q k=%d: v0 and v1 disagree on refusing", cq.c, cq.q, k)
				continue
			}
			if err0 != nil {
				continue
			}
			p := *v1
			p.Schema, p.Statements = Schema, Statements
			p.Question.FunctionWords, p.Ranking.ContentMatched = nil, nil
			got, err := Encode(&p)
			if err != nil || !bytes.Equal(got, raw0) {
				t.Errorf("%s %q k=%d: the v1 view does not reduce to the v0 view", cq.c, cq.q, k)
			}
			if Check(raw1, f, b, s) != nil {
				t.Errorf("%s %q k=%d: the v1 view fails its check", cq.c, cq.q, k)
			}
			fw, cm := *v1.Question.FunctionWords, *v1.Ranking.ContentMatched
			if cm > v1.Ranking.Matched || (len(fw) == 0 && cm != v1.Ranking.Matched) || (len(fw) == len(v1.Question.Tokens) && cm != 0) {
				t.Errorf("%s %q k=%d: content_matched %d breaks an invariant (matched %d)", cq.c, cq.q, k, cm, v1.Ranking.Matched)
			}
			if content >= 0 && cm != content {
				t.Errorf("%s %q: content_matched depends on k", cq.c, cq.q)
			}
			content = cm
			// Listed cards with another word are at most content_matched,
			// and all of them when every match is listed.
			withOther := 0
			for _, c := range v1.Cards {
				for _, term := range c.MatchedTerms {
					if !IsFunctionWord(term) {
						withOther++
						break
					}
				}
			}
			if withOther > cm || (v1.Ranking.Listed == v1.Ranking.Matched && withOther != cm) {
				t.Errorf("%s %q k=%d: %d listed cards share another word; content_matched %d", cq.c, cq.q, k, withOther, cm)
			}
		}
	}
}

// content_matched counts every matched passage, listed or not: a passage
// that shares only a function word can rank first, and the count does not
// change with k.
func TestRankCountsContentMatches(t *testing.T) {
	long := []string{"npm", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8", "a9", "a10", "a11"}
	ps := []passage{
		{input: "failed_bundle", side: "failed", source: "a", start: 1, tokens: []string{"the", "the", "the"}},
		{input: "failed_bundle", side: "failed", source: "a", start: 9, tokens: long},
		{input: "failed_bundle", side: "failed", source: "a", start: 17, tokens: []string{"zeta"}},
	}
	cards, matched, content := rank(ps, []string{"npm", "the"}, 1)
	if matched != 2 || content != 1 || len(cards) != 1 || cards[0].Span.Start != 1 || len(cards[0].MatchedTerms) != 1 || cards[0].MatchedTerms[0] != "the" {
		t.Errorf("k=1: matched %d, content %d, first card %v", matched, content, cards)
	}
	if _, _, c50 := rank(ps, []string{"npm", "the"}, 50); c50 != content {
		t.Errorf("content_matched is %d at k=50 and %d at k=1", c50, content)
	}
	if _, m, c := rank(ps, []string{"npm", "zeta"}, 10); c != m || m != 2 {
		t.Errorf("no function word: matched %d, content %d", m, c)
	}
	if _, m, c := rank(ps, []string{"the"}, 10); c != 0 || m != 1 {
		t.Errorf("only function words: matched %d, content %d", m, c)
	}
	if cards, m, c := rank(nil, []string{"the"}, 10); len(cards) != 0 || m != 0 || c != 0 {
		t.Error("no passage")
	}
}

// The check rebuilds each version as its schema names it, and finds every
// change to the v1 members.
func TestCheckV1(t *testing.T) {
	f, b, s := storedCase(t, "case-a")
	v, raw, err := BuildV1(f, b, s, "npm the", DefaultK)
	if err != nil {
		t.Fatal(err)
	}
	_, raw0, err := Build(f, b, s, "npm the", DefaultK)
	if err != nil {
		t.Fatal(err)
	}
	if Check(raw, f, b, s) != nil || Check(raw0, f, b, s) != nil {
		t.Fatal("unchanged views must pass")
	}
	if CheckedSchema(raw) != SchemaV1 || CheckedSchema(raw0) != Schema || CheckedSchema([]byte(`{"schema":"aftergreen.retrieval.v9"}`)) != Schema || CheckedSchema([]byte("not json")) != Schema {
		t.Error("CheckedSchema names v1 only for a v1 view")
	}
	if *v.Ranking.ContentMatched == 0 || *v.Ranking.ContentMatched == v.Ranking.Matched {
		t.Fatalf("the case needs both kinds of match: matched %d, content %d", v.Ranking.Matched, *v.Ranking.ContentMatched)
	}
	forge := func(raw []byte, change func(*View)) []byte {
		var x View
		if err := json.Unmarshal(raw, &x); err != nil {
			t.Fatal(err)
		}
		change(&x)
		out, err := Encode(&x)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	cases := []struct {
		name    string
		raw     []byte
		code    string
		pointer string
	}{
		{"content_matched raised", forge(raw, func(x *View) { n := *x.Ranking.ContentMatched + 1; x.Ranking.ContentMatched = &n }), "view_mismatch", "/ranking"},
		{"content_matched lowered", forge(raw, func(x *View) { n := 0; x.Ranking.ContentMatched = &n }), "view_mismatch", "/ranking"},
		{"function_words dropped", forge(raw, func(x *View) { w := []string{}; x.Question.FunctionWords = &w }), "view_mismatch", "/question"},
		{"a token called a function word", forge(raw, func(x *View) {
			w := append([]string{"npm"}, *x.Question.FunctionWords...)
			x.Question.FunctionWords = &w
		}), "view_mismatch", "/question"},
		{"fifth statement edited", forge(raw, func(x *View) { x.Statements[4] = "Function words are ignored." }), "view_mismatch", "/statements"},
		{"v1 relabelled v0", forge(raw, func(x *View) { x.Schema = Schema }), "view_mismatch", "/statements"},
		{"v0 relabelled v1", forge(raw0, func(x *View) { x.Schema = SchemaV1 }), "view_mismatch", "/statements"},
		{"v0 with function_words injected", forge(raw0, func(x *View) { w := []string{"the"}; x.Question.FunctionWords = &w }), "view_mismatch", "/question"},
		{"v0 with content_matched injected", forge(raw0, func(x *View) { n := 1; x.Ranking.ContentMatched = &n }), "view_mismatch", "/ranking"},
		{"unknown schema", forge(raw, func(x *View) { x.Schema = "aftergreen.retrieval.v2" }), "view_invalid", ""},
	}
	for _, c := range cases {
		p := Check(c.raw, f, b, s)
		if len(p) != 1 || p[0].Code != c.code || p[0].Pointer != c.pointer {
			t.Errorf("%s: got %+v; want %s at %q", c.name, p, c.code, c.pointer)
		}
	}
}

// A v0 view's summary is as before; a v1 view's is summary v1, with counts
// only.
func TestSummaryV1(t *testing.T) {
	f, b, s := storedCase(t, "case-a")
	q := "of the npm"
	v0, raw0, err := Build(f, b, s, q, DefaultK)
	if err != nil {
		t.Fatal(err)
	}
	v1, raw1, err := BuildV1(f, b, s, q, DefaultK)
	if err != nil {
		t.Fatal(err)
	}
	s0, _ := json.Marshal(Summarize(v0, raw0))
	s1, _ := json.Marshal(Summarize(v1, raw1))
	if bytes.Contains(s0, []byte("question_function_words")) || bytes.Contains(s0, []byte("content_matched")) || !bytes.Contains(s0, []byte(`"schema":"aftergreen.retrieval-summary.v0"`)) {
		t.Errorf("v0 summary changed: %s", s0)
	}
	var sum Summary
	if err := json.Unmarshal(s1, &sum); err != nil {
		t.Fatal(err)
	}
	if sum.Schema != SummarySchemaV1 || len(sum.Statements) != 5 || sum.QuestionFunctionWords == nil || *sum.QuestionFunctionWords != 2 ||
		sum.Ranking.ContentMatched == nil || *sum.Ranking.ContentMatched != *v1.Ranking.ContentMatched {
		t.Errorf("v1 summary: %s", s1)
	}
	for _, leak := range []string{`"tokens"`, `"function_words"`, `"of the npm"`, `"text"`, `"matched_terms"`} {
		if bytes.Contains(s1, []byte(leak)) {
			t.Errorf("the v1 summary holds %s", leak)
		}
	}
	if RefusedV1(&Refusal{Code: "question_invalid"}).Schema != SummarySchemaV1 || Refused(&Refusal{Code: "question_invalid"}).Schema != SummarySchema {
		t.Error("refusal summaries name their version")
	}
}

// The v1 views of the agreement set's questions, by SHA-256, for the web
// prototype's WebAssembly test. agreement.json keeps the v0 digests and is
// written only by -update-demo; this file only by -update-agreement-v1.
type agreementV1Set struct {
	Note      string             `json:"note"`
	Questions []agreementV1Entry `json:"questions"`
}

type agreementV1Entry struct {
	Case           string `json:"case"`
	Question       string `json:"question"`
	ViewSHA256     string `json:"view_sha256"`
	ContentMatched int    `json:"content_matched"`
}

func TestWasmAgreementV1(t *testing.T) {
	set := agreementV1Set{Note: "The v1 views (contracts/retrieval-v1.md) of the agreement set's questions, on which the web prototype's tests compare the retriever compiled to WebAssembly with the Go retriever; written by collector/retrieve/v1_test.go. agreement.json keeps their v0 views."}
	var v0 agreementSet
	if err := json.Unmarshal(readFile(t, filepath.Join(examplesDir, "agreement.json")), &v0); err != nil {
		t.Fatal(err)
	}
	for i, c := range exampleCases {
		f, b, s := evalInputs(t, scenarios()[i])
		for _, q := range agreementQuestions(vocabulary(t, f, b, s)) {
			v, raw, err := BuildV1(f, b, s, q, DefaultK)
			if err != nil {
				t.Fatalf("%s %q: %v", c, q, err)
			}
			sum := sha256.Sum256(raw)
			set.Questions = append(set.Questions, agreementV1Entry{Case: c, Question: q, ViewSHA256: hex.EncodeToString(sum[:]), ContentMatched: *v.Ranking.ContentMatched})
		}
	}
	if len(set.Questions) != len(v0.Questions) {
		t.Fatalf("%d v1 questions, %d in agreement.json", len(set.Questions), len(v0.Questions))
	}
	for i := range set.Questions {
		if set.Questions[i].Case != v0.Questions[i].Case || set.Questions[i].Question != v0.Questions[i].Question {
			t.Fatalf("question %d is not agreement.json's", i)
		}
	}
	raw, err := json.MarshalIndent(set, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	raw = append(raw, '\n')
	path := filepath.Join(examplesDir, "agreement-v1.json")
	if *updateAgreementV1 {
		if err := os.WriteFile(path, raw, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	stored, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("%v (run with -update-agreement-v1 to create it)", err)
	}
	if !bytes.Equal(stored, raw) {
		t.Errorf("agreement-v1.json differs from the retriever's output")
	}
}

// The categories of eval/retrieval/matches.json hold, by which of each
// question's words the indexed passages contain, before anything is ranked:
// the outside_* categories by the words shared with any passage, and
// listed_word_evidence and mixed by the words shared with the passages that
// hold their relevant spans. With -v it logs each question's shared words.
func TestMatchCategories(t *testing.T) {
	var set struct {
		Questions []struct {
			ID       string `json:"id"`
			Case     string `json:"case"`
			Category string `json:"category"`
			Question string `json:"question"`
			Relevant []struct {
				Input  string `json:"input"`
				Side   string `json:"side"`
				Source string `json:"source"`
				Start  int    `json:"start"`
				End    int    `json:"end"`
			} `json:"relevant"`
		} `json:"questions"`
	}
	if err := json.Unmarshal(readFile(t, filepath.Join(evalDir, "matches.json")), &set); err != nil || len(set.Questions) == 0 {
		t.Fatalf("matches.json: %v", err)
	}
	for _, q := range set.Questions {
		f, b, s := storedCase(t, q.Case)
		_, _, _, ps, err := indexed(f, b, s)
		if err != nil {
			t.Fatal(err)
		}
		if v, _, err := Build(f, b, s, "zz", DefaultK); err != nil || v.Index.Passages != len(ps) {
			t.Fatalf("%s: the passages differ from the view's index", q.Case)
		}
		qt, ok := questionTokens(q.Question)
		if !ok {
			t.Errorf("%s is not a question the retriever takes", q.ID)
			continue
		}
		shared := func(p passage) (fn, other []string) {
			has := map[string]bool{}
			for _, tk := range p.tokens {
				has[tk] = true
			}
			for _, tk := range qt {
				if has[tk] && functionWords[tk] {
					fn = append(fn, tk)
				} else if has[tk] {
					other = append(other, tk)
				}
			}
			return
		}
		anyFn, anyOther := map[string]bool{}, map[string]bool{}
		for _, p := range ps {
			fn, other := shared(p)
			for _, x := range fn {
				anyFn[x] = true
			}
			for _, x := range other {
				anyOther[x] = true
			}
		}
		class := "none"
		switch {
		case len(anyOther) > 0:
			class = "other"
		case len(anyFn) > 0:
			class = "function_words_only"
		}
		// The words that the passages holding the relevant spans share.
		relFn, relOther := map[string]bool{}, map[string]bool{}
		for _, sp := range q.Relevant {
			for _, p := range ps {
				if p.input == sp.Input && p.side == sp.Side && p.source == sp.Source && p.start <= sp.End && sp.Start <= p.end {
					fn, other := shared(p)
					for _, x := range fn {
						relFn[x] = true
					}
					for _, x := range other {
						relOther[x] = true
					}
				}
			}
		}
		t.Logf("%-4s %-22s %-20s shared function words %v, other words %v; at relevant spans %v, %v", q.ID, q.Category, class, keys(anyFn), keys(anyOther), keys(relFn), keys(relOther))
		want := map[string]string{"outside_common_words": "function_words_only", "outside_shared_word": "other", "outside_no_shared_word": "none",
			"listed_word_evidence": "function_words_only", "mixed": "other"}[q.Category]
		if want != "" && class != want {
			t.Errorf("%s (%s) shares %s with its case", q.ID, q.Category, class)
		}
		if (q.Category == "listed_word_evidence" || q.Category == "mixed") && (len(relFn) == 0 || len(relOther) > 0) {
			t.Errorf("%s (%s): its relevant passages share %v and %v", q.ID, q.Category, keys(relFn), keys(relOther))
		}
	}
}

func keys(m map[string]bool) []string {
	out := []string{}
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// The demo questions were written to match: each shares a word other than a
// function word with its case, so no demo question's v1 view says that it
// shares only common words.
func TestDemoQuestionsShareOtherWords(t *testing.T) {
	for _, d := range demoQuestions {
		f, b, s := storedCase(t, exampleCases[d.scenario])
		v, _, err := BuildV1(f, b, s, d.question, DefaultK)
		if err != nil {
			t.Fatalf("%s: %v", d.file, err)
		}
		if v.Ranking.Matched == 0 || *v.Ranking.ContentMatched == 0 {
			t.Errorf("%s: matched %d, content_matched %d", d.file, v.Ranking.Matched, *v.Ranking.ContentMatched)
		}
	}
}
