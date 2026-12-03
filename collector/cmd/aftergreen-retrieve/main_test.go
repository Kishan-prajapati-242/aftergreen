package main

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"aftergreen/collector/github"
	"aftergreen/collector/retrieve"
	"aftergreen/collector/source"
)

// The command reads the synthetic pair of contracts/cases-pair-comparison-v0
// and a supplement built here from the synthetic sources of
// contracts/cases-source-context-v0. No test makes a request.

const (
	pairInputs  = "../../../contracts/cases-pair-comparison-v0/inputs"
	sourceCases = "../../../contracts/cases-source-context-v0/sources"
)

func in(name string) string { return filepath.Join(pairInputs, name) }

func blobID(b []byte) string {
	h := sha1.New()
	fmt.Fprintf(h, "blob %d\x00", len(b))
	h.Write(b)
	return hex.EncodeToString(h.Sum(nil))
}

// supplement writes the npm-step-change supplement for the npm-failure pair
// to a file and returns its path.
func supplement(t *testing.T) string {
	t.Helper()
	f, _ := os.ReadFile(in("npm-failure-failed.json"))
	b, _ := os.ReadFile(in("npm-failure-baseline.json"))
	bound, err := source.Bind(f, b)
	if err != nil {
		t.Fatal(err)
	}
	fetch := &github.SourceFetch{RepositoryChecked: true, Requests: []*github.Request{}}
	for _, side := range []string{"failed", "baseline"} {
		res := github.SourceSideResult{Name: side, Commit: map[string]string{"failed": bound.Failed.HeadSHA, "baseline": bound.Baseline.HeadSHA}[side],
			Tree: strings.Repeat("a", 40), Revision: "resolved"}
		for _, r := range []struct{ role, file, path string }{
			{"workflow", "workflow.yml", bound.FailedWorkflow}, {"manifest", "package.json", "package.json"}, {"lockfile", "package-lock.json", "package-lock.json"},
		} {
			data, err := os.ReadFile(filepath.Join(sourceCases, "npm-step-change", side, r.file))
			if err != nil {
				t.Fatal(err)
			}
			res.Files = append(res.Files, github.SourceFile{Role: r.role, Path: r.path, Status: "fetched", Mode: "100644", BlobSHA: blobID(data), Size: int64(len(data)), Bytes: data})
		}
		fetch.Sides = append(fetch.Sides, res)
	}
	_, raw, err := source.Build(bound, "package.json", "package-lock.json", fetch, time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(t.TempDir(), "supplement.json")
	if err := os.WriteFile(p, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func runCmd(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func importsDir(t *testing.T) string {
	d := filepath.Join(t.TempDir(), "imports", "retrieval")
	if err := os.MkdirAll(d, 0o700); err != nil {
		t.Fatal(err)
	}
	return d
}

const question = "npm error ERESOLVE could not resolve typescript"

func TestUsage(t *testing.T) {
	out := filepath.Join(importsDir(t), "v.json")
	three := []string{in("npm-failure-failed.json"), in("npm-failure-baseline.json"), in("npm-failure-baseline.json")}
	for name, args := range map[string][]string{
		"no arguments":     {},
		"no question":      append([]string{"-out", out}, three...),
		"no -out":          append([]string{"-q", question}, three...),
		"two inputs":       {"-q", question, "-out", out, three[0], three[1]},
		"k of 0":           append([]string{"-q", question, "-k", "0", "-out", out}, three...),
		"k over the limit": append([]string{"-q", question, "-k", "51", "-out", out}, three...),
		"-check with -q":   append([]string{"-check", out, "-q", question}, three...),
		"an unknown flag":  append([]string{"-SENTINEL"}, three...),
		// A view is checked in the version it names, never in another.
		"-check with -schema": append([]string{"-check", out, "-schema", retrieve.SchemaV1}, three...),
		"an unknown -schema":  append([]string{"-q", question, "-schema", "aftergreen.retrieval.v2", "-out", out}, three...),
	} {
		t.Run(name, func(t *testing.T) {
			code, stdout, stderr := runCmd(args...)
			if code != 2 || stdout != "" || stderr != usageLine+"\n" {
				t.Errorf("exit %d, stdout %q, stderr %q", code, stdout, stderr)
			}
		})
	}
}

func summaryOf(t *testing.T, out string) retrieve.Summary {
	t.Helper()
	var s retrieve.Summary
	if err := json.Unmarshal([]byte(out), &s); err != nil || s.Schema != retrieve.SummarySchema {
		t.Fatalf("stdout is not a summary: %v %q", err, out)
	}
	return s
}

func TestWritesTheView(t *testing.T) {
	sup := supplement(t)
	dir := importsDir(t)
	out := filepath.Join(dir, "v.json")
	f, b := in("npm-failure-failed.json"), in("npm-failure-baseline.json")
	code, stdout, stderr := runCmd("-q", question, "-k", "5", "-out", out, f, b, sup)
	if code != 0 || stderr != "" {
		t.Fatalf("exit %d, stderr %q", code, stderr)
	}
	st, err := os.Lstat(out)
	if err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("the view: %v %v", err, st)
	}
	raw, _ := os.ReadFile(out)
	if !bytes.Contains(raw, []byte("ERESOLVE")) {
		t.Error("the view holds no evidence text")
	}
	for _, text := range []string{"ERESOLVE", "eresolve", "typescript", "could not resolve", "package.json", ".github", "example-org"} {
		if strings.Contains(stdout, text) {
			t.Errorf("stdout holds %q", text)
		}
	}
	s := summaryOf(t, stdout)
	sum := sha256.Sum256(raw)
	if s.Outcome != "written" || s.View.SHA256 != hex.EncodeToString(sum[:]) || len(s.Cards) != 5 || s.Cards[0].Source != "failed.job_log" {
		t.Errorf("summary %+v", s)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Errorf("files in the directory: %v", entries)
	}
	if code, stdout, _ := runCmd("-check", out, f, b, sup); code != 0 || !strings.Contains(stdout, `"checked": true`) {
		t.Errorf("check: exit %d, %s", code, stdout)
	}
	// A forged view fails the check. The first match of the phrase is in the
	// question's text, so this forges the question; TestUnprintableCheckResult
	// forges a card's line.
	forged := filepath.Join(t.TempDir(), "forged.json")
	os.WriteFile(forged, bytes.Replace(raw, []byte("npm error ERESOLVE could not resolve"), []byte("npm error EINTEGRITY could not resolve"), 1), 0o600)
	if code, stdout, _ := runCmd("-check", forged, f, b, sup); code != 1 || !strings.Contains(stdout, `"code": "view_mismatch"`) {
		t.Errorf("a forged view: exit %d, %s", code, stdout)
	}
	if code, _, _ := runCmd("-q", question, "-out", out, f, b, sup); code != 2 {
		t.Errorf("a second run: exit %d", code)
	}
}

// -schema aftergreen.retrieval.v1 writes a v1 view and summary v1; -check
// rebuilds it as v1 and says so, and still says v0 for a v0 view.
func TestWritesAV1View(t *testing.T) {
	sup := supplement(t)
	dir := importsDir(t)
	f, b := in("npm-failure-failed.json"), in("npm-failure-baseline.json")
	out := filepath.Join(dir, "v1.json")
	code, stdout, stderr := runCmd("-q", question, "-schema", retrieve.SchemaV1, "-out", out, f, b, sup)
	if code != 0 || stderr != "" {
		t.Fatalf("exit %d, stderr %q", code, stderr)
	}
	var s retrieve.Summary
	if err := json.Unmarshal([]byte(stdout), &s); err != nil || s.Schema != retrieve.SummarySchemaV1 || len(s.Statements) != 5 ||
		s.QuestionFunctionWords == nil || s.Ranking == nil || s.Ranking.ContentMatched == nil {
		t.Fatalf("not a v1 summary: %v %s", err, stdout)
	}
	raw, _ := os.ReadFile(out)
	if !bytes.Contains(raw, []byte(`"schema": "aftergreen.retrieval.v1"`)) || !bytes.Contains(raw, []byte(`"function_words"`)) {
		t.Error("the view is not v1")
	}
	if code, stdout, _ := runCmd("-check", out, f, b, sup); code != 0 || !strings.Contains(stdout, `"schema": "aftergreen.retrieval.v1"`) || !strings.Contains(stdout, `"checked": true`) {
		t.Errorf("check of the v1 view: exit %d, %s", code, stdout)
	}
	out0 := filepath.Join(dir, "v0.json")
	if code, _, _ := runCmd("-q", question, "-out", out0, f, b, sup); code != 0 {
		t.Fatalf("v0: exit %d", code)
	}
	if code, stdout, _ := runCmd("-check", out0, f, b, sup); code != 0 || !strings.Contains(stdout, `"schema": "aftergreen.retrieval.v0"`) {
		t.Errorf("check of the v0 view: exit %d, %s", code, stdout)
	}
	code, stdout, _ = runCmd("-q", "tab\there", "-schema", retrieve.SchemaV1, "-out", filepath.Join(dir, "refused.json"), f, b, sup)
	if code != 1 || !strings.Contains(stdout, `"schema": "aftergreen.retrieval-summary.v1"`) || !strings.Contains(stdout, `"code": "question_invalid"`) {
		t.Errorf("a v1 refusal: exit %d, %s", code, stdout)
	}
}

func TestRefusalsWriteNothing(t *testing.T) {
	sup := supplement(t)
	f, b := in("npm-failure-failed.json"), in("npm-failure-baseline.json")
	for _, tc := range []struct {
		name, code string
		args       []string
	}{
		{"swapped inputs", "inputs_swapped", []string{b, f, sup}},
		{"another baseline", "supplement_rejected", []string{f, in("same-commit-baseline.json"), sup}},
		{"a question with a control", "question_invalid", []string{f, b, sup}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := importsDir(t)
			q := question
			if tc.code == "question_invalid" {
				q = "npm\nerror"
			}
			code, stdout, _ := runCmd(append([]string{"-q", q, "-out", filepath.Join(dir, "v.json")}, tc.args...)...)
			if s := summaryOf(t, stdout); code != 1 || s.Outcome != "refused" || s.Code != tc.code {
				t.Errorf("exit %d, summary %+v", code, s)
			}
			if entries, _ := os.ReadDir(dir); len(entries) != 0 {
				t.Errorf("files left: %v", entries)
			}
		})
	}
}

func TestOutputAndFileRules(t *testing.T) {
	sup := supplement(t)
	f, b := in("npm-failure-failed.json"), in("npm-failure-baseline.json")
	code, stdout, stderr := runCmd("-q", question, "-out", filepath.Join(t.TempDir(), "v.json"), f, b, sup)
	if code != 2 || stdout != "" || !strings.Contains(stderr, "imports") {
		t.Errorf("outside imports: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	missing := filepath.Join(t.TempDir(), "no-such-SENTINEL.json")
	code, stdout, stderr = runCmd("-q", question, "-out", filepath.Join(importsDir(t), "v.json"), missing, b, sup)
	if code != 2 || stdout != "" || strings.Contains(stderr, "SENTINEL") || !strings.HasPrefix(stderr, "aftergreen-retrieve: cannot read ") {
		t.Errorf("an unreadable input: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	code, stdout, stderr = runCmd("-check", missing, f, b, sup)
	if code != 2 || stdout != "" || strings.Contains(stderr, "SENTINEL") {
		t.Errorf("an unreadable view: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
}

// A real SIGINT after the view is built, before the write, writes nothing.
func TestInterruptWritesNothing(t *testing.T) {
	sup := supplement(t)
	dir := importsDir(t)
	old := beforeWrite
	t.Cleanup(func() { beforeWrite = old })
	beforeWrite = func(ctx context.Context) {
		syscall.Kill(syscall.Getpid(), syscall.SIGINT)
		select {
		case <-ctx.Done():
		case <-time.After(5 * time.Second):
			t.Error("the interrupt was not caught")
		}
	}
	code, stdout, stderr := runCmd("-q", question, "-out", filepath.Join(dir, "v.json"), in("npm-failure-failed.json"), in("npm-failure-baseline.json"), sup)
	if code != 1 || stdout != "" || stderr != "aftergreen-retrieve: interrupted; nothing was written\n" {
		t.Errorf("exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Errorf("files left: %v", entries)
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("closed") }

// A summary that cannot be printed after the view is written gives exit
// status 3, and the view stays.
func TestUnprintableSummary(t *testing.T) {
	sup := supplement(t)
	out := filepath.Join(importsDir(t), "v.json")
	var stderr bytes.Buffer
	code := run([]string{"-q", question, "-out", out, in("npm-failure-failed.json"), in("npm-failure-baseline.json"), sup}, failingWriter{}, &stderr)
	if code != 3 || stderr.Len() != 0 {
		t.Errorf("exit %d, stderr %q", code, stderr.String())
	}
	if st, err := os.Lstat(out); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("the view: %v", err)
	}
}

// With SIGPIPE ignored, a closed stdout pipe gives exit status 3 instead of
// killing the process. The test runs the command in a child process.
func TestClosedStdoutPipe(t *testing.T) {
	if args := os.Getenv("AFTERGREEN_RETRIEVE_TEST_ARGS"); args != "" {
		os.Exit(mainWith(strings.Split(args, "\x1f")))
	}
	sup := supplement(t)
	out := filepath.Join(importsDir(t), "v.json")
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	r.Close() // no reader is left, so a write to w fails
	cmd := exec.Command(os.Args[0], "-test.run=^TestClosedStdoutPipe$")
	abs := func(p string) string { a, _ := filepath.Abs(p); return a }
	cmd.Env = append(os.Environ(), "AFTERGREEN_RETRIEVE_TEST_ARGS="+strings.Join([]string{"-q", question, "-out", out,
		abs(in("npm-failure-failed.json")), abs(in("npm-failure-baseline.json")), sup}, "\x1f"))
	cmd.Stdout = w
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err = cmd.Run()
	w.Close()
	var ee *exec.ExitError
	if !errors.As(err, &ee) || ee.ExitCode() != 3 {
		t.Errorf("child: %v; want exit status 3; stderr %q", err, stderr.String())
	}
	if st, err := os.Lstat(out); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("the view: %v", err)
	}
}

// A -check result that cannot be printed gives exit status 1 and a fixed
// message on stderr, whether the check passed or found a problem. The message
// names no file, question or evidence.
func TestUnprintableCheckResult(t *testing.T) {
	sup := supplement(t)
	f, b := in("npm-failure-failed.json"), in("npm-failure-baseline.json")
	out := filepath.Join(importsDir(t), "v.json")
	if code, _, stderr := runCmd("-q", question, "-out", out, f, b, sup); code != 0 {
		t.Fatalf("writing the view: exit %d, stderr %q", code, stderr)
	}
	// The forged view changes the first card's first line, re-encoded
	// canonically, so that only the citation differs.
	raw, _ := os.ReadFile(out)
	var v retrieve.View
	if err := json.Unmarshal(raw, &v); err != nil || len(v.Cards) == 0 || len(v.Cards[0].Lines) == 0 {
		t.Fatalf("the view: %v", err)
	}
	v.Cards[0].Lines[0].Text += " edited"
	forgedRaw, err := retrieve.Encode(&v)
	if err != nil {
		t.Fatal(err)
	}
	forged := filepath.Join(t.TempDir(), "forged.json")
	if err := os.WriteFile(forged, forgedRaw, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, view string
		code       int
		result     string // what a working stdout gets
	}{
		{"a view that checks", out, 0, `"checked": true`},
		{"a forged view", forged, 1, `"pointer": "/cards/0/lines"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The starting condition, with a working stdout.
			if code, stdout, stderr := runCmd("-check", tc.view, f, b, sup); code != tc.code || !strings.Contains(stdout, tc.result) || stderr != "" {
				t.Fatalf("with a working stdout: exit %d, stdout %q, stderr %q", code, stdout, stderr)
			}
			var stderr bytes.Buffer
			code := run([]string{"-check", tc.view, f, b, sup}, failingWriter{}, &stderr)
			if code != 1 || stderr.String() != "aftergreen-retrieve: the check result could not be printed\n" {
				t.Errorf("exit %d, stderr %q; want 1 and the fixed message", code, stderr.String())
			}
		})
	}
}
