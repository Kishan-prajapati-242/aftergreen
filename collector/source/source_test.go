package source

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"aftergreen/collector/github"
	"aftergreen/collector/pair"
	"aftergreen/contracts/bundle"
)

// Hand-written expectations, derived by hand from the rules of
// contracts/source-context-v0.md. Every source text here is invented.

func lines(s ...string) [][]byte {
	out := make([][]byte, len(s))
	for i, l := range s {
		out[i] = []byte(l)
	}
	return out
}

func TestEditScript(t *testing.T) {
	for _, tc := range []struct {
		name             string
		baseline, failed [][]byte
		want             []editOp
		hunks            []HunkDoc
	}{
		{"a change and an addition", lines("a", "b", "c", "d"), lines("a", "x", "c", "d", "e"),
			[]editOp{{'m', 0, 0}, {'r', 1, -1}, {'a', -1, 1}, {'m', 2, 2}, {'m', 3, 3}, {'a', -1, 4}},
			[]HunkDoc{{Range{2, 1}, Range{2, 1}}, {Range{5, 0}, Range{5, 1}}}},
		{"a removal at the start", lines("x", "a"), lines("a"),
			[]editOp{{'r', 0, -1}, {'m', 1, 0}},
			[]HunkDoc{{Range{1, 1}, Range{1, 0}}}},
		// On a tie, the baseline line is removed first.
		{"a swap", lines("a", "b"), lines("b", "a"),
			[]editOp{{'r', 0, -1}, {'m', 1, 0}, {'a', -1, 1}},
			[]HunkDoc{{Range{1, 1}, Range{1, 0}}, {Range{3, 0}, Range{2, 1}}}},
		{"equal", lines("a", "b"), lines("a", "b"), []editOp{{'m', 0, 0}, {'m', 1, 1}}, nil},
		{"both empty", nil, nil, nil, nil},
		{"all new", nil, lines("a"), []editOp{{'a', -1, 0}}, []HunkDoc{{Range{1, 0}, Range{1, 1}}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ops := editScript(tc.baseline, tc.failed)
			if !reflect.DeepEqual(ops, tc.want) {
				t.Errorf("script %v; want %v", ops, tc.want)
			}
			var got []HunkDoc
			for _, h := range hunksOf(ops, len(tc.baseline), len(tc.failed)) {
				got = append(got, h.doc)
			}
			if !reflect.DeepEqual(got, tc.hunks) {
				t.Errorf("hunks %v; want %v", got, tc.hunks)
			}
		})
	}
}

const sampleWorkflow = `name: CI
on: push

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: "Install"
        run: npm ci
      # a comment
      - name: Test
        id: unit
        run: |
          npm test
          echo done
  lint:
    runs-on: ubuntu-latest
    steps:
    - run: npm run lint
`

func TestWorkflowStructure(t *testing.T) {
	s := scanWorkflow(newFileText([]byte(sampleWorkflow)).lines)
	if s.code != "recognized" {
		t.Fatalf("structure %q", s.code)
	}
	type ctx struct {
		job  string
		step int
		key  string
	}
	want := map[int]ctx{
		1: {"", 0, "name"}, 2: {"", 0, "on"}, 3: {"", 0, "on"}, 4: {"", 0, "jobs"},
		5: {"test", 0, ""}, 6: {"test", 0, "runs-on"}, 7: {"test", 0, "steps"},
		8: {"test", 1, "uses"}, 9: {"test", 2, "name"}, 10: {"test", 2, "run"}, 11: {"test", 2, "run"},
		12: {"test", 3, "name"}, 13: {"test", 3, "id"}, 14: {"test", 3, "run"}, 15: {"test", 3, "run"}, 16: {"test", 3, "run"},
		17: {"lint", 0, ""}, 18: {"lint", 0, "runs-on"}, 19: {"lint", 0, "steps"}, 20: {"lint", 1, "run"},
	}
	for n := 1; n <= 20; n++ {
		c := s.ctx[n-1]
		if got := (ctx{c.job, c.step, c.key}); got != want[n] {
			t.Errorf("line %d: context %+v; want %+v", n, got, want[n])
		}
	}
	type step struct {
		job            string
		n, start, end  int
		name, id, uses string
	}
	var steps []step
	for _, st := range s.steps {
		steps = append(steps, step{st.job, st.n, st.start, st.end, st.name, st.id, st.uses})
	}
	wantSteps := []step{
		{"test", 1, 8, 8, "", "", "actions/checkout@v4"},
		{"test", 2, 9, 10, "Install", "", ""},
		{"test", 3, 12, 16, "Test", "unit", ""},
		{"lint", 1, 20, 20, "", "", ""},
	}
	if !reflect.DeepEqual(steps, wantSteps) {
		t.Errorf("steps %+v; want %+v", steps, wantSteps)
	}
}

func TestWorkflowNotRecognized(t *testing.T) {
	for want, wf := range map[string]string{
		"tab_indent":               "jobs:\n  test:\n\truns-on: x\n",
		"steps_not_block":          "jobs:\n  test:\n    steps: [ {run: x} ]\n",
		"no_jobs":                  "on: push\n",
		"jobs_not_block":           "jobs: {test: {}}\n",
		"multiple_documents":       "a: 1\n---\nb: 2\n",
		"unrecognized_top_level":   "- item\n",
		"unrecognized_steps":       "jobs:\n  test:\n    steps:\n      - run: a\n     bad: x\n",
		"unrecognized_indentation": "jobs:\n    test:\n  bad:\n",
		"unrecognized_step":        "jobs:\n  test:\n    steps:\n      - name: x\n       run: y\n",
		"unrecognized_job":         "jobs:\n  - test\n",
		"unrecognized_job_key":     "jobs:\n  test:\n    runs-on: x\n    - y\n",
	} {
		t.Run(want, func(t *testing.T) {
			if got := scanWorkflow(newFileText([]byte(wf)).lines).code; got != want {
				t.Errorf("structure %q; want %q", got, want)
			}
		})
	}
	// A leading document marker, a deeper continuation of a step's name and
	// a step written as an alias are all read.
	for _, wf := range []string{
		"---\njobs:\n  test:\n    steps:\n      - name: x\n         y\n",
		"jobs:\n  test:\n    steps:\n      - *checkout\n",
	} {
		if got := scanWorkflow(newFileText([]byte(wf)).lines).code; got != "recognized" {
			t.Errorf("%q: structure %q", wf, got)
		}
	}
}

