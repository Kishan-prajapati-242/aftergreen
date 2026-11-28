package logbundle

import (
	"strings"
	"testing"
)

// The kept text of other documents follows the bundle's rules: numbering,
// cleaning, inline redaction, withheld key blocks and other readings.
func TestSanitizeText(t *testing.T) {
	tok := "ghp_" + strings.Repeat("Z9", 18) // shaped like a token, built at run time
	raw := "\xEF\xBB\xBFplain line\r\n" +
		"run: echo " + tok + "\n" +
		"-----BEGIN RSA PRIVATE KEY-----\n" +
		"MIIE" + strings.Repeat("A", 60) + "\n" +
		"-----END RSA PRIVATE KEY-----\n" +
		strings.Repeat("y", 2049) + "\n" +
		`{\"password\":\"hunter2\"}` + "\n" +
		"tab\tkept\x07"
	got := SanitizeText([]byte(raw))
	if len(got) != 8 {
		t.Fatalf("%d lines; want 8", len(got))
	}
	want := []TextLine{
		{Text: "plain line"},
		{Text: "run: echo [REDACTED:github-token]", Redacted: true},
		{Withheld: true}, {Withheld: true}, {Withheld: true},
		{TooLong: true},
		{Withheld: true}, // the reading with \" read as " matches the assignment rule
		{Text: "tab\tkept"},
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("line %d: %+v; want %+v", i+1, got[i], want[i])
		}
	}
	for _, l := range got {
		if strings.Contains(l.Text, tok[4:]) || strings.Contains(l.Text, "hunter2") {
			t.Errorf("a secret was kept: %q", l.Text)
		}
	}
}

func TestSanitizeString(t *testing.T) {
	for in, want := range map[string]TextLine{
		"^1.2.3": {Text: "^1.2.3"},
		"git+https://user:pw1234@example.com/a.git": {Text: "git+https://[REDACTED:url-userinfo]@example.com/a.git", Redacted: true},
		"a\nb":                        {Text: "ab"},
		"-----BEGIN PRIVATE KEY-----": {Withheld: true},
		strings.Repeat("z", 2049):     {TooLong: true},
	} {
		if got := SanitizeString(in); got != want {
			t.Errorf("%.40q: %+v; want %+v", in, got, want)
		}
	}
}
