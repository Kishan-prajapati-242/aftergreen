// Command aftergreen-logprep numbers, cleans, redacts and selects the lines
// of one log file as a bundle's job log is prepared (logbundle.Prepare), with
// no run metadata and no bundle limits, and writes every line's fate to FILE
// as JSON: its number, whether it was selected, its cleaned and redacted text
// and that text's cost in the budget's unit unless it was withheld or too
// long, and the omission reason of a line not selected.
//
//	aftergreen-logprep [-budget BYTES] -out FILE LOGFILE
//	aftergreen-logprep -texts -out FILE TEXTSFILE
//
// BYTES is the selection's budget in encoded line objects (48000 by default,
// about 40,000 characters of text). LOGFILE may hold at most 32 MiB. FILE must
// lie under a directory named imports and must not exist; it is written with
// mode 0600 (package privatefile). On stdout the command prints the line
// count and the number of selected lines, never log text.
//
// With -texts, TEXTSFILE (at most 32 MiB) holds a JSON array of strings, such
// as branch names, commit messages and patches, and FILE receives a
// RedactedTexts: each string cleaned and redacted with the log's rules
// (logbundle.SanitizeText), its lines numbered as a log's. A withheld line
// becomes "[REDACTED:line]" and a line over 2,048 bytes "[OMITTED:long
// line]". On stdout the command prints the number of strings, never their
// text.
//
// Exit status: 0 when FILE was written, 1 when it was not, 2 for invalid
// arguments.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"aftergreen/collector/logbundle"
	"aftergreen/collector/privatefile"
)

const maxLogBytes = 32 << 20

// Marker lines of -texts mode.
const (
	withheldMarker = "[REDACTED:line]"
	tooLongMarker  = "[OMITTED:long line]"
)

// RedactedTexts is what -texts mode writes: one entry per input string, in
// order.
type RedactedTexts struct {
	Rules string         `json:"rules"` // the redaction rule set, logbundle.RulesID
	Texts []RedactedText `json:"texts"`
}

// RedactedText is one string after cleaning and redaction. Text ends with a
// line feed when the input did.
type RedactedText struct {
	Text          string `json:"text"`
	Lines         int    `json:"lines"`
	RedactedLines int    `json:"redacted_lines"` // an inline rule replaced part of the line
	WithheldLines int    `json:"withheld_lines"` // replaced by withheldMarker
	TooLongLines  int    `json:"too_long_lines"` // replaced by tooLongMarker
}

// redactTexts cleans and redacts each string as a text of numbered lines.
func redactTexts(in []string) RedactedTexts {
	out := RedactedTexts{Rules: logbundle.RulesID, Texts: make([]RedactedText, len(in))}
	for i, s := range in {
		lines := logbundle.SanitizeText([]byte(s))
		r := RedactedText{Lines: len(lines)}
		var b strings.Builder
		for j, l := range lines {
			if j > 0 {
				b.WriteByte('\n')
			}
			switch {
			case l.Withheld:
				b.WriteString(withheldMarker)
				r.WithheldLines++
			case l.TooLong:
				b.WriteString(tooLongMarker)
				r.TooLongLines++
			default:
				b.WriteString(l.Text)
				if l.Redacted {
					r.RedactedLines++
				}
			}
		}
		if len(lines) > 0 && strings.HasSuffix(s, "\n") {
			b.WriteByte('\n')
		}
		r.Text = b.String()
		out.Texts[i] = r
	}
	return out
}

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

func run(args []string, stdout, stderr io.Writer) int {
	fl := flag.NewFlagSet("aftergreen-logprep", flag.ContinueOnError)
	fl.SetOutput(stderr)
	budget := fl.Int("budget", 48000, "selection budget in bytes of encoded line objects")
	texts := fl.Bool("texts", false, "redact the strings of a JSON array instead of preparing a log")
	out := fl.String("out", "", "path of the JSON file to create, under a directory named imports; it must not exist")
	fl.Usage = func() {
		fmt.Fprintln(stderr, "usage: aftergreen-logprep [-budget BYTES] -out FILE LOGFILE")
		fmt.Fprintln(stderr, "       aftergreen-logprep -texts -out FILE TEXTSFILE")
		fl.PrintDefaults()
	}
	if err := fl.Parse(args); err != nil {
		return 2
	}
	if fl.NArg() != 1 || *out == "" || *budget < 0 {
		fl.Usage()
		return 2
	}
	pw := privatefile.Writer{Command: "aftergreen-logprep", Stderr: stderr}
	target, err := pw.Target(*out)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-logprep: "+err.Error())
		return 2
	}
	raw, msg := readLog(fl.Arg(0))
	if msg != "" {
		fmt.Fprintln(stderr, "aftergreen-logprep: "+msg)
		return 2
	}
	if *texts {
		return writeTexts(pw, target, raw, stdout, stderr)
	}
	p, err := logbundle.Prepare(raw, *budget)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-logprep: the log could not be prepared: "+err.Error())
		return 1
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(p); err != nil {
		fmt.Fprintln(stderr, "aftergreen-logprep: the result could not be encoded")
		return 1
	}
	if err := pw.Write(target, buf.Bytes()); err != nil {
		fmt.Fprintln(stderr, "aftergreen-logprep: "+err.Error())
		return 1
	}
	fmt.Fprintf(stdout, "{\"line_count\":%d,\"selected_lines\":%d}\n", p.LineCount, p.SelectedLines)
	return 0
}

// writeTexts redacts the JSON array of strings in raw and writes the result
// to target.
func writeTexts(pw privatefile.Writer, target string, raw []byte, stdout, stderr io.Writer) int {
	var in []string
	if err := json.Unmarshal(raw, &in); err != nil || in == nil {
		fmt.Fprintln(stderr, "aftergreen-logprep: the texts file is not a JSON array of strings")
		return 2
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(redactTexts(in)); err != nil {
		fmt.Fprintln(stderr, "aftergreen-logprep: the result could not be encoded")
		return 1
	}
	if err := pw.Write(target, buf.Bytes()); err != nil {
		fmt.Fprintln(stderr, "aftergreen-logprep: "+err.Error())
		return 1
	}
	fmt.Fprintf(stdout, "{\"texts\":%d}\n", len(in))
	return 0
}

// readLog reads a regular file of at most maxLogBytes, or returns why not.
func readLog(path string) ([]byte, string) {
	f, err := os.Open(path)
	if err != nil {
		return nil, "the log file cannot be opened"
	}
	defer f.Close()
	st, err := f.Stat()
	switch {
	case err != nil || !st.Mode().IsRegular():
		return nil, "the log is not a regular file"
	case st.Size() > maxLogBytes:
		return nil, "the log file is over 32 MiB"
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxLogBytes+1))
	switch {
	case err != nil:
		return nil, "the log file could not be read"
	case len(raw) > maxLogBytes:
		return nil, "the log file is over 32 MiB"
	}
	return raw, ""
}