const wfBaseline = `jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Install
        run: npm ci
`

const wfFailed = `jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
      - name: Install
        run: npm install
`

func kp(s string) *Kept { return &Kept{Text: s} }

func shaLine(s string) string { return sha256Hex([]byte(s)) }

func TestCompareWorkflow(t *testing.T) {
	got := compareWorkflow(newFileText([]byte(wfBaseline)), newFileText([]byte(wfFailed)), "")
	want := &WorkflowDoc{
		Status:       "compared",
		SameBytes:    false,
		Structure:    Sides[string]{"recognized", "recognized"},
		ChangedLines: Sides[int]{Failed: 2, Baseline: 1},
		HunksTotal:   2,
		Hunks:        []HunkDoc{{Range{6, 0}, Range{6, 1}}, {Range{7, 1}, Range{8, 1}}},
		Lines: []LineDoc{
			{Side: "failed", Line: 6, LineSHA256: shaLine("      - uses: actions/setup-node@v4"), Text: Kept{Text: "      - uses: actions/setup-node@v4"}, Job: kp("test"), Step: 2, Key: kp("uses")},
			{Side: "baseline", Line: 7, LineSHA256: shaLine("        run: npm ci"), Text: Kept{Text: "        run: npm ci"}, Job: kp("test"), Step: 2, Key: kp("run")},
			{Side: "failed", Line: 8, LineSHA256: shaLine("        run: npm install"), Text: Kept{Text: "        run: npm install"}, Job: kp("test"), Step: 3, Key: kp("run")},
		},
		StepsTouched: 3,
		Steps: []StepDoc{
			{Side: "failed", Job: Kept{Text: "test"}, Step: 2, Start: 6, End: 6, Change: "added", Keys: []Kept{{Text: "uses"}}, Uses: kp("actions/setup-node@v4")},
			{Side: "failed", Job: Kept{Text: "test"}, Step: 3, Start: 7, End: 8, Change: "changed", Keys: []Kept{{Text: "run"}}, Name: kp("Install")},
			{Side: "baseline", Job: Kept{Text: "test"}, Step: 2, Start: 6, End: 7, Change: "changed", Keys: []Kept{{Text: "run"}}, Name: kp("Install")},
		},
	}
	if !reflect.DeepEqual(got, want) {
		g, _ := json.MarshalIndent(got, "", " ")
		t.Errorf("workflow comparison:\n%s", g)
	}
}

func TestWorkflowNotCompared(t *testing.T) {
	long := strings.Repeat("a: 1\n", maxWorkflowLines+1)
	if got := compareWorkflow(newFileText([]byte(long)), newFileText([]byte("jobs:\n")), ""); !reflect.DeepEqual(got, &NotCompared{"not_compared", "too_many_lines"}) {
		t.Errorf("%+v", got)
	}
	if got := compareWorkflow(nil, nil, "file_unavailable"); !reflect.DeepEqual(got, &NotCompared{"not_compared", "file_unavailable"}) {
		t.Errorf("%+v", got)
	}
}

const manifestBaseline = `{
  "name": "demo",
  "dependencies": {
    "left-pad": "^1.3.0",
    "lodash": "4.17.20"
  },
  "devDependencies": {
    "typescript": "^5.4.0"
  }
}
`

const manifestFailed = `{
  "name": "demo",
  "dependencies": {
    "lodash": "4.17.21",
    "zod": "^3.23.0"
  },
  "devDependencies": {
    "typescript": "^5.4.0",
    "typescript": "^5.5.0"
  },
  "peerDependencies": "react"
}
`

func dep(v string, line int, text string) *DepSide {
	return &DepSide{Value: Kept{Text: v}, Line: line, LineSHA256: shaLine(text)}
}

func TestCompareManifest(t *testing.T) {
	got := compareManifest(newFileText([]byte(manifestBaseline)), newFileText([]byte(manifestFailed)), "")
	want := &ManifestDoc{
		Status: "compared",
		Notes:  Sides[map[string]int]{Failed: map[string]int{"duplicate_key": 1, "section_not_object": 1}, Baseline: map[string]int{}},
		Totals: Totals{Added: 1, Removed: 1, Changed: 2},
		Changes: []DepChange{
			{Section: "dependencies", Name: Kept{Text: "left-pad"}, Change: "removed", Baseline: dep("^1.3.0", 4, `    "left-pad": "^1.3.0",`)},
			{Section: "dependencies", Name: Kept{Text: "lodash"}, Change: "changed", Baseline: dep("4.17.20", 5, `    "lodash": "4.17.20"`), Failed: dep("4.17.21", 4, `    "lodash": "4.17.21",`)},
			{Section: "dependencies", Name: Kept{Text: "zod"}, Change: "added", Failed: dep("^3.23.0", 5, `    "zod": "^3.23.0"`)},
			{Section: "devDependencies", Name: Kept{Text: "typescript"}, Change: "changed", Baseline: dep("^5.4.0", 8, `    "typescript": "^5.4.0"`), Failed: dep("^5.5.0", 9, `    "typescript": "^5.5.0"`)},
		},
	}
	if !reflect.DeepEqual(got, want) {
		g, _ := json.MarshalIndent(got, "", " ")
		t.Errorf("manifest comparison:\n%s", g)
	}
}

