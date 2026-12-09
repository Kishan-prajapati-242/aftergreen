package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func dirs(t *testing.T) (in, out string) {
	root := t.TempDir()
	out = filepath.Join(root, "imports", "prepared")
	if err := os.MkdirAll(out, 0o700); err != nil {
		t.Fatal(err)
	}
	return root, out
}

func TestWritesPreparedLog(t *testing.T) {
	root, outDir := dirs(t)
	logPath := filepath.Join(root, "raw.log")
	if err := os.WriteFile(logPath, []byte("setup\nError: boom\n##[error]Process completed with exit code 2.\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(outDir, "case.json")
	var stdout, stderr bytes.Buffer
	if code := run([]string{"-out", target, logPath}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	if got := stdout.String(); got != "{\"line_count\":3,\"selected_lines\":3}\n" {
		t.Errorf("stdout %q", got)
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	var p struct {
		LineCount int `json:"line_count"`
		Budget    int `json:"budget"`
		Lines     []struct {
			N        int     `json:"n"`
			Selected bool    `json:"selected"`
			Text     *string `json:"text"`
			Cost     *int    `json:"cost"`
		} `json:"lines"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		t.Fatal(err)
	}
	if p.LineCount != 3 || p.Budget != 48000 || len(p.Lines) != 3 || *p.Lines[1].Text != "Error: boom" {
		t.Errorf("prepared log %+v", p)
	}
	// {"n":2,"text":"Error: boom"}, is 29 bytes.
	if p.Lines[1].Cost == nil || *p.Lines[1].Cost != 29 {
		t.Errorf("line 2 cost %v, want 29", p.Lines[1].Cost)
	}
	if st, _ := os.Stat(target); st.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", st.Mode().Perm())
	}
	// The file is never overwritten.
	if code := run([]string{"-out", target, logPath}, &stdout, &stderr); code != 2 {
		t.Errorf("an existing output file gave exit %d", code)
	}
}

func TestRefusals(t *testing.T) {
	root, outDir := dirs(t)
	big := filepath.Join(root, "big.log")
	f, err := os.Create(big)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(maxLogBytes + 1); err != nil {
		t.Fatal(err)
	}
	f.Close()
	small := filepath.Join(root, "small.log")
	os.WriteFile(small, []byte("x\n"), 0o600)
	for name, args := range map[string][]string{
		"too large":         {"-out", filepath.Join(outDir, "a.json"), big},
		"not under imports": {"-out", filepath.Join(root, "a.json"), small},
		"no out":            {small},
		"negative budget":   {"-budget", "-1", "-out", filepath.Join(outDir, "b.json"), small},
		"two logs":          {"-out", filepath.Join(outDir, "c.json"), small, small},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(args, &stdout, &stderr); code != 2 {
			t.Errorf("%s: exit %d", name, code)
		}
		if stdout.Len() != 0 {
			t.Errorf("%s: stdout %q", name, stdout.String())
		}
		if name == "too large" && !strings.Contains(stderr.String(), "over 32 MiB") {
			t.Errorf("%s: stderr %q", name, stderr.String())
		}
	}
	entries, _ := os.ReadDir(outDir)
	if len(entries) != 0 {
		t.Errorf("files were written: %v", entries)
	}
}

func TestRedactsTexts(t *testing.T) {
	root, outDir := dirs(t)
	token := "ghp_" + strings.Repeat("a", 36)
	in := []string{
		"feature/api_key=abc123",
		"Fix the build with " + token,
		"+line one\n-----BEGIN RSA PRIVATE KEY-----\n+MIIBOg\n-----END RSA PRIVATE KEY-----\n+line five\n",
		"short\n" + strings.Repeat("x", 3000),
		"plain\r\ntext",
		"",
	}
	raw, _ := json.Marshal(in)
	inPath := filepath.Join(root, "texts.json")
	if err := os.WriteFile(inPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(outDir, "redacted.json")
	var stdout, stderr bytes.Buffer
	if code := run([]string{"-texts", "-out", target, inPath}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	if got := stdout.String(); got != "{\"texts\":6}\n" {
		t.Errorf("stdout %q", got)
	}
	var out RedactedTexts
	b, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	want := []RedactedText{
		{Text: "feature/api_key=[REDACTED:assignment]", Lines: 1, RedactedLines: 1},
		{Text: "Fix the build with [REDACTED:github-token]", Lines: 1, RedactedLines: 1},
		{Text: "+line one\n[REDACTED:line]\n[REDACTED:line]\n[REDACTED:line]\n+line five\n", Lines: 5, WithheldLines: 3},
		{Text: "short\n[OMITTED:long line]", Lines: 2, TooLongLines: 1},
		{Text: "plain\ntext", Lines: 2},
		{Text: "", Lines: 0},
	}
	if out.Rules != "aftergreen.redaction.1" || len(out.Texts) != len(want) {
		t.Fatalf("got %+v", out)
	}
	for i := range want {
		if out.Texts[i] != want[i] {
			t.Errorf("text %d: got %+v, want %+v", i, out.Texts[i], want[i])
		}
	}
	if strings.Contains(string(b), token) || strings.Contains(string(b), "MIIBOg") || strings.Contains(string(b), "abc123") {
		t.Error("a secret survived")
	}

	// Anything but a JSON array of strings is refused, and nothing is written.
	for name, body := range map[string]string{"object": `{"a":"b"}`, "numbers": `[1,2]`, "null": `null`, "not json": `nope`} {
		bad := filepath.Join(root, name+".json")
		os.WriteFile(bad, []byte(body), 0o600)
		out := filepath.Join(outDir, name+"-out.json")
		if code := run([]string{"-texts", "-out", out, bad}, &stdout, &stderr); code != 2 {
			t.Errorf("%s: exit %d", name, code)
		}
		if _, err := os.Stat(out); err == nil {
			t.Errorf("%s: a file was written", name)
		}
	}
}
