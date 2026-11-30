package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"aftergreen/collector/github"
)

// The capture is replaced by a stand-in, so no test reaches the network.

const (
	failedURL = "https://github.com/probe-test/fixture/actions/runs/1001/attempts/1"
	baseURL   = "https://github.com/probe-test/fixture/actions/runs/900/attempts/1"
)

type call struct {
	n                int
	failed, baseline github.RunRef
	auth             string
}

func standIn(c *call, rep *github.CaptureReport, raw []byte) captureFunc {
	return func(ctx context.Context, failed, baseline github.RunRef, lim github.Limits, auth string, created time.Time) (*github.CaptureReport, []byte, error) {
		c.n++
		c.failed, c.baseline, c.auth = failed, baseline, auth
		return rep, raw, nil
	}
}

func captured() *github.CaptureReport {
	return &github.CaptureReport{Report: github.CaptureReportName, Outcome: "captured", Checks: []github.Check{}, Requests: []*github.Request{},
		Artifact: &github.CaptureArtifact{Status: "provisional", EvidenceSHA256: strings.Repeat("ab", 32), Bytes: 3}}
}

func stopped() *github.CaptureReport {
	return &github.CaptureReport{Report: github.CaptureReportName, Outcome: "stopped", Checks: []github.Check{}, Requests: []*github.Request{},
		Stop: &github.Stop{Stage: "pair", Code: "pairing_not_established", Detail: "1 of 18 pairing checks did not pass"}}
}

func args(out string, extra ...string) []string {
	return append([]string{"-auth", "gh", "-failed-job", "2002", "-job", "9002", "-out", out}, append(extra, failedURL, baseURL)...)
}

// printed decodes the one report on stdout.
func printed(t *testing.T, stdout *bytes.Buffer) map[string]any {
	t.Helper()
	var rep map[string]any
	dec := json.NewDecoder(stdout)
	if err := dec.Decode(&rep); err != nil {
		t.Fatalf("stdout is not the report: %v", err)
	}
	if err := dec.Decode(&rep); err != io.EOF {
		t.Fatalf("stdout holds more than one JSON document (%v)", err)
	}
	return rep
}

// wantNotWritten checks that the report says the artifact was not written.
func wantNotWritten(t *testing.T, rep map[string]any) {
	t.Helper()
	stop, _ := rep["stop"].(map[string]any)
	if rep["outcome"] != "stopped" || stop["stage"] != "write" || stop["code"] != "artifact_not_written" || rep["artifact"] != nil {
		t.Errorf("outcome %v, stop %v, artifact %v; want stopped at write, no artifact", rep["outcome"], stop, rep["artifact"])
	}
}

// failingWriter is a stdout that cannot be written.
type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("broken pipe") }

// leftovers lists the directory's entries other than keep.
func leftovers(t *testing.T, dir, keep string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range entries {
		if e.Name() != keep {
			out = append(out, e.Name())
		}
	}
	return out
}