const lockBaseline = `{
  "name": "demo",
  "lockfileVersion": 3,
  "packages": {
    "": {
      "name": "demo"
    },
    "node_modules/lodash": {
      "version": "4.17.20",
      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz",
      "integrity": "sha512-AAA"
    },
    "node_modules/left-pad": {
      "version": "1.3.0"
    }
  }
}
`

const lockFailed = `{
  "name": "demo",
  "lockfileVersion": 3,
  "packages": {
    "": {
      "name": "demo"
    },
    "node_modules/lodash": {
      "version": "4.17.21",
      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",
      "integrity": "sha512-BBB"
    },
    "node_modules/zod": {
      "version": "3.23.8",
      "link": true
    }
  }
}
`

func TestCompareLockfile(t *testing.T) {
	yes := true
	got := compareLockfile(newFileText([]byte(lockBaseline)), newFileText([]byte(lockFailed)), "")
	want := &LockfileDoc{
		Status:          "compared",
		LockfileVersion: Sides[int]{3, 3},
		Notes:           Sides[map[string]int]{Failed: map[string]int{}, Baseline: map[string]int{}},
		Totals:          Totals{Added: 1, Removed: 1, Changed: 1},
		Changes: []PkgChange{
			{Path: Kept{Text: "node_modules/left-pad"}, Change: "removed", Fields: []string{"version"},
				Baseline: &PkgSide{Version: kp("1.3.0"), Line: 13, LineSHA256: shaLine(`    "node_modules/left-pad": {`)}},
			{Path: Kept{Text: "node_modules/lodash"}, Change: "changed", Fields: []string{"version", "resolved", "integrity"},
				Baseline: &PkgSide{Version: kp("4.17.20"), Resolved: kp("https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz"), Integrity: kp("sha512-AAA"), Line: 8, LineSHA256: shaLine(`    "node_modules/lodash": {`)},
				Failed:   &PkgSide{Version: kp("4.17.21"), Resolved: kp("https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz"), Integrity: kp("sha512-BBB"), Line: 8, LineSHA256: shaLine(`    "node_modules/lodash": {`)}},
			{Path: Kept{Text: "node_modules/zod"}, Change: "added", Fields: []string{"version", "link"},
				Failed: &PkgSide{Version: kp("3.23.8"), Link: &yes, Line: 13, LineSHA256: shaLine(`    "node_modules/zod": {`)}},
		},
	}
	if !reflect.DeepEqual(got, want) {
		g, _ := json.MarshalIndent(got, "", " ")
		t.Errorf("lockfile comparison:\n%s", g)
	}
}

func TestJSONNotCompared(t *testing.T) {
	ok := newFileText([]byte(manifestBaseline))
	for _, tc := range []struct {
		name, doc, reason string
		lock              bool
	}{
		{"invalid JSON", "{", "invalid_json", false},
		{"trailing bytes", "{} x", "invalid_json", false},
		{"an array", "[]", "not_an_object", false},
		{"lockfile version 1", `{"lockfileVersion": 1, "packages": {}}`, "unsupported_lockfile_version", true},
		{"no packages", `{"lockfileVersion": 3}`, "unsupported_lockfile_version", true},
		{"a string version", `{"lockfileVersion": "3", "packages": {}}`, "unsupported_lockfile_version", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got any
			if tc.lock {
				got = compareLockfile(newFileText([]byte(lockBaseline)), newFileText([]byte(tc.doc)), "")
			} else {
				got = compareManifest(ok, newFileText([]byte(tc.doc)), "")
			}
			if !reflect.DeepEqual(got, &NotCompared{"not_compared", tc.reason}) {
				t.Errorf("%+v; want %s", got, tc.reason)
			}
		})
	}
}

// Lines are numbered after a byte-order mark is dropped, and a CR before an
// LF is not part of a line, so citations name original line numbers.
func TestFileText(t *testing.T) {
	ft := newFileText([]byte("\xEF\xBB\xBFa\r\nb\nc"))
	if !ft.bom || !ft.utf8 || len(ft.lines) != 3 || string(ft.lines[0]) != "a" || ft.lineSHA(3) != shaLine("c") {
		t.Errorf("bom %v, utf8 %v, lines %q", ft.bom, ft.utf8, ft.lines)
	}
	if newFileText([]byte("caf\xe9\n")).utf8 {
		t.Error("Latin-1 bytes read as UTF-8")
	}
}

// tokenText is shaped like a GitHub token and built at run time.
var tokenText = "ghp_" + strings.Repeat("Q7x9", 9)

func TestKeptTextIsRedacted(t *testing.T) {
	b := newFileText([]byte(wfBaseline))
	f := newFileText([]byte(strings.Replace(wfFailed, "npm install", "npm install --token "+tokenText, 1)))
	doc := compareWorkflow(b, f, "").(*WorkflowDoc)
	raw, _ := json.Marshal(doc)
	if bytes.Contains(raw, []byte(tokenText)) || bytes.Contains(raw, []byte(tokenText[4:20])) {
		t.Fatal("the token reached the comparison")
	}
	if !bytes.Contains(raw, []byte("[REDACTED:github-token]")) {
		t.Errorf("no redaction marker: %s", raw)
	}
	// A private-key block across lines is withheld whole.
	key := "      - run: |\n          -----BEGIN RSA PRIVATE KEY-----\n          MIIEowIBAAKCAQEA" + strings.Repeat("x", 40) + "\n          -----END RSA PRIVATE KEY-----\n"
	f = newFileText([]byte(wfBaseline + key))
	doc = compareWorkflow(b, f, "").(*WorkflowDoc)
	withheld := 0
	for _, l := range doc.Lines {
		if l.Text.Withheld == "redacted" {
			withheld++
		}
	}
	if withheld != 3 {
		t.Errorf("%d lines withheld; want the 3 key-block lines", withheld)
	}
	// A dependency's URL keeps no credential.
	m := newFileText([]byte(`{"dependencies": {"a": "git+https://user:` + tokenText + `@example.com/a.git"}}`))
	md := compareManifest(newFileText([]byte(`{}`)), m, "").(*ManifestDoc)
	raw, _ = json.Marshal(md)
	if bytes.Contains(raw, []byte(tokenText[4:20])) {
		t.Errorf("a credential in a dependency URL was kept: %s", raw)
	}
}

