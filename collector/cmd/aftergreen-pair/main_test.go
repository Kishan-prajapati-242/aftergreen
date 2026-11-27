package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The command reads the synthetic case files of
// contracts/cases-pair-comparison-v0; none comes from GitHub.

const cases = "../../../contracts/cases-pair-comparison-v0"

func c(name string) string { return filepath.Join(cases, name) }

func runCmd(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func TestUsage(t *testing.T) {
	for name, args := range map[string][]string{
		"no arguments":           {},
		"one input":              {c("inputs/npm-failure-failed.json")},
		"three inputs":           {c("inputs/npm-failure-failed.json"), c("inputs/npm-failure-baseline.json"), c("inputs/npm-failure-baseline.json")},
		"unknown flag":           {"-x", c("inputs/npm-failure-failed.json"), c("inputs/npm-failure-baseline.json")},
		"-verify with one input": {"-verify", c("expected/npm-failure.json"), c("inputs/npm-failure-failed.json")},
	} {
		t.Run(name, func(t *testing.T) {
			if code, out, _ := runCmd(args...); code != 2 || out != "" {
				t.Errorf("exit %d, stdout %q; want 2 and nothing", code, out)
			}
		})
	}
}

func TestPrintsTheResult(t *testing.T) {
	code, out, errOut := runCmd(c("inputs/npm-failure-failed.json"), c("inputs/npm-failure-baseline.json"))
	want, err := os.ReadFile(c("expected/npm-failure.json"))
	if err != nil {
		t.Fatal(err)
	}
	if code != 0 || out != string(want) || errOut != "" {
		t.Errorf("exit %d, stderr %q; stdout equals the expected result: %v", code, errOut, out == string(want))
	}
}

func refusal(t *testing.T, out string) map[string]any {
	t.Helper()
	var doc map[string]any
	if err := json.Unmarshal([]byte(out), &doc); err != nil {
		t.Fatalf("stdout is not a refusal: %v", err)
	}
	return doc
}

func TestPrintsRefusals(t *testing.T) {
	big := filepath.Join(t.TempDir(), "big.json")
	if err := os.WriteFile(big, bytes.Repeat([]byte(" "), 200<<10), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name             string
		failed, baseline string
		code, validator  string
	}{
		{"swapped", c("inputs/npm-failure-baseline.json"), c("inputs/npm-failure-failed.json"), "inputs_swapped", ""},
		{"tampered", c("inputs/tampered-failed.json"), c("inputs/npm-failure-baseline.json"), "failed_invalid", "digest_mismatch"},
		{"oversized", big, c("inputs/npm-failure-baseline.json"), "failed_invalid", "input_too_large"},
		{"mismatched reference", c("inputs/npm-failure-failed.json"), c("inputs/reference-run-mismatch-baseline.json"), "reference_mismatch", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, out, _ := runCmd(tc.failed, tc.baseline)
			doc := refusal(t, out)
			if code != 1 || doc["schema"] != "aftergreen.pair-comparison.v0" || doc["compared"] != false || doc["code"] != tc.code {
				t.Errorf("exit %d, refusal %v; want 1 and %s", code, doc, tc.code)
			}
			if v, _ := doc["validator_code"].(string); v != tc.validator {
				t.Errorf("validator_code %q; want %q", v, tc.validator)
			}
			for _, s := range []string{"example", "4242", "npm", "ERESOLVE"} {
				if strings.Contains(out, s) {
					t.Errorf("the refusal holds input text %q", s)
				}
			}
		})
	}
}

func verifyDoc(t *testing.T, out string) (bool, []any) {
	t.Helper()
	var doc struct {
		Schema   string `json:"schema"`
		Verified bool   `json:"verified"`
		Problems []any  `json:"problems"`
	}
	if err := json.Unmarshal([]byte(out), &doc); err != nil || doc.Schema != "aftergreen.pair-comparison.v0" || doc.Problems == nil {
		t.Fatalf("stdout is not a verification: %v %q", err, out)
	}
	return doc.Verified, doc.Problems
}

func TestVerifies(t *testing.T) {
	dir := t.TempDir()
	good, err := os.ReadFile(c("expected/npm-failure.json"))
	if err != nil {
		t.Fatal(err)
	}
	tampered := filepath.Join(dir, "tampered.json")
	os.WriteFile(tampered, bytes.Replace(good, []byte(`"included_lines": 60`), []byte(`"included_lines": 59`), 1), 0o600)
	huge := filepath.Join(dir, "huge.json")
	os.WriteFile(huge, bytes.Repeat([]byte(" "), 1<<20+1), 0o600)
	inputs := []string{c("inputs/npm-failure-failed.json"), c("inputs/npm-failure-baseline.json")}
	for _, tc := range []struct {
		name     string
		result   string
		code     int
		verified bool
		problem  string
	}{
		{"the expected result", c("expected/npm-failure.json"), 0, true, ""},
		{"a changed count", tampered, 1, false, "result_mismatch"},
		{"another case's result", c("expected/same-commit.json"), 1, false, "result_mismatch"},
		{"too large", huge, 1, false, "result_too_large"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, out, _ := runCmd(append([]string{"-verify", tc.result}, inputs...)...)
			verified, problems := verifyDoc(t, out)
			if code != tc.code || verified != tc.verified {
				t.Errorf("exit %d, verified %v; want %d, %v", code, verified, tc.code, tc.verified)
			}
			if tc.problem != "" && (len(problems) != 1 || problems[0].(map[string]any)["code"] != tc.problem) {
				t.Errorf("problems %v; want %s", problems, tc.problem)
			}
		})
	}
}