func TestInvalidArgumentsRequestNothing(t *testing.T) {
	dir := t.TempDir()
	existing := filepath.Join(dir, "exists.json")
	if err := os.WriteFile(existing, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(dir, "artifact.json")
	for name, a := range map[string][]string{
		"no arguments":                   {},
		"one URL":                        {"-failed-job", "2002", "-job", "9002", "-out", out, failedURL},
		"no -out":                        {"-failed-job", "2002", "-job", "9002", failedURL, baseURL},
		"no -job":                        {"-failed-job", "2002", "-out", out, failedURL, baseURL},
		"no -failed-job":                 {"-job", "9002", "-out", out, failedURL, baseURL},
		"failed URL without the attempt": {"-failed-job", "2002", "-job", "9002", "-out", out, "https://github.com/probe-test/fixture/actions/runs/1001", baseURL},
		"baseline URL without attempt":   {"-failed-job", "2002", "-job", "9002", "-out", out, failedURL, "https://github.com/probe-test/fixture/actions/runs/900"},
		"bad -job":                       {"-failed-job", "2002", "-job", "0", "-out", out, failedURL, baseURL},
		"bad -auth":                      {"-auth", "token", "-failed-job", "2002", "-job", "9002", "-out", out, failedURL, baseURL},
		"-out exists":                    {"-failed-job", "2002", "-job", "9002", "-out", existing, failedURL, baseURL},
		"-out directory missing":         {"-failed-job", "2002", "-job", "9002", "-out", filepath.Join(dir, "nope", "a.json"), failedURL, baseURL},
	} {
		t.Run(name, func(t *testing.T) {
			var c call
			var stdout, stderr bytes.Buffer
			if code := run(context.Background(), a, &stdout, &stderr, standIn(&c, captured(), []byte("{}\n"))); code != 2 || c.n != 0 || stdout.Len() != 0 {
				t.Errorf("exit %d, %d captures, stdout %q; want 2, none, empty", code, c.n, stdout.String())
			}
		})
	}
	if b, _ := os.ReadFile(existing); string(b) != "keep" {
		t.Error("an existing file was changed")
	}
	if l := leftovers(t, dir, "exists.json"); len(l) != 0 {
		t.Errorf("files left: %v", l)
	}
}

func TestWritesTheArtifactAtomicallyWithMode0600(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "artifact.json")
	raw := []byte(`{"schema":"aftergreen.success.v0"}` + "\n")
	var c call
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), args(out), &stdout, &stderr, standIn(&c, captured(), raw)); code != 0 {
		t.Fatalf("exit %d, stderr %q", code, stderr.String())
	}
	want := [2]github.RunRef{{Owner: "probe-test", Repo: "fixture", RunID: 1001, Attempt: 1, JobID: 2002},
		{Owner: "probe-test", Repo: "fixture", RunID: 900, Attempt: 1, JobID: 9002}}
	if c.n != 1 || c.failed != want[0] || c.baseline != want[1] || c.auth != "gh" {
		t.Errorf("%d captures of %+v and %+v with auth %q", c.n, c.failed, c.baseline, c.auth)
	}
	b, err := os.ReadFile(out)
	if err != nil || !bytes.Equal(b, raw) {
		t.Fatalf("artifact %q (%v)", b, err)
	}
	if fi, err := os.Stat(out); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("mode %v (%v); want 0600", fi.Mode().Perm(), err)
	}
	if l := leftovers(t, dir, "artifact.json"); len(l) != 0 {
		t.Errorf("files left beside the artifact: %v", l)
	}
	if rep := printed(t, &stdout); rep["outcome"] != "captured" || rep["artifact"] == nil {
		t.Errorf("outcome %v, artifact %v", rep["outcome"], rep["artifact"])
	}
}

func TestStoppedCaptureWritesNothing(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "artifact.json")
	var c call
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), args(out), &stdout, &stderr, standIn(&c, stopped(), nil)); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if l := leftovers(t, dir, ""); len(l) != 0 {
		t.Errorf("files written: %v", l)
	}
	if !strings.Contains(stderr.String(), "pairing_not_established at pair") {
		t.Errorf("stderr %q lacks the stop", stderr.String())
	}
}

// A stopped capture writes nothing even if it returned bytes: only a
// captured outcome is ever written.
func TestStoppedReportWithBytesWritesNothing(t *testing.T) {
	dir := t.TempDir()
	var c call
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), args(filepath.Join(dir, "artifact.json")), &stdout, &stderr, standIn(&c, stopped(), []byte("{}\n"))); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if l := leftovers(t, dir, ""); len(l) != 0 {
		t.Errorf("files written: %v", l)
	}
}

// A captured outcome without bytes, nil or empty, cannot happen; if it did,
// nothing would be written and the report would say so, not "captured".
func TestCapturedWithoutBytesWritesNothing(t *testing.T) {
	for name, raw := range map[string][]byte{"nil": nil, "empty": {}} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			var c call
			var stdout, stderr bytes.Buffer
			if code := run(context.Background(), args(filepath.Join(dir, "artifact.json")), &stdout, &stderr, standIn(&c, captured(), raw)); code != 1 {
				t.Errorf("exit %d; want 1", code)
			}
			if l := leftovers(t, dir, ""); len(l) != 0 {
				t.Errorf("files written: %v", l)
			}
			rep := printed(t, &stdout)
			stop, _ := rep["stop"].(map[string]any)
			if rep["outcome"] != "stopped" || stop["stage"] != "write" || stop["code"] != "artifact_missing" || rep["artifact"] != nil {
				t.Errorf("outcome %v, stop %v, artifact %v; want stopped at write with artifact_missing", rep["outcome"], stop, rep["artifact"])
			}
		})
	}
}

