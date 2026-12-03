package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"aftergreen/collector/retrieve"
	"aftergreen/contracts/bundle"
)

// run is what the page calls, compiled to WebAssembly; here it runs natively.
// It must give what aftergreen-retrieve gives for the same bytes: the same
// view, or the same refusal.

func input(t *testing.T, c, role string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("../../../eval/retrieval/inputs", "case-"+c+"-"+role+".json"))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func inputs(t *testing.T, c string) [3][]byte {
	return [3][]byte{input(t, c, "failed"), input(t, c, "baseline"), input(t, c, "supplement")}
}

func refusalOf(t *testing.T, r result) map[string]any {
	t.Helper()
	if r.View != nil || r.Refusal == nil {
		t.Fatalf("got a view, want a refusal")
	}
	raw, err := json.Marshal(r.Refusal)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	for k := range m {
		switch k {
		case "schema", "outcome", "code", "validator_code", "fields", "supplement_code":
		default:
			t.Errorf("a refusal holds %q", k)
		}
	}
	return m
}

func TestRunGivesTheStoredDemoViews(t *testing.T) {
	views, _ := filepath.Glob("../../../web/src/lib/demo/views/case-*.json")
	if len(views) != 9 {
		t.Fatalf("%d demo views", len(views))
	}
	for _, p := range views {
		stored, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		var v struct {
			Question struct {
				Text string `json:"text"`
			} `json:"question"`
		}
		if err := json.Unmarshal(stored, &v); err != nil {
			t.Fatal(err)
		}
		c := strings.TrimPrefix(filepath.Base(p), "case-")[:1]
		r := run(inputs(t, c), v.Question.Text, retrieve.Schema)
		if !bytes.Equal(r.View, stored) {
			t.Errorf("%s: run differs from the stored view", filepath.Base(p))
		}
		in := inputs(t, c)
		_, raw, err := retrieve.Build(in[0], in[1], in[2], v.Question.Text, retrieve.DefaultK)
		if err != nil || !bytes.Equal(raw, r.View) {
			t.Errorf("%s: run differs from Build", filepath.Base(p))
		}
	}
}

// dotted is case A's failed bundle with the repository name "..", which the
// bundle contract allows and the supplement's binding refuses; its evidence
// digest is recomputed, so that the bundle stays valid.
func dotted(t *testing.T) []byte {
	t.Helper()
	f := input(t, "a", "failed")
	d := bytes.Replace(f, []byte(`"full_name":"example-org/example-repo"`), []byte(`"full_name":"example-org/.."`), 1)
	var doc struct {
		EvidenceSHA256 string `json:"evidence_sha256"`
	}
	if bytes.Equal(d, f) || json.Unmarshal(f, &doc) != nil {
		t.Fatal("the repository name was not found")
	}
	digest, res := bundle.DigestV1(d)
	if !res.Accepted() {
		t.Fatal("the edited bundle has no digest")
	}
	d = bytes.Replace(d, []byte(doc.EvidenceSHA256), []byte(digest), 1)
	if !bundle.ValidateV1(d).Accepted() {
		t.Fatal("the edited bundle is not valid")
	}
	return d
}