// The listing limits keep totals exact.
func TestListingLimits(t *testing.T) {
	var b, f strings.Builder
	b.WriteString("jobs:\n  test:\n    steps:\n")
	f.WriteString("jobs:\n  test:\n    steps:\n")
	for i := 0; i < 450; i++ {
		fmt.Fprintf(&b, "      - run: old %d\n      - run: same %d\n", i, i)
		fmt.Fprintf(&f, "      - run: new %d\n      - run: same %d\n", i, i)
	}
	doc := compareWorkflow(newFileText([]byte(b.String())), newFileText([]byte(f.String())), "").(*WorkflowDoc)
	if doc.HunksTotal != 450 || len(doc.Hunks) != maxHunks || doc.ChangedLines != (Sides[int]{450, 450}) || len(doc.Lines) != maxLines ||
		doc.StepsTouched != 900 || len(doc.Steps) != maxSteps {
		t.Errorf("hunks %d/%d, lines %+v/%d, steps %d/%d", len(doc.Hunks), doc.HunksTotal, doc.ChangedLines, len(doc.Lines), len(doc.Steps), doc.StepsTouched)
	}
}

// The synthetic pair inputs of the pair comparison cases.
const pairCases = "../../contracts/cases-pair-comparison-v0/inputs"

func readInput(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(pairCases, name))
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

func fetched(role, path string, data []byte) github.SourceFile {
	return github.SourceFile{Role: role, Path: path, Status: "fetched", Mode: "100644", BlobSHA: gitBlobID(data), Size: int64(len(data)), Bytes: data}
}

const (
	treeFailed   = "1111111111111111111111111111111111111111"
	treeBaseline = "2222222222222222222222222222222222222222"
)

// fakeFetch is what the requests could have established for the bound
// inputs: the workflows and manifests given, and no lockfile.
func fakeFetch(in *Inputs, wfB, wfF, mB, mF string) *github.SourceFetch {
	return &github.SourceFetch{RepositoryChecked: true, Requests: []*github.Request{{N: 1, Stage: "allowance", Route: "GET /rate_limit", Status: 200}},
		Sides: []github.SourceSideResult{
			{Name: "failed", Commit: in.Failed.HeadSHA, Tree: treeFailed, Revision: "resolved", Files: []github.SourceFile{
				fetched("workflow", in.FailedWorkflow, []byte(wfF)), fetched("manifest", "package.json", []byte(mF)),
				{Role: "lockfile", Path: "package-lock.json", Status: "missing", At: 1}}},
			{Name: "baseline", Commit: in.Baseline.HeadSHA, Tree: treeBaseline, Revision: "resolved", Files: []github.SourceFile{
				fetched("workflow", in.BaselineWorkflow, []byte(wfB)), fetched("manifest", "package.json", []byte(mB)),
				{Role: "lockfile", Path: "package-lock.json", Status: "missing", At: 1}}},
		}}
}

var fixedTime = time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC)

func built(t *testing.T) (*Inputs, *github.SourceFetch, *Artifact, []byte) {
	t.Helper()
	in, err := Bind(readInput(t, "npm-failure-failed.json"), readInput(t, "npm-failure-baseline.json"))
	if err != nil {
		t.Fatal(err)
	}
	f := fakeFetch(in, wfBaseline, wfFailed, manifestBaseline, manifestFailed)
	a, raw, err := Build(in, "package.json", "package-lock.json", f, fixedTime)
	if err != nil {
		t.Fatal(err)
	}
	return in, f, a, raw
}

func TestBuildBindsInputsAndRevisions(t *testing.T) {
	in, f, a, raw := built(t)
	if a.Schema != Schema || a.Basis != "run_head_sha" || !reflect.DeepEqual(a.Statements, Statements) || a.Outcome != "complete" || a.FetchedAt != "2026-11-27T12:00:00Z" {
		t.Errorf("header %+v", a)
	}
	if a.Failed.EvidenceSHA256 == "" || a.Failed.EvidenceSHA256 == a.Baseline.EvidenceSHA256 ||
		a.Failed.HeadSHA != in.Failed.HeadSHA || a.Baseline.HeadSHA != in.Baseline.HeadSHA ||
		a.Failed.TreeSHA != treeFailed || a.Baseline.TreeSHA != treeBaseline || a.Failed.Schema != "aftergreen.bundle.v1" || a.Baseline.Schema != "aftergreen.success.v0" {
		t.Errorf("binding %+v %+v", a.Failed, a.Baseline)
	}
	if a.Repository != (RepoDoc{ID: 4242, FullName: "example-org/example-repo"}) {
		t.Errorf("repository %+v", a.Repository)
	}
	var order []string
	for _, d := range a.Files {
		order = append(order, d.Role+"/"+d.Side+"/"+d.Status)
	}
	if want := []string{"workflow/failed/fetched", "workflow/baseline/fetched", "manifest/failed/fetched", "manifest/baseline/fetched", "lockfile/failed/missing", "lockfile/baseline/missing"}; !reflect.DeepEqual(order, want) {
		t.Errorf("files %v", order)
	}
	wf := a.Files[0]
	if wf.BlobSHA != gitBlobID([]byte(wfFailed)) || *wf.Bytes != int64(len(wfFailed)) || wf.SHA256 != sha256Hex([]byte(wfFailed)) || *wf.LineCount != 8 || wf.Text != "utf8" {
		t.Errorf("workflow file %+v", wf)
	}
	if !reflect.DeepEqual(a.Lockfile, &NotCompared{"not_compared", "file_unavailable"}) {
		t.Errorf("lockfile %+v", a.Lockfile)
	}
	// Deterministic: the same inputs and bytes give the same supplement.
	if _, raw2, _ := Build(in, "package.json", "package-lock.json", f, fixedTime); !bytes.Equal(raw, raw2) {
		t.Error("two builds differ")
	}
	if !bytes.HasSuffix(raw, []byte("}\n")) || !bytes.Contains(raw, []byte(Statements[0])) {
		t.Error("the encoding or the statements are missing")
	}
}