// A failure while writing leaves neither the artifact nor a temporary file.
func TestFailedWriteLeavesNoPartialFile(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "artifact.json")
	old := syncFile
	synced := 0
	syncFile = func(*os.File) error { synced++; return errors.New("disk full") }
	t.Cleanup(func() { syncFile = old })
	var c call
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), args(out), &stdout, &stderr, standIn(&c, captured(), []byte("{}\n"))); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if synced != 1 {
		t.Errorf("the write reached the sync %d times; want once (the test must exercise a failing write)", synced)
	}
	if l := leftovers(t, dir, ""); len(l) != 0 {
		t.Errorf("files left: %v", l)
	}
	wantNotWritten(t, printed(t, &stdout))
}

// A file that appears at the path after the arguments were checked is never
// overwritten: the artifact is linked into place, which fails on an existing
// name, and the temporary file is removed.
func TestNeverOverwrites(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "artifact.json")
	old := linkFile
	linkFile = func(oldname, newname string) error {
		if newname == out { // not the directory probe's link
			if err := os.WriteFile(newname, []byte("someone else's"), 0o644); err != nil {
				return err
			}
		}
		return old(oldname, newname)
	}
	t.Cleanup(func() { linkFile = old })
	var c call
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), args(out), &stdout, &stderr, standIn(&c, captured(), []byte("{}\n"))); code != 1 {
		t.Fatalf("exit %d", code)
	}
	if b, _ := os.ReadFile(out); string(b) != "someone else's" {
		t.Errorf("the existing file was overwritten: %q", b)
	}
	if l := leftovers(t, dir, "artifact.json"); len(l) != 0 {
		t.Errorf("files left: %v", l)
	}
	wantNotWritten(t, printed(t, &stdout))
}

// A report that cannot be printed after the artifact was written gives exit
// status 3, not 1: the artifact is in place. Before a write it gives 1.
func TestUnprintedReport(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "artifact.json")
	var c call
	var stderr bytes.Buffer
	if code := run(context.Background(), args(out), failingWriter{}, &stderr, standIn(&c, captured(), []byte("{}\n"))); code != 3 {
		t.Errorf("exit %d after the artifact was written; want 3", code)
	}
	if fi, err := os.Stat(out); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("artifact: %v", err)
	}
	if !strings.Contains(stderr.String(), "the artifact was written") {
		t.Errorf("stderr %q", stderr.String())
	}
	if code := run(context.Background(), args(filepath.Join(dir, "other.json")), failingWriter{}, &stderr, standIn(&c, stopped(), nil)); code != 1 {
		t.Errorf("exit %d for a stopped capture; want 1", code)
	}
}

// A directory the artifact cannot be written or linked in is refused before
// the capture, so nothing is requested.
func TestUnusableDirectoryRequestsNothing(t *testing.T) {
	t.Run("read-only directory", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("the superuser can write a read-only directory")
		}
		dir := filepath.Join(t.TempDir(), "ro")
		if err := os.Mkdir(dir, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.Chmod(dir, 0o700) })
		var c call
		var stdout, stderr bytes.Buffer
		if code := run(context.Background(), args(filepath.Join(dir, "a.json")), &stdout, &stderr, standIn(&c, captured(), []byte("{}\n"))); code != 2 || c.n != 0 {
			t.Errorf("exit %d, %d captures; want 2 and none", code, c.n)
		}
	})
	t.Run("no hard links", func(t *testing.T) {
		dir := t.TempDir()
		old := linkFile
		linkFile = func(string, string) error { return errors.New("operation not supported") }
		t.Cleanup(func() { linkFile = old })
		var c call
		var stdout, stderr bytes.Buffer
		if code := run(context.Background(), args(filepath.Join(dir, "a.json")), &stdout, &stderr, standIn(&c, captured(), []byte("{}\n"))); code != 2 || c.n != 0 {
			t.Errorf("exit %d, %d captures; want 2 and none", code, c.n)
		}
		if l := leftovers(t, dir, ""); len(l) != 0 {
			t.Errorf("files left: %v", l)
		}
	})
}