func TestRunRefusesWhatTheCommandRefuses(t *testing.T) {
	a, b := inputs(t, "a"), inputs(t, "b")
	for _, c := range []struct {
		name string
		in   [3][]byte
		q    string
		code string
	}{
		{"swapped", [3][]byte{a[1], a[0], a[2]}, "npm error", "inputs_swapped"},
		{"a baseline captured for another job", [3][]byte{a[0], b[1], a[2]}, "npm error", "reference_mismatch"},
		{"a supplement for another pair", [3][]byte{a[0], a[1], b[2]}, "npm error", "supplement_rejected"},
		{"a failed bundle that is not JSON", [3][]byte{[]byte("not json"), a[1], a[2]}, "npm error", "failed_invalid"},
		{"a baseline that is a bundle", [3][]byte{a[0], a[0], a[2]}, "npm error", "baseline_is_bundle"},
		{"an empty question", a, "", "question_invalid"},
		{"a question with no word", a, "?! - .", "question_invalid"},
		{"a question over 512 bytes", a, strings.Repeat("npm ", 129), "question_invalid"},
		{"a question with a control character", a, "npm\x00error", "question_invalid"},
		{"a question with a tab", a, "npm\terror", "question_invalid"},
		{"a question of ill-formed UTF-8", a, "npm \xff error", "question_invalid"},
		{"65 distinct words", a, words(65), "question_invalid"},
		{"a repository name the supplement cannot use", [3][]byte{dotted(t), a[1], a[2]}, "npm error", "repository_name_unusable"},
	} {
		m := refusalOf(t, run(c.in, c.q, retrieve.Schema))
		if m["code"] != c.code {
			t.Errorf("%s: code %v, want %s", c.name, m["code"], c.code)
		}
		// The command's own refusal for the same bytes.
		_, _, err := retrieve.Build(c.in[0], c.in[1], c.in[2], c.q, retrieve.DefaultK)
		var ref *retrieve.Refusal
		if !errors.As(err, &ref) || ref.Code != c.code {
			t.Errorf("%s: Build refuses with %v", c.name, err)
		}
	}
}

// words gives n distinct two-letter words.
func words(n int) string {
	var w []string
	for i := 0; i < n; i++ {
		w = append(w, string(rune('a'+i/26))+string(rune('a'+i%26)))
	}
	return strings.Join(w, " ")
}

func TestRunRanksAQuestionAtItsLimits(t *testing.T) {
	a := inputs(t, "a")
	for _, q := range []string{words(64), "npm " + strings.Repeat("?", retrieve.MaxQuestionBytes-4), strings.Repeat("x", 63) + "\U0001D41A"} {
		if r := run(a, q, retrieve.Schema); r.View == nil {
			t.Errorf("%.20q: refused %+v", q, r.Refusal)
		}
	}
}

func TestBoundCutsAtTheCommandsLimit(t *testing.T) {
	for i, limit := range Limits {
		var in [3][]byte
		in[i] = make([]byte, limit+100)
		if got := bound(in)[i]; len(got) != limit+1 {
			t.Errorf("input %d: %d bytes kept, want %d", i, len(got), limit+1)
		}
		for _, n := range []int{0, limit, limit + 1} {
			in[i] = make([]byte, n)
			if got := bound(in)[i]; len(got) != n {
				t.Errorf("input %d of %d bytes: %d kept", i, n, len(got))
			}
		}
	}
	// A longer input is refused as the command refuses the bytes it reads.
	a := inputs(t, "a")
	big := append(bytes.Clone(a[0]), bytes.Repeat([]byte(" "), Limits[0]+100)...)
	m := refusalOf(t, run([3][]byte{big, a[1], a[2]}, "npm error", retrieve.Schema))
	_, _, err := retrieve.Build(big[:Limits[0]+1], a[1], a[2], "npm error", retrieve.DefaultK)
	var ref *retrieve.Refusal
	if !errors.As(err, &ref) || m["code"] != ref.Code || m["validator_code"] != ref.ValidatorCode {
		t.Errorf("%v, the command %v", m, err)
	}
}

func TestSafelyTurnsAPanicIntoAFixedRefusal(t *testing.T) {
	r := safely(retrieve.Refused, func() result { panic("probe SECRET") })
	if !r.recovered || r.View != nil || r.Refusal == nil || r.Refusal.Code != "build_failed" || r.Refusal.Schema != retrieve.SummarySchema {
		t.Fatalf("%+v", r)
	}
	if v1 := safely(retrieve.RefusedV1, func() result { panic("probe") }); !v1.recovered || v1.Refusal.Schema != retrieve.SummarySchemaV1 {
		t.Errorf("a v1 request's panic: %+v", v1)
	}
	raw, _ := json.Marshal(r.Refusal)
	if bytes.Contains(raw, []byte("SECRET")) {
		t.Error("the refusal repeats the panic")
	}
}

