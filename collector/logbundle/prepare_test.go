package logbundle

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// prepareLogLines is a 60-line log: a private-key block at 10-12, a secret
// on line 20 far from any signal, an error line with a token at 30, an
// over-long line at 31 and a failure line at 33.
func prepareLogLines() []string {
	lines := make([]string, 60)
	for i := range lines {
		lines[i] = fmt.Sprintf("ordinary output L%02d", i+1)
	}
	lines[9] = "-----BEGIN OPENSSH PRIVATE KEY-----"
	lines[10] = fakeKeyBody
	lines[11] = "-----END OPENSSH PRIVATE KEY-----"
	lines[19] = "DB_PASSWORD=" + fakePassword
	lines[29] = "Error: setup failed with token " + fakeGitHubToken
	lines[30] = strings.Repeat("x", maxLineBytes+1)
	lines[32] = "##[error]Process completed with exit code 1."
	return lines
}

func TestPrepare(t *testing.T) {
	lines := prepareLogLines()
	p, err := Prepare(joinLines(lines), 48000)
	if err != nil {
		t.Fatal(err)
	}
	if p.LineCount != 60 || len(p.Lines) != 60 || p.Budget != 48000 {
		t.Fatalf("line_count %d, %d entries, budget %d", p.LineCount, len(p.Lines), p.Budget)
	}
	reason := func(n int) string {
		switch {
		case n <= 5, n >= 27 && n <= 30, n >= 32 && n <= 36, n >= 41:
			return ""
		case n >= 10 && n <= 12:
			return "redacted"
		case n == 31:
			return "line_too_long"
		}
		return "outside_selected_span"
	}
	selected := 0
	for i, l := range p.Lines {
		n := i + 1
		if l.N != int64(n) {
			t.Fatalf("entry %d has number %d", i, l.N)
		}
		want := reason(n)
		if l.Selected != (want == "") || l.Reason != want {
			t.Errorf("line %d: selected %v, reason %q; want reason %q", n, l.Selected, l.Reason, want)
		}
		if l.Selected {
			selected++
		}
		hasText := want != "redacted" && want != "line_too_long"
		if (l.Text != nil) != hasText {
			t.Errorf("line %d: text present %v, want %v", n, l.Text != nil, hasText)
		}
		if l.Text != nil && n != 20 && n != 30 && *l.Text != lines[i] {
			t.Errorf("line %d: text %q, want %q", n, *l.Text, lines[i])
		}
		if (l.Cost != nil) != hasText {
			t.Errorf("line %d: cost present %v, want %v", n, l.Cost != nil, hasText)
		}
		if l.Cost != nil && *l.Cost != lineCost(l.N, *l.Text) {
			t.Errorf("line %d: cost %d, want %d", n, *l.Cost, lineCost(l.N, *l.Text))
		}
	}
	if p.SelectedLines != selected || selected != 5+4+5+20 {
		t.Errorf("selected_lines %d, counted %d", p.SelectedLines, selected)
	}
	if got := *p.Lines[29].Text; got != "Error: setup failed with token [REDACTED:github-token]" {
		t.Errorf("line 30: %q", got)
	}
	if got := *p.Lines[19].Text; !strings.Contains(got, "[REDACTED:assignment]") {
		t.Errorf("line 20 is not redacted although it is not selected: %q", got)
	}
	if p.Redactions["github-token"] != 1 || p.Redactions["assignment"] != 1 || len(p.Redactions) != 2 {
		t.Errorf("redactions %v", p.Redactions)
	}
	raw, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	if l := leaked(raw); len(l) > 0 {
		t.Fatalf("the prepared log holds sentinels %q", l)
	}
}

func TestPrepareLineBudget(t *testing.T) {
	lines := prepareLogLines()
	// Room for the failure line (rank 0) and nothing else.
	budget := lineCost(33, lines[32])
	p, err := Prepare(joinLines(lines), budget)
	if err != nil {
		t.Fatal(err)
	}
	for i, l := range p.Lines {
		n := i + 1
		switch {
		case n == 33:
			if !l.Selected {
				t.Errorf("the failure line is not selected")
			}
		case l.Selected:
			t.Errorf("line %d is selected over the budget", n)
		case (n == 30 || n == 36 || n <= 5) && l.Reason != "line_limit":
			t.Errorf("candidate line %d has reason %q, want line_limit", n, l.Reason)
		}
	}
	if _, err := Prepare(joinLines(lines), -1); err == nil {
		t.Error("a negative budget was accepted")
	}
}

// Where no bundle limit binds, Prepare at Build's first budget selects the
// lines Build includes, step spans among them.
func TestPrepareMatchesBuild(t *testing.T) {
	lines := failureLog()
	lines[1494] = "2026-11-09T10:00:00.0000000Z ##[group]Run npm test"
	raw := joinLines(lines)
	_, _, j := mustBuild(t, logInput(raw), testOpt)
	fate := account(t, j)
	p, err := Prepare(raw, startBudget)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Lines) != len(fate) {
		t.Fatalf("%d prepared lines, %d in the bundle", len(p.Lines), len(fate))
	}
	for _, l := range p.Lines {
		want := fate[l.N]
		got := l.Reason
		if l.Selected {
			got = "included"
		}
		if got != want {
			t.Errorf("line %d: prepared %s, bundle %s", l.N, got, want)
		}
	}
	if !p.Lines[1494].Selected || !p.Lines[1495].Selected { // lines 1495 and 1496: header and the line after it
		t.Error("the step span was not added")
	}
}