// TestClosedStdoutPipe runs the command in a child process whose stdout is a
// pipe with no reader. Printing the report must fail with EPIPE instead of
// killing the process with SIGPIPE: after a write, the exit status is 3 and
// stderr says that the artifact was written.
func TestClosedStdoutPipe(t *testing.T) {
	if out := os.Getenv("AFTERGREEN_BASELINE_TEST_OUT"); out != "" {
		var c call
		os.Exit(mainWith(args(out), standIn(&c, captured(), []byte("{}\n"))))
	}
	out := filepath.Join(t.TempDir(), "artifact.json")
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	r.Close() // no reader is left, so a write to w fails
	cmd := exec.Command(os.Args[0], "-test.run=^TestClosedStdoutPipe$")
	cmd.Env = append(os.Environ(), "AFTERGREEN_BASELINE_TEST_OUT="+out)
	cmd.Stdout = w
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err = cmd.Run()
	w.Close()
	var ee *exec.ExitError
	if !errors.As(err, &ee) || ee.ExitCode() != 3 || !strings.Contains(stderr.String(), "the artifact was written") {
		t.Errorf("child: %v; want exit status 3; stderr %q", err, stderr.String())
	}
	if fi, err := os.Stat(out); err != nil || fi.Mode().Perm() != 0o600 {
		t.Errorf("artifact: %v", err)
	}
}

// A probe or temporary file that cannot be removed is reported, never left
// silently, in fixed text that names neither it nor -out, whose name the user
// chose.
func TestUnremovableFilesAreReported(t *testing.T) {
	const name = "a-SENTINEL.json"
	unnamed := func(t *testing.T, stdout, stderr string) {
		t.Helper()
		if strings.Contains(stdout, "SENTINEL") || strings.Contains(stderr, "SENTINEL") {
			t.Errorf("the file name was printed: stdout %q, stderr %q", stdout, stderr)
		}
	}
	failRemove := func(t *testing.T, part string) {
		old := removeFile
		removeFile = func(name string) error {
			if strings.Contains(filepath.Base(name), part) {
				return errors.New("permission denied")
			}
			return old(name)
		}
		t.Cleanup(func() { removeFile = old })
	}
	noted := func(rep map[string]any) bool {
		notes, _ := rep["notes"].([]any)
		for _, n := range notes {
			if s, _ := n.(string); strings.Contains(s, "could not be removed") {
				return true
			}
		}
		return false
	}
	t.Run("probe", func(t *testing.T) {
		dir := t.TempDir()
		failRemove(t, ".probe-")
		var c call
		var stdout, stderr bytes.Buffer
		code := run(context.Background(), args(filepath.Join(dir, name)), &stdout, &stderr, standIn(&c, captured(), []byte("{}\n")))
		if code != 2 || c.n != 0 || !strings.Contains(stderr.String(), "could not be removed") {
			t.Errorf("exit %d, %d captures, stderr %q; want 2, none, and the leftover reported", code, c.n, stderr.String())
		}
		unnamed(t, stdout.String(), stderr.String())
		if l := leftovers(t, dir, ""); len(l) != 2 {
			t.Errorf("files left: %v; want the probe file and its link", l)
		}
	})
	t.Run("temporary file after a write", func(t *testing.T) {
		dir := t.TempDir()
		out := filepath.Join(dir, name)
		failRemove(t, ".tmp-")
		var c call
		var stdout, stderr bytes.Buffer
		code := run(context.Background(), args(out), &stdout, &stderr, standIn(&c, captured(), []byte("{}\n")))
		unnamed(t, stdout.String(), stderr.String())
		rep := printed(t, &stdout)
		if code != 0 || rep["outcome"] != "captured" || !noted(rep) || !strings.Contains(stderr.String(), "could not be removed") {
			t.Errorf("exit %d, outcome %v, stderr %q; want 0, captured, and the leftover noted and reported", code, rep["outcome"], stderr.String())
		}
		if l := leftovers(t, dir, name); len(l) != 1 {
			t.Errorf("files left: %v; want the temporary file", l)
		}
	})
	t.Run("temporary file after a failed write", func(t *testing.T) {
		dir := t.TempDir()
		failRemove(t, ".tmp-")
		old := syncFile
		syncFile = func(*os.File) error { return errors.New("disk full") }
		t.Cleanup(func() { syncFile = old })
		var c call
		var stdout, stderr bytes.Buffer
		code := run(context.Background(), args(filepath.Join(dir, name)), &stdout, &stderr, standIn(&c, captured(), []byte("{}\n")))
		unnamed(t, stdout.String(), stderr.String())
		rep := printed(t, &stdout)
		wantNotWritten(t, rep)
		if code != 1 || !noted(rep) || !strings.Contains(stderr.String(), "could not be removed") {
			t.Errorf("exit %d, stderr %q; want 1 and the leftover noted and reported", code, stderr.String())
		}
	})
}