func TestBuildRefusesWhatMustNotBeWritten(t *testing.T) {
	in, f, _, _ := built(t)
	for name, mod := range map[string]func(*github.SourceFetch){
		"fatal":                func(f *github.SourceFetch) { f.Fatal = true },
		"repository unchecked": func(f *github.SourceFetch) { f.RepositoryChecked = false },
	} {
		g := *f
		mod(&g)
		if _, _, err := Build(in, "package.json", "package-lock.json", &g, fixedTime); err == nil {
			t.Errorf("%s: built", name)
		}
	}
	g := *f
	g.Stop = &github.Stop{Stage: "blob", Code: "rate_limited", HTTPStatus: 403}
	a, _, err := Build(in, "package.json", "package-lock.json", &g, fixedTime)
	if err != nil || a.Outcome != "incomplete" || *a.Stop != (StopDoc{"blob", "rate_limited", 403}) {
		t.Errorf("incomplete: %v %+v", err, a)
	}
}

func TestBind(t *testing.T) {
	_, err := Bind(readInput(t, "npm-failure-baseline.json"), readInput(t, "npm-failure-failed.json"))
	if r, ok := err.(*pair.Refusal); !ok || r.Code != "inputs_swapped" {
		t.Errorf("swapped: %v", err)
	}
	_, err = Bind(readInput(t, "npm-failure-failed.json"), readInput(t, "reference-run-mismatch-baseline.json"))
	if r, ok := err.(*pair.Refusal); !ok || r.Code != "reference_mismatch" {
		t.Errorf("mismatch: %v", err)
	}
}

func TestValidPath(t *testing.T) {
	for p, ok := range map[string]bool{
		"package.json": true, "packages/web/package.json": true, "a/b/c/d/e/f/g/package.json": true,
		"a/b/c/d/e/f/g/h/package.json": false, "/package.json": false, "../package.json": false, "./package.json": false,
		".git/package.json": false, "package.json.bak": false, "pkg/package-lock.json": false, "a//package.json": false,
		"a b/package.json": false, "a\\b/package.json": false, "": false,
	} {
		if ValidPath("manifest", p) != ok {
			t.Errorf("manifest %q: %v", p, !ok)
		}
	}
	if !ValidPath("lockfile", "package-lock.json") || ValidPath("lockfile", "package.json") || ValidPath("workflow", "package.json") {
		t.Error("lockfile or role rules")
	}
}

func TestCheck(t *testing.T) {
	_, _, _, raw := built(t)
	failed, baseline := readInput(t, "npm-failure-failed.json"), readInput(t, "npm-failure-baseline.json")
	if p := Check(raw, failed, baseline); p != nil {
		t.Fatalf("the supplement does not check: %+v", p)
	}
	tamper := func(old, new string) []byte {
		t.Helper()
		b := bytes.Replace(raw, []byte(old), []byte(new), 1)
		if bytes.Equal(b, raw) {
			t.Fatalf("%q not found", old)
		}
		return b
	}
	var a Artifact
	json.Unmarshal(raw, &a)
	for _, tc := range []struct {
		name           string
		artifact, f, b []byte
		code           string
	}{
		{"another baseline", raw, failed, readInput(t, "same-commit-baseline.json"), "input_mismatch"},
		{"swapped inputs", raw, baseline, failed, "inputs_swapped"},
		{"another head commit", tamper(`"head_sha": "`+a.Baseline.HeadSHA, `"head_sha": "`+strings.Repeat("e", 40)), failed, baseline, "revision_mismatch"},
		{"a cited line past the end", tamper(`"line": 8,`, `"line": 9,`), failed, baseline, "citation_out_of_range"},
		{"a statement changed", tamper("job-checkout evidence", "checkout evidence"), failed, baseline, "artifact_invalid"},
		{"compact", compactJSON(t, raw), failed, baseline, "not_canonical"},
		{"not JSON", []byte("{"), failed, baseline, "artifact_invalid"},
		{"too large", bytes.Repeat([]byte(" "), MaxArtifactBytes+1), failed, baseline, "artifact_too_large"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := Check(tc.artifact, tc.f, tc.b)
			if len(p) != 1 || p[0].Code != tc.code {
				t.Errorf("problems %+v; want %s", p, tc.code)
			}
		})
	}
}

