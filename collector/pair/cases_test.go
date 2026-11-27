package pair

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"aftergreen/collector/logbundle"
)

// The inputs of contracts/cases-pair-comparison-v0 are built here, by the Go
// producers, from the synthetic logs of pair_test.go and the edits below.
// None is a real GitHub run. Run with -update-cases to rewrite the inputs and
// the expected results; the test fails if a stored file differs. The
// expected results are this implementation's output once the hand-written
// tests in pair_test.go passed: they detect changes, and are not an
// independent derivation. The manifest, with each refusal's expected code, is
// written by hand.

var updateCases = flag.Bool("update-cases", false, "rewrite contracts/cases-pair-comparison-v0 inputs and expected results")

const casesDir = "../../contracts/cases-pair-comparison-v0"

type synthPair struct {
	name         string
	editF        func(*logbundle.Input)
	editB        func(*logbundle.SuccessInput)
	baselineOnly bool // a refusal case that pairs this baseline with the standard failed bundle
}

func synthPairs() []synthPair {
	var many []string
	for i := range 230 {
		many = append(many, fmt.Sprintf("Error: case %d", i))
	}
	return []synthPair{
		{name: "npm-failure"},
		{name: "same-commit", editB: func(in *logbundle.SuccessInput) { in.HeadSHA = shaFailed }},
		{name: "failed-log-missing", editF: func(in *logbundle.Input) {
			in.Log = logbundle.Log{MissingReason: "access_denied", Authentication: "gh_cli"}
		}},
		{name: "failed-log-prefix", editF: func(in *logbundle.Input) {
			// A simulated cut at the byte limit: the last received line ends
			// without a newline, and its exit code may be the start of a
			// longer one.
			lines := append(failedLines()[:19], "##[error]Process completed with exit code 13")
			in.Log = logOf(bytes.TrimSuffix(stamped("2026-11-02", lines), []byte("\n")))
			in.Log.Extent = "prefix"
		}},
		{name: "pairing-differs", editB: func(in *logbundle.SuccessInput) { in.Branch, in.JobName = "release", "unit" }},
		{name: "compared-fields-differ", editF: func(in *logbundle.Input) {
			in.FullName, in.WorkflowPath, in.JobLabels = "example-org/example-renamed", ".github/workflows/test.yml", []string{"ubuntu-24.04"}
		}, editB: func(in *logbundle.SuccessInput) { in.WorkflowID = 78 }},
		{name: "failed-rerun", editF: func(in *logbundle.Input) {
			in.RunAttempt, in.AttemptStartedAt = 2, "2026-11-02T11:00:05Z"
			in.JobStartedAt, in.JobCompletedAt = "2026-11-02T11:00:10Z", "2026-11-02T11:04:00Z"
		}, editB: func(in *logbundle.SuccessInput) {
			in.Failed.RunAttempt, in.Failed.AttemptStartedAt = 2, "2026-11-02T11:00:05Z"
		}},
		{name: "many-markers", editF: func(in *logbundle.Input) { in.Log = logOf(stamped("2026-11-02", many)) }},
		{name: "reference-run-mismatch", baselineOnly: true, editB: func(in *logbundle.SuccessInput) { in.Failed.RunID = 9003 }},
		{name: "reference-job-and-start-mismatch", baselineOnly: true, editB: func(in *logbundle.SuccessInput) {
			in.Failed.JobID, in.Failed.AttemptStartedAt = 90022, "2026-11-02T10:00:06Z"
		}},
		{name: "reference-repository-mismatch", baselineOnly: true, editB: func(in *logbundle.SuccessInput) { in.RepoID, in.Failed.RepoID = 4243, 4243 }},
		{name: "baseline-same-job-id", baselineOnly: true, editB: func(in *logbundle.SuccessInput) { in.JobID = 90021 }},
	}
}

