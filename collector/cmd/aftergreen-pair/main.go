// Command aftergreen-pair prints the pair comparison
// (contracts/pair-comparison-v0.md) of one failed bundle v1 and one success
// artifact v0 captured as its baseline, as JSON. Both inputs are validated
// first, and the baseline's failed_reference must name the failed bundle's
// run. The result is always indeterminate: it lists mechanical differences,
// pattern observations with line citations, and what is unresolved. It
// copies no log text, and from either input only source IDs and values
// restricted to fixed forms. It states no cause and makes no network request.
//
//	aftergreen-pair FAILED_BUNDLE.json BASELINE.json
//	aftergreen-pair -verify RESULT.json FAILED_BUNDLE.json BASELINE.json
//
// With -verify it recomputes the result from the two inputs and compares it
// with RESULT.json byte for byte.
//
// Exit status: 0 for a result, or for a result that verifies; 1 for inputs
// that are not compared, or a result that does not verify; 2 for invalid
// arguments, including an empty -verify, or an unreadable file. Errors print
// fixed text only.
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"

	"aftergreen/collector/pair"
	"aftergreen/contracts/bundle"
)

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr)) }

func run(args []string, stdout, stderr io.Writer) int {
	fl := flag.NewFlagSet("aftergreen-pair", flag.ContinueOnError)
	// The flag package's own messages repeat the argument given; only the
	// fixed usage line is printed.
	fl.SetOutput(io.Discard)
	verify := fl.String("verify", "", "a pair comparison result to check against the two inputs")
	fl.Usage = func() {
		fmt.Fprintln(stderr, "usage: aftergreen-pair [-verify RESULT.json] FAILED_BUNDLE.json BASELINE.json")
	}
	if err := fl.Parse(args); err != nil {
		return 2 // the flag package has called fl.Usage
	}
	verifySet := false
	fl.Visit(func(f *flag.Flag) { verifySet = verifySet || f.Name == "verify" })
	if fl.NArg() != 2 || (verifySet && *verify == "") {
		fl.Usage()
		return 2
	}
	// One byte over the limit, so that the validators see a longer file as
	// too large.
	failed, err := readBounded(fl.Arg(0), bundle.MaxInputBytes+1)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-pair: cannot read the failed bundle")
		return 2
	}
	baseline, err := readBounded(fl.Arg(1), bundle.MaxInputBytes+1)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-pair: cannot read the baseline")
		return 2
	}
	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	if verifySet {
		result, err := readBounded(*verify, pair.MaxResultBytes+1)
		if err != nil {
			fmt.Fprintln(stderr, "aftergreen-pair: cannot read the result")
			return 2
		}
		problems := pair.Verify(failed, baseline, result)
		if problems == nil {
			problems = []pair.Problem{}
		}
		enc.Encode(map[string]any{"schema": pair.Schema, "verified": len(problems) == 0, "problems": problems})
		if len(problems) > 0 {
			return 1
		}
		return 0
	}
	r, err := pair.Compare(failed, baseline)
	var ref *pair.Refusal
	if errors.As(err, &ref) {
		enc.Encode(ref.Document())
		return 1
	}
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-pair: the inputs could not be compared")
		return 1
	}
	out, err := pair.Encode(r)
	if err != nil {
		fmt.Fprintln(stderr, "aftergreen-pair: the result could not be encoded")
		return 1
	}
	if _, err := stdout.Write(out); err != nil {
		return 1
	}
	return 0
}

// readBounded reads at most limit bytes of a file.
func readBounded(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, limit))
}