func compactJSON(t *testing.T, raw []byte) []byte {
	var b bytes.Buffer
	if err := json.Compact(&b, raw); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// Every listed citation names the bytes of its line, so a citation moved to
// another line no longer matches the sources: VerifySources rebuilds the
// supplement from the same bytes and finds the change.
func TestCitationsNameTheirLines(t *testing.T) {
	in, f, a, raw := built(t)
	srcs := map[string][]byte{"failed": []byte(wfFailed), "baseline": []byte(wfBaseline)}
	for _, l := range a.Workflow.(*WorkflowDoc).Lines {
		ls := newFileText(srcs[l.Side]).lines
		if l.LineSHA256 != sha256Hex(ls[l.Line-1]) {
			t.Errorf("%s line %d: the digest is not its line's", l.Side, l.Line)
		}
	}
	if p := VerifySources(raw, in, "package.json", "package-lock.json", f); p != nil {
		t.Fatalf("the supplement does not verify against its sources: %+v", p)
	}
	moved := bytes.Replace(raw, []byte(`"line": 7,`), []byte(`"line": 6,`), 1)
	if p := VerifySources(moved, in, "package.json", "package-lock.json", f); len(p) != 1 || p[0].Code != "sources_mismatch" {
		t.Errorf("a moved citation: %+v", p)
	}
	// The sources of another revision do not verify either.
	other := fakeFetch(in, wfBaseline, wfBaseline, manifestBaseline, manifestFailed)
	if p := VerifySources(raw, in, "package.json", "package-lock.json", other); len(p) != 1 || p[0].Code != "sources_mismatch" {
		t.Errorf("another revision's sources: %+v", p)
	}
}

func TestSummaryKeepsNoSourceText(t *testing.T) {
	_, f, a, raw := built(t)
	s := Summarize(a, raw, f)
	out, _ := json.Marshal(s)
	for _, text := range []string{"npm install", "setup-node", "lodash", "typescript", "Install", "test", "package.json", ".github", "example-org"} {
		if bytes.Contains(out, []byte(text)) {
			t.Errorf("the summary holds source text %q", text)
		}
	}
	if s.Schema != SummarySchema || s.Outcome != "complete" || s.Artifact.SHA256 != sha256Hex(raw) || s.Artifact.Bytes != int64(len(raw)) || !reflect.DeepEqual(s.Statements, Statements) {
		t.Errorf("summary %+v", s)
	}
}

// A string on a line that redaction changed is withheld, because a rule can
// match a secret by the name it is assigned to, which a value alone does not
// show. Its line's digest is not given either: it would let a guessed secret
// be confirmed.
func TestKeptValuesFollowTheirLines(t *testing.T) {
	m := compareManifest(newFileText([]byte(`{}`)), newFileText([]byte(`{"dependencies": {"api_token": "abc123", "ok": "1.0.0"}}`)), "").(*ManifestDoc)
	raw, _ := json.Marshal(m)
	if bytes.Contains(raw, []byte("abc123")) || len(m.Changes) != 2 {
		t.Fatalf("the value assigned to api_token was kept: %s", raw)
	}
	for _, c := range m.Changes {
		if c.Name.Withheld != "redacted" || c.Failed.Value.Withheld != "redacted" || c.Failed.LineSHA256 != "" {
			t.Errorf("%+v: a string or digest of a redacted line was kept", c)
		}
	}
	// A value on a later line than its name is judged by its own line too.
	m = compareManifest(newFileText([]byte(`{}`)), newFileText([]byte("{\"dependencies\": {\"a\":\n\"1.0.0\", \"token\": \"x\"}}")), "").(*ManifestDoc)
	if len(m.Changes) != 2 || m.Changes[0].Name.Text != "a" || m.Changes[0].Failed.Value.Withheld != "redacted" || m.Changes[0].Failed.LineSHA256 == "" {
		t.Errorf("a value on a redacted line: %+v", m.Changes[0])
	}
	// A value on a line too long to be scanned is withheld as too_long.
	long := `{"dependencies": {"a": "1.0.0", "pad": "` + strings.Repeat("x", 2100) + `"}}`
	m = compareManifest(newFileText([]byte(`{}`)), newFileText([]byte(long)), "").(*ManifestDoc)
	if len(m.Changes) != 2 || m.Changes[0].Failed.Value.Withheld != "too_long" || m.Changes[0].Failed.LineSHA256 != "" {
		t.Errorf("a value on a long line: %+v", m.Changes[0])
	}
	// The workflow keeps a redacted line's text, with no digest, and key
	// names, which the grammar restricts, are not withheld with the value.
	b := newFileText([]byte(wfBaseline))
	f := newFileText([]byte(wfBaseline + "      - name: Deploy\n        run: deploy --password=hunter2-sentinel\n"))
	w := compareWorkflow(b, f, "").(*WorkflowDoc)
	for _, l := range w.Lines {
		switch l.Line {
		case 9:
			if !strings.Contains(l.Text.Text, "[REDACTED:") || l.LineSHA256 != "" || l.Key == nil || l.Key.Text != "run" {
				t.Errorf("the redacted line: %+v", l)
			}
		case 8:
			if l.LineSHA256 != shaLine("      - name: Deploy") {
				t.Errorf("a clean line lost its digest: %+v", l)
			}
		}
	}
	if len(w.Steps) != 1 || w.Steps[0].Name == nil || w.Steps[0].Name.Text != "Deploy" {
		t.Errorf("steps %+v", w.Steps)
	}
}

func TestWorkflowLayoutRules(t *testing.T) {
	for wf, want := range map[string]string{
		"  name: x\njobs:\n  a:\n": "unrecognized_top_level", // the first line must be at indentation 0
		"jobs:\n  a:\n    steps:\n      -   \n        name: x\n        run: y\n": "recognized",
		"jobs:\n  a:\n    steps:\n  b:\n    runs-on: x\n":                        "recognized", // an empty steps block, then a job
		"jobs:\n  a:\n    steps:\n    runs-on: x\n":                              "unrecognized_steps",
	} {
		if got := scanWorkflow(newFileText([]byte(wf)).lines).code; got != want {
			t.Errorf("%q: %q; want %q", wf, got, want)
		}
	}
	// A bare item's keys start on its next line.
	s := scanWorkflow(newFileText([]byte("jobs:\n  a:\n    steps:\n      -   \n        name: x\n        run: y\n")).lines)
	if len(s.steps) != 1 || s.steps[0].name != "x" || s.ctx[5].key != "run" {
		t.Errorf("steps %+v, line 6 %+v", s.steps, s.ctx[5])
	}
}

// A key named twice in one step is kept from its earliest line, so two
// builds always agree.
func TestStepKeysAreDeterministic(t *testing.T) {
	b := newFileText([]byte("jobs:\n  a:\n    steps:\n      - run: x\n"))
	var first []byte
	for i := 0; i < 30; i++ {
		// The second run line is withheld: a key marker with no END after it.
		f := newFileText([]byte("jobs:\n  a:\n    steps:\n      - run: echo one\n        run: echo \"-----BEGIN RSA PRIVATE KEY-----\"\n"))
		raw, _ := json.Marshal(compareWorkflow(b, f, ""))
		if first == nil {
			first = raw
		} else if !bytes.Equal(first, raw) {
			t.Fatalf("build %d differs", i)
		}
	}
	var doc WorkflowDoc
	if err := json.Unmarshal(first, &doc); err != nil || len(doc.Steps) != 2 || doc.Steps[0].Side != "failed" ||
		len(doc.Steps[0].Keys) != 1 || doc.Steps[0].Keys[0] != (Kept{Text: "run"}) {
		t.Errorf("the failed step's keys, kept from the earliest line: %s", first)
	}
}

// same_bytes tells whether the files differ where no line does.
func TestSameBytes(t *testing.T) {
	crlf := strings.ReplaceAll(wfBaseline, "\n", "\r\n")
	w := compareWorkflow(newFileText([]byte(wfBaseline)), newFileText([]byte(crlf)), "").(*WorkflowDoc)
	if w.SameBytes || w.HunksTotal != 0 {
		t.Errorf("line endings only: same %v, %d hunks", w.SameBytes, w.HunksTotal)
	}
	w = compareWorkflow(newFileText([]byte(wfBaseline)), newFileText([]byte(wfBaseline)), "").(*WorkflowDoc)
	m := compareManifest(newFileText([]byte(`{"engines": {"node": "20"}}`)), newFileText([]byte(`{"engines": {"node": "22"}}`)), "").(*ManifestDoc)
	if !w.SameBytes || m.SameBytes || m.Totals != (Totals{}) {
		t.Errorf("same %v; manifest same %v, totals %+v", w.SameBytes, m.SameBytes, m.Totals)
	}
}

func TestBuildRefusesAFetchForOtherInputs(t *testing.T) {
	in, f, _, _ := built(t)
	for name, mod := range map[string]func(*github.SourceFetch){
		"another commit": func(g *github.SourceFetch) { g.Sides[1].Commit = strings.Repeat("e", 40) },
		"sides swapped":  func(g *github.SourceFetch) { g.Sides[0], g.Sides[1] = g.Sides[1], g.Sides[0] },
		"another path":   func(g *github.SourceFetch) { g.Sides[0].Files[1].Path = "web/package.json" },
	} {
		g := *f
		g.Sides = append([]github.SourceSideResult(nil), f.Sides...)
		for i := range g.Sides {
			g.Sides[i].Files = append([]github.SourceFile(nil), f.Sides[i].Files...)
		}
		mod(&g)
		if _, _, err := Build(in, "package.json", "package-lock.json", &g, fixedTime); err == nil {
			t.Errorf("%s: built", name)
		}
	}
}

func TestCheckRejectsInconsistentSupplements(t *testing.T) {
	_, _, _, raw := built(t)
	failed, baseline := readInput(t, "npm-failure-failed.json"), readInput(t, "npm-failure-baseline.json")
	// Each edit is made to the decoded supplement, which is then encoded
	// canonically, so only the edit can make the check fail.
	decoded := func() *Artifact {
		var r artifactRead
		if err := strictDecode(raw, &r); err != nil {
			t.Fatal(err)
		}
		w, _, _ := decodeComparison[WorkflowDoc](r.Workflow)
		m, _, _ := decodeComparison[ManifestDoc](r.Manifest)
		l, _, _ := decodeComparison[LockfileDoc](r.Lockfile)
		return &Artifact{Schema: r.Schema, Basis: r.Basis, Statements: r.Statements, Outcome: r.Outcome, Stop: r.Stop, FetchedAt: r.FetchedAt,
			Failed: r.Failed, Baseline: r.Baseline, Repository: r.Repository, Files: r.Files, Workflow: w, Manifest: m, Lockfile: l, Requests: r.Requests}
	}
	for _, tc := range []struct {
		name string
		edit func(a *Artifact)
		code string
	}{
		{"nothing edited", func(a *Artifact) {}, ""},
		{"a compared workflow with a missing file", func(a *Artifact) {
			a.Files[0] = FileDoc{Role: "workflow", Side: "failed", Path: a.Files[0].Path, Status: "missing", At: 1}
		}, "artifact_invalid"},
		{"a fetched file without its digest", func(a *Artifact) { a.Files[0].SHA256 = "" }, "artifact_invalid"},
		{"a file-level reason where none applies", func(a *Artifact) { a.Workflow = &NotCompared{"not_compared", "file_unavailable"} }, "artifact_invalid"},
		{"a list that is null", func(a *Artifact) { a.Workflow.(*WorkflowDoc).Hunks = nil }, "artifact_invalid"},
		{"a note of 0", func(a *Artifact) { a.Manifest.(*ManifestDoc).Notes.Baseline = map[string]int{"duplicate_key": 0} }, "artifact_invalid"},
		{"an outcome without its stop", func(a *Artifact) { a.Outcome = "incomplete" }, "artifact_invalid"},
		{"another repository name", func(a *Artifact) { a.Repository.FullName = "example-org/other" }, "input_mismatch"},
		{"another workflow path", func(a *Artifact) { a.Files[1].Path = ".github/workflows/other.yml" }, "input_mismatch"},
		{"a hunk past the end", func(a *Artifact) { a.Workflow.(*WorkflowDoc).Hunks[0].Failed.Start = 99 }, "citation_out_of_range"},
		{"a step past the end", func(a *Artifact) { a.Workflow.(*WorkflowDoc).Steps[0].End = 99 }, "citation_out_of_range"},
		{"a manifest line past the end", func(a *Artifact) { a.Manifest.(*ManifestDoc).Changes[0].Baseline.Line = 99 }, "citation_out_of_range"},
		{"more lines listed than changed", func(a *Artifact) { a.Workflow.(*WorkflowDoc).ChangedLines.Failed = 0 }, "citation_out_of_range"},
		{"same_bytes against the digests", func(a *Artifact) { a.Workflow.(*WorkflowDoc).SameBytes = true }, "artifact_invalid"},
		{"not_fetched in a complete supplement", func(a *Artifact) {
			a.Files[4] = FileDoc{Role: "lockfile", Side: "failed", Path: a.Files[4].Path, Status: "not_fetched"}
		}, "artifact_invalid"},
		{"revision_unavailable beside a tree", func(a *Artifact) {
			a.Files[4] = FileDoc{Role: "lockfile", Side: "failed", Path: a.Files[4].Path, Status: "revision_unavailable"}
		}, "artifact_invalid"},
		{"a tree that is not a SHA", func(a *Artifact) { a.Failed.TreeSHA = "tree" }, "artifact_invalid"},
		{"a workflow not requested", func(a *Artifact) {
			a.Files[0] = FileDoc{Role: "workflow", Side: "failed", Path: a.Files[0].Path, Status: "not_requested"}
			a.Workflow = &NotCompared{"not_compared", "not_requested"}
		}, "artifact_invalid"},
		{"a walked file on a side without its tree", func(a *Artifact) { a.Baseline.TreeSHA = "" }, "artifact_invalid"},
		{"revision_unavailable on only some of a side's files", func(a *Artifact) {
			a.Outcome, a.Stop = "incomplete", &StopDoc{Stage: "blob", Code: "rate_limited"}
			a.Failed.TreeSHA = ""
			a.Files[0] = FileDoc{Role: "workflow", Side: "failed", Path: a.Files[0].Path, Status: "revision_unavailable"}
			a.Files[2] = FileDoc{Role: "manifest", Side: "failed", Path: a.Files[2].Path, Status: "not_fetched"}
			a.Files[4] = FileDoc{Role: "lockfile", Side: "failed", Path: a.Files[4].Path, Status: "not_fetched"}
			a.Workflow = &NotCompared{"not_compared", "file_unavailable"}
			a.Manifest = &NotCompared{"not_compared", "file_unavailable"}
		}, "artifact_invalid"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := decoded()
			tc.edit(a)
			b, err := Encode(a)
			if err != nil {
				t.Fatal(err)
			}
			p := Check(b, failed, baseline)
			if tc.code == "" && (p != nil || !bytes.Equal(b, raw)) {
				t.Fatalf("the unedited re-encoding: %+v", p)
			}
			if tc.code != "" && (len(p) != 1 || p[0].Code != tc.code) {
				t.Errorf("problems %+v; want %s", p, tc.code)
			}
		})
	}
}

