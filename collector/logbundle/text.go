package logbundle

// Kept text for documents other than a log (contracts/source-context-v0.md
// section 5). The steps are the bundle's: lines numbered as in
// contracts/bundle-v1.md section 4, then cleaned and redacted with rule set
// aftergreen.redaction.1, with private-key blocks and other readings that
// match a rule withheld whole. build.go keeps its own copy of the loop, so
// that this file cannot change what a bundle holds.

// TextLine is one line or string after cleaning and redaction. Text is empty
// when the line is withheld or too long.
type TextLine struct {
	Text     string
	Withheld bool // a private-key block line, or another reading matched a rule
	TooLong  bool // over 2,048 bytes after cleaning or after redaction
	Redacted bool // an inline rule replaced part of the text
}

// SplitLines numbers raw by contracts/bundle-v1.md section 4: split on LF, a
// CR directly before an LF dropped, and a final LF starting no line.
func SplitLines(raw []byte) [][]byte { return splitLines(raw) }

// SanitizeText cleans and redacts every line of raw, numbered by SplitLines.
// The whole text is processed together, so a private-key block spanning lines
// is withheld.
func SanitizeText(raw []byte) []TextLine {
	parts := splitLines(raw)
	texts := make([]string, len(parts))
	plain := make([]string, len(parts))
	for i, b := range parts {
		texts[i], plain[i] = cleanLine(b, i == 0), plainLine(b, i == 0)
	}
	withheld := keyBlocks(texts)
	for i, in := range keyBlocks(plain) {
		withheld[i] = withheld[i] || in
	}
	out := make([]TextLine, len(parts))
	for i, t := range texts {
		out[i] = keep(t, plain[i], withheld[i])
	}
	return out
}

// SanitizeString cleans and redacts s as one line: a name or value taken from
// a document. A line break in s is a control character, which cleaning
// removes.
func SanitizeString(s string) TextLine {
	t, p := cleanLine([]byte(s), false), plainLine([]byte(s), false)
	return keep(t, p, keyBlocks([]string{t})[0] || keyBlocks([]string{p})[0])
}

func keep(cleaned, plain string, withheld bool) TextLine {
	if withheld {
		return TextLine{Withheld: true}
	}
	if len(cleaned) > maxLineBytes {
		return TextLine{TooLong: true}
	}
	text, _ := redactLine(cleaned)
	if hidden(cleaned, plain) {
		return TextLine{Withheld: true}
	}
	if len(text) > maxLineBytes {
		return TextLine{TooLong: true}
	}
	return TextLine{Text: text, Redacted: text != cleaned}
}