func TestRunListsNoCardWhenNoWordIsShared(t *testing.T) {
	r := run(inputs(t, "c"), "zebra quokka", retrieve.Schema)
	if r.View == nil {
		t.Fatalf("refused: %+v", r.Refusal)
	}
	var v retrieve.View
	if err := json.Unmarshal(r.View, &v); err != nil {
		t.Fatal(err)
	}
	if v.Ranking.Matched != 0 || len(v.Cards) != 0 || v.Index.Passages == 0 {
		t.Errorf("matched %d, %d cards, %d passages", v.Ranking.Matched, len(v.Cards), v.Index.Passages)
	}
}

// Damaged inputs give a refusal, never a panic, and no refusal repeats a
// piece of an input.
func TestRunNeverPanicsOrEchoesInput(t *testing.T) {
	a := inputs(t, "a")
	rng := rand.New(rand.NewPCG(7, 11))
	for i := 0; i < 300; i++ {
		var in [3][]byte
		for j := range in {
			b := bytes.Clone(a[j])
			for k := 0; k < 1+rng.IntN(8); k++ {
				b[rng.IntN(len(b))] = byte(rng.IntN(256))
			}
			if rng.IntN(4) == 0 {
				b = b[:rng.IntN(len(b))]
			}
			in[j] = b
		}
		r := run(in, "npm error install", retrieve.Schema)
		if r.recovered {
			t.Fatalf("input %d: a panic was recovered", i)
		}
		if r.View != nil {
			continue
		}
		raw, _ := json.Marshal(r.Refusal)
		for j := range in {
			for off := 0; off+24 <= len(in[j]); off += 97 {
				if piece := in[j][off : off+24]; bytes.Contains(raw, piece) {
					t.Fatalf("a refusal repeats input bytes %q", piece)
				}
			}
		}
	}
}

// With the version aftergreen.retrieval.v1, run gives BuildV1's bytes for the
// same inputs, and its refusals in summary v1; an unknown version gives the
// fixed build_failed refusal, before any input is read.
func TestRunBuildsV1AsBuildV1Does(t *testing.T) {
	for _, c := range []string{"a", "b", "c"} {
		in := inputs(t, c)
		for _, q := range []string{"npm error engine", "the of", "zebra quokka", "Which steps changed with the workflow?"} {
			r := run(in, q, retrieve.SchemaV1)
			_, raw, err := retrieve.BuildV1(in[0], in[1], in[2], q, retrieve.DefaultK)
			if err != nil || r.View == nil || !bytes.Equal(r.View, raw) {
				t.Errorf("case %s %q: run v1 differs from BuildV1", c, q)
			}
		}
	}
	a, b := inputs(t, "a"), inputs(t, "b")
	m := refusalOf(t, run([3][]byte{a[0], b[1], a[2]}, "npm error", retrieve.SchemaV1))
	if m["schema"] != retrieve.SummarySchemaV1 || m["code"] != "reference_mismatch" {
		t.Errorf("a v1 refusal: %v", m)
	}
	m = refusalOf(t, run(a, "tab\there", retrieve.SchemaV1))
	if m["schema"] != retrieve.SummarySchemaV1 || m["code"] != "question_invalid" {
		t.Errorf("a v1 question refusal: %v", m)
	}
	for _, schema := range []string{"", "aftergreen.retrieval.v2", "aftergreen.retrieval.v1 ", strings.Repeat("v", MaxSchemaBytes+1)} {
		m := refusalOf(t, run(a, "npm error", schema))
		if m["code"] != "build_failed" || m["schema"] != retrieve.SummarySchema {
			t.Errorf("schema %q: %v", schema, m)
		}
	}
}