// A bundle the input contract accepts, whose repository is named "..": it is
// refused before anything is requested, and -check gives the same code.
func dottedBundle(t *testing.T) []byte {
	t.Helper()
	f := readInput(t, "npm-failure-failed.json")
	d := bytes.Replace(f, []byte(`"full_name":"example-org/example-repo"`), []byte(`"full_name":"example-org/.."`), 1)
	var doc struct {
		EvidenceSHA256 string `json:"evidence_sha256"`
	}
	if bytes.Equal(d, f) || json.Unmarshal(f, &doc) != nil {
		t.Fatal("the repository name was not found")
	}
	digest, _ := bundle.DigestV1(d)
	d = bytes.Replace(d, []byte(doc.EvidenceSHA256), []byte(digest), 1)
	if !bundle.ValidateV1(d).Accepted() {
		t.Fatal("the edited bundle is not valid")
	}
	return d
}

func TestDotRepositoryIsRefused(t *testing.T) {
	baseline := readInput(t, "npm-failure-baseline.json")
	_, err := Bind(dottedBundle(t), baseline)
	if r, ok := err.(*pair.Refusal); !ok || r.Code != "repository_name_unusable" {
		t.Errorf("Bind: %v", err)
	}
	_, _, _, raw := built(t)
	if p := Check(raw, dottedBundle(t), baseline); len(p) != 1 || p[0].Code != "repository_name_unusable" {
		t.Errorf("Check: %+v", p)
	}
}

