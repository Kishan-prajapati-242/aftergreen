// Command aftergreen-logprep numbers, cleans, redacts and selects the lines
// of one log file as a bundle's job log is prepared (logbundle.Prepare), with
// no run metadata and no bundle limits, and writes every line's fate to FILE
// as JSON: its number, whether it was selected, its cleaned and redacted text
// and that text's cost in the budget's unit unless it was withheld or too
// long, and the omission reason of a line not selected.
//
//	aftergreen-logprep [-budget BYTES] -out FILE LOGFILE
//
// BYTES is the selection's budget in encoded line objects (48000 by default,
// about 40,000 characters of text). LOGFILE may hold at most 32 MiB. FILE must
// lie under a directory named imports and must not exist; it is written with
// mode 0600 (package privatefile). On stdout the command prints the line
// count and the number of selected lines, never log text.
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

	"aftergreen/collector/logbundle"
	"aftergreen/collector/privatefile"
)

const maxLogBytes = 32 << 20

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

func run(args []string, stdout, stderr io.Writer) int {
	fl := flag.NewFlagSet("aftergreen-logprep", flag.ContinueOnError)
	fl.SetOutput(stderr)
	budget := fl.Int("budget", 48000, "selection budget in bytes of encoded line objects")
	out := fl.String("out", "", "path of the JSON file to create, under a directory named imports; it must not exist")
	fl.Usage = func() {
		fmt.Fprintln(stderr, "usage: aftergreen-logprep [-budget BYTES] -out FILE LOGFILE")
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
