package privatefile

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const sentinel = "CHOSEN-NAME-SENTINEL"

func writer(stderr *bytes.Buffer) Writer { return Writer{Command: "test-command", Stderr: stderr} }

func importsDir(t *testing.T) string {
	d := filepath.Join(t.TempDir(), "imports", "x")
	if err := os.MkdirAll(d, 0o700); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestWritesUnderImports(t *testing.T) {
	var stderr bytes.Buffer
	w := writer(&stderr)
	dir := importsDir(t)
	target, err := w.Target(filepath.Join(dir, "out.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Write(target, []byte("{}\n")); err != nil {
		t.Fatal(err)
	}
	st, err := os.Lstat(filepath.Join(dir, "out.json"))
	if err != nil || st.Mode().Perm() != 0o600 || !st.Mode().IsRegular() || stderr.Len() != 0 {
		t.Fatalf("%v %v, stderr %q", err, st, stderr.String())
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Errorf("files left: %v", entries)
	}
	// Never over an existing file, and never at a second write.
	if _, err := w.Target(filepath.Join(dir, "out.json")); err == nil {
		t.Error("an existing file was accepted")
	}
	if err := w.Write(target, []byte("{}\n")); err == nil {
		t.Error("a second write replaced the file")
	}
}

func TestTargetRefusals(t *testing.T) {
	var stderr bytes.Buffer
	w := writer(&stderr)
	dir := importsDir(t)
	outside := t.TempDir()
	os.Symlink(outside, filepath.Join(dir, "link"))
	for name, out := range map[string]string{
		"outside imports":       filepath.Join(t.TempDir(), "s.json"),
		"a missing directory":   filepath.Join(dir, "missing", "s.json"),
		"a link out of imports": filepath.Join(dir, "link", "s.json"),
	} {
		if _, err := w.Target(out); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Errorf("files left outside: %v", entries)
	}
}

// A file that cannot be removed is reported in fixed text: its name, which
// holds the output name the user chose, is not printed.
func TestCleanupMessageHidesTheName(t *testing.T) {
	dir := t.TempDir()
	name := filepath.Join(dir, "."+sentinel+".json.tmp-123")
	if err := os.WriteFile(name, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(dir, 0o700) })
	var stderr bytes.Buffer
	writer(&stderr).removeOrReport(name)
	if _, err := os.Lstat(name); err != nil {
		t.Skip("the file was removed anyway; this system does not refuse it")
	}
	if !strings.HasPrefix(stderr.String(), "test-command: a temporary or probe file") || strings.Contains(stderr.String(), sentinel) || strings.Contains(stderr.String(), dir) {
		t.Errorf("stderr %q", stderr.String())
	}
}

// failRemove makes removing a file whose name holds part fail.
func failRemove(t *testing.T, part string) {
	old := removeFile
	removeFile = func(name string) error {
		if strings.Contains(filepath.Base(name), part) {
			return errors.New("permission denied")
		}
		return old(name)
	}
	t.Cleanup(func() { removeFile = old })
}

// When Write cannot remove its temporary file, the output is still written
// whole, and the leftover is reported in fixed text without its name.
func TestWriteReportsALeftover(t *testing.T) {
	failRemove(t, ".tmp-")
	var stderr bytes.Buffer
	w := writer(&stderr)
	dir := importsDir(t)
	target, err := w.Target(filepath.Join(dir, sentinel+".json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Write(target, []byte("{}\n")); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(target); string(got) != "{}\n" {
		t.Errorf("the output holds %q", got)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 2 || !strings.HasPrefix(entries[0].Name(), "."+sentinel+".json.tmp-") {
		t.Errorf("files: %v; want the output and the temporary file", entries)
	}
	if !strings.HasPrefix(stderr.String(), "test-command: a temporary or probe file") || strings.Count(stderr.String(), "\n") != 1 ||
		strings.Contains(stderr.String(), sentinel) || strings.Contains(stderr.String(), dir) {
		t.Errorf("stderr %q", stderr.String())
	}
}

// When Target cannot remove its probe files, it reports each in fixed text
// and still accepts the output (the docs say so).
func TestTargetReportsLeftoverProbes(t *testing.T) {
	failRemove(t, ".probe-")
	var stderr bytes.Buffer
	dir := importsDir(t)
	if _, err := writer(&stderr).Target(filepath.Join(dir, sentinel+".json")); err != nil {
		t.Fatal(err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 2 {
		t.Errorf("files: %v; want the probe file and its link", entries)
	}
	if strings.Count(stderr.String(), "test-command: a temporary or probe file") != 2 || strings.Contains(stderr.String(), sentinel) {
		t.Errorf("stderr %q", stderr.String())
	}
}
