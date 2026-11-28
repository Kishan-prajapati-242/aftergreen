package main

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"aftergreen/collector/github"
	"aftergreen/collector/source"
	"aftergreen/contracts/bundle"
)

// The command reads the synthetic pair inputs of
// contracts/cases-pair-comparison-v0, and the fetch is replaced by invented
// sources: no test makes a request.

const pairInputs = "../../../contracts/cases-pair-comparison-v0/inputs"

func in(name string) string { return filepath.Join(pairInputs, name) }

// sentinel marks the invented source text that must never reach stdout or
// stderr.
const sentinel = "SOURCE-TEXT-SENTINEL"

func blobID(b []byte) string {
	h := sha1.New()
	fmt.Fprintf(h, "blob %d\x00", len(b))
	h.Write(b)
	return hex.EncodeToString(h.Sum(nil))
}

func file(role, path, text string) github.SourceFile {
	b := []byte(text)
	return github.SourceFile{Role: role, Path: path, Status: "fetched", Mode: "100644", BlobSHA: blobID(b), Size: int64(len(b)), Bytes: b}
}

var calls int

// fake replaces the fetch with invented sources for the requested spec.
func fake(t *testing.T, mod func(*github.SourceFetch)) {
	t.Helper()
	calls = 0
	old := fetchSources
	fetchSources = func(ctx context.Context, spec github.SourceSpec, lim github.Limits) *github.SourceFetch {
		calls++
		f := &github.SourceFetch{RepositoryChecked: true, Requests: []*github.Request{{N: 1, Stage: "allowance", Route: "GET /rate_limit", Status: 200}}}
		for i, s := range spec.Sides {
			side := github.SourceSideResult{Name: s.Name, Commit: s.Commit, Tree: strings.Repeat(fmt.Sprint(i+1), 40), Revision: "resolved"}
			for _, fs := range s.Files {
				switch {
				case fs.Path == "":
					side.Files = append(side.Files, github.SourceFile{Role: fs.Role, Status: "not_requested"})
				case fs.Role == "workflow":
					side.Files = append(side.Files, file(fs.Role, fs.Path, fmt.Sprintf("jobs:\n  test:\n    steps:\n      - run: echo %s-%s\n", sentinel, s.Name)))
				default:
					side.Files = append(side.Files, file(fs.Role, fs.Path, fmt.Sprintf(`{"dependencies": {"%s": "%s"}}`+"\n", sentinel, s.Name)))
				}
			}
			f.Sides = append(f.Sides, side)
		}
		if mod != nil {
			mod(f)
		}
		return f
	}
	oldNow := now
	now = func() time.Time { return time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC) }
	t.Cleanup(func() { fetchSources, now = old, oldNow })
}

