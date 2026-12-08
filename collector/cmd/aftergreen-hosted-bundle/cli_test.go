//go:build !(js && wasm)

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"aftergreen/contracts/bundle"
)

// The native command (main_other.go).
func TestCLI(t *testing.T) {
	dir := t.TempDir()
	log := testLog()
	write := func(name string, b []byte) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, b, 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	logPath, readPath := write("log", log), write("read.json", encode(t, read(log)))
	var out, errb bytes.Buffer
	if code := cli([]string{readPath, logPath}, &out, &errb); code != 0 || bundle.ValidateV2(out.Bytes()).EvidenceSHA256 == "" {
		t.Fatalf("exit %d, %d bytes, %q", code, out.Len(), errb.String())
	}
	out.Reset()
	if code := cli([]string{readPath, write("short", log[:len(log)-1])}, &out, &errb); code != 1 || !strings.Contains(out.String(), `"code":"bytes_mismatch"`) {
		t.Fatalf("exit %d, %q", code, out.String())
	}
	if code := cli([]string{readPath}, &out, &errb); code != 2 {
		t.Fatalf("one argument: exit %d", code)
	}
	if code := cli([]string{readPath, filepath.Join(dir, "absent")}, &out, &errb); code != 2 {
		t.Fatalf("absent file: exit %d", code)
	}
}
