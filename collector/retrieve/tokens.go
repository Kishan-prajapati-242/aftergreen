package retrieve

import (
	"regexp"
	"sort"
	"unicode"
	"unicode/utf8"
)

// Tokens (section 3, aftergreen.tokens.1).

var (
	timestampRE = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z `)
	// A marker is the form the redaction rules write: a rule name of
	// lower-case letters and digits in hyphen-joined parts. A job can print
	// the same form itself; it cannot be told apart.
	markerRE = regexp.MustCompile(`\[REDACTED:[a-z0-9]+(?:-[a-z0-9]+)*\]`)
)

// tokens tokenizes text. A log line first loses one leading timestamp.
func tokens(text string, logLine bool) []string {
	if logLine {
		text = timestampRE.ReplaceAllString(text, "")
	}
	text = markerRE.ReplaceAllString(text, " ")
	var out []string
	cur := make([]rune, 0, 16)
	flush := func() {
		if n := len(cur); n >= 2 && n <= 64 {
			out = append(out, string(cur))
		}
		cur = cur[:0]
	}
	for _, r := range text {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			cur = append(cur, unicode.ToLower(r))
		} else {
			flush()
		}
	}
	flush()
	return out
}

// questionTokens checks a question (section 1) and returns its distinct
// tokens in byte order.
func questionTokens(q string) ([]string, bool) {
	if q == "" || len(q) > MaxQuestionBytes || !utf8.ValidString(q) {
		return nil, false
	}
	for _, r := range q {
		if unicode.IsControl(r) {
			return nil, false
		}
	}
	seen := map[string]bool{}
	var out []string
	for _, t := range tokens(q, false) {
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	sort.Strings(out)
	if len(out) == 0 || len(out) > MaxQuestionTokens {
		return nil, false
	}
	return out, true
}