func runCmd(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func importsDir(t *testing.T) string {
	d := filepath.Join(t.TempDir(), "imports", "source")
	if err := os.MkdirAll(d, 0o700); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestUsage(t *testing.T) {
	fake(t, nil)
	out := filepath.Join(importsDir(t), "s.json")
	ok := []string{in("npm-failure-failed.json"), in("npm-failure-baseline.json")}
	for name, args := range map[string][]string{
		"no arguments":             {},
		"no -out":                  ok,
		"empty -out":               append([]string{"-out", ""}, ok...),
		"one input":                {"-out", out, ok[0]},
		"an absolute manifest":     append([]string{"-out", out, "-manifest", "/package.json"}, ok...),
		"a manifest outside":       append([]string{"-out", out, "-manifest", "../package.json"}, ok...),
		"another file":             append([]string{"-out", out, "-manifest", ".env"}, ok...),
		"a lockfile as manifest":   append([]string{"-out", out, "-manifest", "package-lock.json"}, ok...),
		"an empty lockfile":        append([]string{"-out", out, "-lockfile="}, ok...),
		"-check with -out":         append([]string{"-check", out, "-out", out}, ok...),
		"unknown flag " + sentinel: append([]string{"-" + sentinel}, ok...),
	} {
		t.Run(name, func(t *testing.T) {
			code, stdout, stderr := runCmd(args...)
			if code != 2 || stdout != "" || stderr != usageLine+"\n" || calls != 0 {
				t.Errorf("exit %d, stdout %q, stderr %q, %d fetches", code, stdout, stderr, calls)
			}
		})
	}
}

func TestOutputRules(t *testing.T) {
	fake(t, nil)
	dir := importsDir(t)
	existing := filepath.Join(dir, "exists.json")
	os.WriteFile(existing, []byte("x"), 0o600)
	ok := []string{in("npm-failure-failed.json"), in("npm-failure-baseline.json")}
	for name, out := range map[string]string{
		"outside imports":     filepath.Join(t.TempDir(), "s.json"),
		"an existing file":    existing,
		"a missing directory": filepath.Join(dir, "missing", "s.json"),
	} {
		t.Run(name, func(t *testing.T) {
			code, stdout, stderr := runCmd(append([]string{"-out", out}, ok...)...)
			if code != 2 || stdout != "" || !strings.HasPrefix(stderr, "aftergreen-source: ") || calls != 0 {
				t.Errorf("exit %d, stdout %q, stderr %q, %d fetches", code, stdout, stderr, calls)
			}
		})
	}
	if left, _ := filepath.Glob(filepath.Join(dir, ".*")); len(left) != 0 {
		t.Errorf("probe files left: %v", left)
	}
}

func summaryOf(t *testing.T, out string) source.Summary {
	t.Helper()
	var s source.Summary
	if err := json.Unmarshal([]byte(out), &s); err != nil || s.Schema != source.SummarySchema {
		t.Fatalf("stdout is not a summary: %v %q", err, out)
	}
	return s
}

func TestRefusedInputsRequestNothing(t *testing.T) {
	fake(t, nil)
	out := filepath.Join(importsDir(t), "s.json")
	code, stdout, _ := runCmd("-out", out, in("npm-failure-baseline.json"), in("npm-failure-failed.json"))
	s := summaryOf(t, stdout)
	if code != 1 || s.Outcome != "refused" || s.Code != "inputs_swapped" || calls != 0 {
		t.Errorf("exit %d, summary %+v, %d fetches", code, s, calls)
	}
	if _, err := os.Lstat(out); err == nil {
		t.Error("a supplement was written")
	}
}

// A repository named ".." would change the API route: the command refuses
// it and requests nothing.
func TestDotRepositoryRequestsNothing(t *testing.T) {
	fake(t, nil)
	raw, err := os.ReadFile(in("npm-failure-failed.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		EvidenceSHA256 string `json:"evidence_sha256"`
	}
	json.Unmarshal(raw, &doc)
	d := bytes.Replace(raw, []byte(`"full_name":"example-org/example-repo"`), []byte(`"full_name":"example-org/.."`), 1)
	digest, _ := bundle.DigestV1(d)
	d = bytes.Replace(d, []byte(doc.EvidenceSHA256), []byte(digest), 1)
	if !bundle.ValidateV1(d).Accepted() {
		t.Fatal("the edited bundle is not valid")
	}
	dotted := filepath.Join(t.TempDir(), "dotted.json")
	os.WriteFile(dotted, d, 0o600)
	out := filepath.Join(importsDir(t), "s.json")
	code, stdout, _ := runCmd("-out", out, dotted, in("npm-failure-baseline.json"))
	if s := summaryOf(t, stdout); code != 1 || s.Outcome != "refused" || s.Code != "repository_name_unusable" || calls != 0 {
		t.Errorf("exit %d, summary %+v, %d fetches", code, s, calls)
	}
}

func TestStopsWriteNothing(t *testing.T) {
	for name, mod := range map[string]func(*github.SourceFetch){
		"a mismatch": func(f *github.SourceFetch) {
			f.Fatal, f.Stop = true, &github.Stop{Stage: "blob", Code: "object_mismatch"}
		},
		"too little allowance": func(f *github.SourceFetch) {
			f.RepositoryChecked, f.Stop = false, &github.Stop{Stage: "allowance", Code: "rate_limit_low"}
		},
	} {
		t.Run(name, func(t *testing.T) {
			fake(t, mod)
			out := filepath.Join(importsDir(t), "s.json")
			code, stdout, _ := runCmd("-out", out, in("npm-failure-failed.json"), in("npm-failure-baseline.json"))
			s := summaryOf(t, stdout)
			if code != 1 || s.Outcome != "stopped" || s.Stop == nil || calls != 1 {
				t.Errorf("exit %d, summary %+v", code, s)
			}
			if left, _ := os.ReadDir(filepath.Dir(out)); len(left) != 0 {
				t.Errorf("files left: %v", left)
			}
		})
	}
}

func TestWritesTheSupplement(t *testing.T) {
	fake(t, nil)
	dir := importsDir(t)
	out := filepath.Join(dir, "s.json")
	f, b := in("npm-failure-failed.json"), in("npm-failure-baseline.json")
	code, stdout, stderr := runCmd("-manifest", "package.json", "-out", out, f, b)
	if code != 0 || stderr != "" {
		t.Fatalf("exit %d, stderr %q", code, stderr)
	}
	st, err := os.Lstat(out)
	if err != nil || st.Mode().Perm() != 0o600 || !st.Mode().IsRegular() {
		t.Fatalf("the supplement: %v %v", err, st)
	}
	raw, _ := os.ReadFile(out)
	if !bytes.Contains(raw, []byte(sentinel)) {
		t.Error("the supplement keeps none of the changed text")
	}
	if strings.Contains(stdout, sentinel) || strings.Contains(stdout, "package.json") || strings.Contains(stdout, ".github") {
		t.Errorf("stdout holds source text or a path: %s", stdout)
	}
	s := summaryOf(t, stdout)
	sum := sha256.Sum256(raw)
	if s.Outcome != "complete" || s.Artifact == nil || s.Artifact.SHA256 != hex.EncodeToString(sum[:]) || s.Artifact.Bytes != int64(len(raw)) ||
		s.Manifest == nil || s.Manifest.Totals == nil || *s.Manifest.Totals != (source.Totals{Changed: 1}) {
		t.Errorf("summary %+v", s)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Errorf("files in the directory: %v", entries)
	}
	// The written supplement checks against its inputs, and not against
	// another baseline.
	code, stdout, _ = runCmd("-check", out, f, b)
	if code != 0 || !strings.Contains(stdout, `"checked": true`) {
		t.Errorf("check: exit %d, %s", code, stdout)
	}
	code, stdout, _ = runCmd("-check", out, f, in("same-commit-baseline.json"))
	if code != 1 || !strings.Contains(stdout, `"code": "input_mismatch"`) {
		t.Errorf("check against another baseline: exit %d, %s", code, stdout)
	}
	// A second run does not overwrite it.
	if code, _, _ := runCmd("-out", out, f, b); code != 2 {
		t.Errorf("a second run: exit %d", code)
	}
}

func TestCheckUsage(t *testing.T) {
	fake(t, nil)
	missing := filepath.Join(t.TempDir(), "no-such-"+sentinel+".json")
	code, stdout, stderr := runCmd("-check", missing, in("npm-failure-failed.json"), in("npm-failure-baseline.json"))
	if code != 2 || stdout != "" || strings.Contains(stderr, sentinel) || calls != 0 {
		t.Errorf("exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
}

// A directory named imports is checked after symbolic links are resolved.
func TestSymlinkedImportsIsResolved(t *testing.T) {
	fake(t, nil)
	dir := importsDir(t)
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(dir, "link")); err != nil {
		t.Skip("no symbolic links here")
	}
	code, stdout, stderr := runCmd("-out", filepath.Join(dir, "link", "s.json"), in("npm-failure-failed.json"), in("npm-failure-baseline.json"))
	if code != 2 || stdout != "" || !strings.Contains(stderr, "imports") || calls != 0 {
		t.Errorf("exit %d, stdout %q, stderr %q, %d fetches", code, stdout, stderr, calls)
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Errorf("files written outside imports: %v", entries)
	}
}

func TestIncompleteIsWritten(t *testing.T) {
	fake(t, func(f *github.SourceFetch) {
		f.Stop = &github.Stop{Stage: "blob", Code: "rate_limited", HTTPStatus: 403}
		f.Sides[1].Files[0] = github.SourceFile{Role: "workflow", Path: f.Sides[1].Files[0].Path, Status: "not_fetched"}
	})
	out := filepath.Join(importsDir(t), "s.json")
	code, stdout, _ := runCmd("-out", out, in("npm-failure-failed.json"), in("npm-failure-baseline.json"))
	s := summaryOf(t, stdout)
	if code != 0 || s.Outcome != "incomplete" || s.Stop == nil || s.Stop.Code != "rate_limited" || s.Workflow.Reason != "file_unavailable" {
		t.Errorf("exit %d, summary %+v", code, s)
	}
	if _, err := os.Lstat(out); err != nil {
		t.Errorf("no supplement: %v", err)
	}
}

func TestInterruptWritesNothing(t *testing.T) {
	fake(t, func(f *github.SourceFetch) { f.Stop = &github.Stop{Stage: "tree", Code: "cancelled"} })
	out := filepath.Join(importsDir(t), "s.json")
	code, stdout, _ := runCmd("-out", out, in("npm-failure-failed.json"), in("npm-failure-baseline.json"))
	if s := summaryOf(t, stdout); code != 1 || s.Outcome != "stopped" || s.Code != "cancelled" {
		t.Errorf("exit %d, summary %+v", code, s)
	}
	if entries, _ := os.ReadDir(filepath.Dir(out)); len(entries) != 0 {
		t.Errorf("files left: %v", entries)
	}
}

// Kept text that JSON escapes six times over can exceed the size limit; then
// nothing is written.
func TestTooLargeWritesNothing(t *testing.T) {
	fake(t, func(f *github.SourceFetch) {
		for i, side := range []string{"a", "b"} {
			var b strings.Builder
			for n := 0; n < 400; n++ {
				fmt.Fprintf(&b, "%s%s%d\n", side, strings.Repeat("<", 2000), n)
			}
			f.Sides[i].Files[0] = file("workflow", f.Sides[i].Files[0].Path, b.String())
		}
	})
	out := filepath.Join(importsDir(t), "s.json")
	code, stdout, _ := runCmd("-out", out, in("npm-failure-failed.json"), in("npm-failure-baseline.json"))
	if s := summaryOf(t, stdout); code != 1 || s.Outcome != "stopped" || s.Code != "artifact_too_large" {
		t.Errorf("exit %d, summary %+v", code, s)
	}
	if entries, _ := os.ReadDir(filepath.Dir(out)); len(entries) != 0 {
		t.Errorf("files left: %v", entries)
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, fmt.Errorf("closed") }

func TestSummaryNotPrinted(t *testing.T) {
	fake(t, nil)
	out := filepath.Join(importsDir(t), "s.json")
	var stderr bytes.Buffer
	if code := run([]string{"-out", out, in("npm-failure-failed.json"), in("npm-failure-baseline.json")}, failingWriter{}, &stderr); code != 3 {
		t.Errorf("exit %d; want 3", code)
	}
	if _, err := os.Lstat(out); err != nil {
		t.Errorf("the supplement was not written: %v", err)
	}
}