func TestSplitFullName(t *testing.T) {
	for full, ok := range map[string]bool{
		"example-org/example-repo": true, "a/b.c": true, "a/.github": true,
		"a/.": false, "a/..": false, "a": false, "a/b/c": false, "-a/b": false, "": false,
	} {
		if _, _, got := splitFullName(full); got != ok {
			t.Errorf("%q: %v", full, got)
		}
	}
	if o, r, _ := splitFullName("example-org/example-repo"); o != "example-org" || r != "example-repo" {
		t.Errorf("%q %q", o, r)
	}
}

// Every plan Spec makes for a bound pair passes the fetch package's own plan
// check, with no npm paths, with root paths and with nested ones, so that
// FetchSources never refuses a plan the command built.
func TestSpecsPassThePlanCheck(t *testing.T) {
	names, _ := filepath.Glob(filepath.Join(pairCases, "*-failed.json"))
	bound := 0
	for _, f := range names {
		fb, err1 := os.ReadFile(f)
		bb, err2 := os.ReadFile(strings.TrimSuffix(f, "-failed.json") + "-baseline.json")
		if err1 != nil || err2 != nil {
			continue // not a stored pair
		}
		in, err := Bind(fb, bb)
		if err != nil {
			continue // a refused pair gets no plan
		}
		bound++
		for _, p := range [][2]string{{"", ""}, {"package.json", "package-lock.json"}, {"web/app/package.json", "web/app/package-lock.json"}} {
			if !ValidPath("manifest", p[0]) && p[0] != "" {
				t.Fatalf("%s is not a valid path", p[0])
			}
			if !github.ValidSourceSpec(Spec(in, p[0], p[1])) {
				t.Errorf("%s with %q and %q: the plan is refused", filepath.Base(f), p[0], p[1])
			}
		}
	}
	if bound < 5 {
		t.Errorf("only %d pairs bound", bound)
	}
}