func TestUnreadableFiles(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "no-such-SENTINEL.json")
	for name, args := range map[string][]string{
		"failed":   {missing, c("inputs/npm-failure-baseline.json")},
		"baseline": {c("inputs/npm-failure-failed.json"), missing},
		"result":   {"-verify", missing, c("inputs/npm-failure-failed.json"), c("inputs/npm-failure-baseline.json")},
	} {
		t.Run(name, func(t *testing.T) {
			code, out, errOut := runCmd(args...)
			if code != 2 || out != "" || !strings.HasPrefix(errOut, "aftergreen-pair: cannot read the ") || strings.Contains(errOut, "SENTINEL") {
				t.Errorf("exit %d, stdout %q, stderr %q", code, out, errOut)
			}
		})
	}
}

const usageLine = "usage: aftergreen-pair [-verify RESULT.json] FAILED_BUNDLE.json BASELINE.json\n"

// An empty -verify value is a usage error, never a plain comparison, and a
// flag error prints only the fixed usage line, not the argument given.
func TestFlagErrors(t *testing.T) {
	inputs := []string{c("inputs/npm-failure-failed.json"), c("inputs/npm-failure-baseline.json")}
	for name, args := range map[string][]string{
		"-verify empty":        append([]string{"-verify", ""}, inputs...),
		"-verify= empty":       append([]string{"-verify="}, inputs...),
		"unknown flag":         append([]string{"-" + strings.Repeat("SENTINEL", 100)}, inputs...),
		"flag without a value": {"-verify"},
	} {
		t.Run(name, func(t *testing.T) {
			code, out, errOut := runCmd(args...)
			if code != 2 || out != "" || errOut != usageLine {
				t.Errorf("exit %d, stdout %q, stderr %q; want 2, nothing, the usage line", code, out, errOut)
			}
		})
	}
}

// A forged result whose member name holds a bidirectional control does not
// get that name onto stdout.
func TestVerifyHidesUnsafeNames(t *testing.T) {
	good, err := os.ReadFile(c("expected/npm-failure.json"))
	if err != nil {
		t.Fatal(err)
	}
	forged := filepath.Join(t.TempDir(), "forged.json")
	os.WriteFile(forged, bytes.Replace(good, []byte(`"status": "indeterminate",`), []byte("\"status\": \"indeterminate\", \"Comparable\u202e\": 1,"), 1), 0o600)
	code, out, _ := runCmd("-verify", forged, c("inputs/npm-failure-failed.json"), c("inputs/npm-failure-baseline.json"))
	if code != 1 || strings.Contains(out, "Comparable") || strings.Contains(out, "\u202e") || strings.Contains(out, "\\u202e") {
		t.Errorf("exit %d, stdout %q", code, out)
	}
}

// leaks reports whether s holds any 8 consecutive bytes of key, or all of a
// shorter key.
func leaks(s, key string) bool {
	w := min(8, len(key))
	for i := 0; i+w <= len(key); i++ {
		if strings.Contains(s, key[i:i+w]) {
			return true
		}
	}
	return false
}

// Forged results with unknown member names shaped like secrets, at the top,
// at the end and nested: no 8 consecutive bytes of a name reach stdout or
// stderr, and the pointer stops at the enclosing object.
func TestVerifyHidesUnknownNames(t *testing.T) {
	good, err := os.ReadFile(c("expected/npm-failure.json"))
	if err != nil {
		t.Fatal(err)
	}
	token := "ghp_" + strings.Repeat("a1b2c3", 6)
	for name, forge := range map[string]struct{ find, repl, key, pointer string }{
		"top level":         {`"status": "indeterminate",`, `"status": "indeterminate", "secret_token_value": 1,`, "secret_token_value", ""},
		"at the end":        {"\n}\n", ",\n  \"" + token + "\": 1\n}\n", token, ""},
		"in a log":          {`"source_id": "baseline.job_log",`, `"source_id": "baseline.job_log", "` + token + `": 1,`, token, "/logs/baseline"},
		"in observation":    {`"kind": "step_header",`, `"kind": "step_header", "aws_secret_access_key": 1,`, "aws_secret_access_key", "/observations/failed/0"},
		"in a marker count": {`"gha_error": 1,`, `"gha_error": 1, "` + token + `": 1,`, token, "/counts/failed/error_marker"},
	} {
		t.Run(name, func(t *testing.T) {
			raw := bytes.Replace(good, []byte(forge.find), []byte(forge.repl), 1)
			if bytes.Equal(raw, good) {
				t.Fatal("the forged member was not inserted")
			}
			forged := filepath.Join(t.TempDir(), "forged.json")
			if err := os.WriteFile(forged, raw, 0o600); err != nil {
				t.Fatal(err)
			}
			code, out, errOut := runCmd("-verify", forged, c("inputs/npm-failure-failed.json"), c("inputs/npm-failure-baseline.json"))
			if code != 1 || leaks(out, forge.key) || leaks(errOut, forge.key) {
				t.Errorf("exit %d, stdout %q, stderr %q; want 1 and no part of the forged name", code, out, errOut)
			}
			verified, problems := verifyDoc(t, out)
			if len(problems) != 1 {
				t.Fatalf("problems %v; want one", problems)
			}
			p, _ := problems[0].(map[string]any)
			if ptr, _ := p["pointer"].(string); verified || p["code"] != "result_mismatch" || ptr != forge.pointer {
				t.Errorf("verified %v, problem %v; want result_mismatch at %q", verified, p, forge.pointer)
			}
		})
	}
}