// caseFiles returns every stored input file and its bytes, built afresh.
func caseFiles(t *testing.T) map[string][]byte {
	t.Helper()
	files := map[string][]byte{}
	for _, p := range synthPairs() {
		f, b := pairOf(t, p.editF, p.editB)
		if !p.baselineOnly {
			files["inputs/"+p.name+"-failed.json"] = f
		}
		files["inputs/"+p.name+"-baseline.json"] = b
	}
	// Copies of the standard pair with one included line changed and the
	// stored digest left as it was.
	f, b := pairOf(t, nil, nil)
	files["inputs/tampered-failed.json"] = bytes.Replace(f, []byte("npm error code ERESOLVE"), []byte("npm error code EINTEGRITY"), 1)
	files["inputs/tampered-baseline.json"] = bytes.Replace(b, []byte("added 812 packages"), []byte("added 813 packages"), 1)
	return files
}

func TestCaseInputs(t *testing.T) {
	for name, raw := range caseFiles(t) {
		path := filepath.Join(casesDir, name)
		if *updateCases {
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, raw, 0o644); err != nil {
				t.Fatal(err)
			}
			continue
		}
		stored, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("%s: %v (run with -update-cases to create it)", name, err)
		}
		if !bytes.Equal(stored, raw) {
			t.Errorf("%s differs from the producers' output for its synthetic log", name)
		}
	}
}

type caseManifest struct {
	Schema   string `json:"schema"`
	Contract string `json:"contract"`
	Cases    []struct {
		ID       string `json:"id"`
		Note     string `json:"note"`
		Failed   string `json:"failed"`
		Baseline string `json:"baseline"`
		Expect   struct {
			Result  string           `json:"result"`
			Refusal *RefusalDocument `json:"refusal"`
		} `json:"expect"`
	} `json:"cases"`
}

func loadManifest(t *testing.T) caseManifest {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(casesDir, "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var m caseManifest
	if err := dec.Decode(&m); err != nil {
		t.Fatalf("manifest.json: %v", err)
	}
	if m.Schema != "aftergreen.pair-comparison-cases.v0" || m.Contract != Schema {
		t.Fatalf("manifest schema %q, contract %q", m.Schema, m.Contract)
	}
	return m
}

func readCase(t *testing.T, name string) []byte {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(casesDir, name))
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// TestCases runs every manifest case: a result case must reproduce its
// expected file byte for byte, and verify; a refusal case must be refused
// with the expected code.
func TestCases(t *testing.T) {
	m := loadManifest(t)
	seen := map[string]bool{}
	results, refusals := 0, 0
	for _, c := range m.Cases {
		if seen[c.ID] {
			t.Fatalf("duplicate case %q", c.ID)
		}
		seen[c.ID] = true
		t.Run(c.ID, func(t *testing.T) {
			failed, baseline := readCase(t, c.Failed), readCase(t, c.Baseline)
			r, err := Compare(failed, baseline)
			switch {
			case c.Expect.Result != "" && c.Expect.Refusal == nil:
				results++
				if err != nil {
					t.Fatalf("refused: %v", err)
				}
				got, err := Encode(r)
				if err != nil {
					t.Fatal(err)
				}
				path := filepath.Join(casesDir, c.Expect.Result)
				if *updateCases {
					if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(path, got, 0o644); err != nil {
						t.Fatal(err)
					}
				}
				want := readCase(t, c.Expect.Result)
				if !bytes.Equal(got, want) {
					t.Fatalf("the result differs from %s", c.Expect.Result)
				}
				if p := Verify(failed, baseline, want); p != nil {
					t.Errorf("the expected result does not verify: %+v", p)
				}
				if p := Verify(baseline, failed, want); len(p) != 1 || p[0].Code != "inputs_swapped" {
					t.Errorf("with the inputs swapped: %+v", p)
				}
			case c.Expect.Result == "" && c.Expect.Refusal != nil:
				refusals++
				var ref *Refusal
				if !asRefusal(err, &ref) || r != nil {
					t.Fatalf("result %v, error %v; want a refusal", r != nil, err)
				}
				if got := ref.Document(); !reflect.DeepEqual(got, *c.Expect.Refusal) {
					t.Errorf("refusal %+v; want %+v", got, *c.Expect.Refusal)
				}
			default:
				t.Fatal("a case expects exactly one of result and refusal")
			}
		})
	}
	if results < 8 || refusals < 9 {
		t.Errorf("%d result and %d refusal cases; want at least 8 and 9", results, refusals)
	}
}

func asRefusal(err error, ref **Refusal) bool {
	r, ok := err.(*Refusal)
	if ok {
		*ref = r
	}
	return ok
}
