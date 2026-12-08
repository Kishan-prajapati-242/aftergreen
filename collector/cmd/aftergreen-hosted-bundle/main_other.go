//go:build !(js && wasm)

package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
)

// Built natively, the command runs produce on two files, the hosted read's
// JSON and the log's bytes, so that tests can compare the native and
// WebAssembly builds:
//
//	aftergreen-hosted-bundle READ.json LOG
//
// On success it writes the bundle's bytes to standard output and exits 0;
// on a refusal it writes the refusal's JSON line to standard output and
// exits 1; it exits 2 when a file cannot be read. It prints nothing from the
// log.
func main() {
	os.Exit(cli(os.Args[1:], os.Stdout, os.Stderr))
}

func cli(args []string, stdout, stderr io.Writer) int {
	if len(args) != 2 {
		fmt.Fprintln(stderr, "usage: aftergreen-hosted-bundle READ.json LOG")
		return 2
	}
	var in [2][]byte
	limits := [2]int{MaxReadBytes, MaxLogBytes}
	for i, p := range args {
		f, err := os.Open(p)
		if err != nil {
			fmt.Fprintln(stderr, "aftergreen-hosted-bundle: cannot open a file")
			return 2
		}
		// One byte past each limit, as main_js.go copies them.
		in[i], err = io.ReadAll(io.LimitReader(f, int64(limits[i])+1))
		f.Close()
		if err != nil {
			fmt.Fprintln(stderr, "aftergreen-hosted-bundle: cannot read a file")
			return 2
		}
	}
	r := produce(in[0], in[1])
	if r.Refusal != nil {
		b, _ := json.Marshal(r.Refusal) // plain strings: cannot fail
		fmt.Fprintln(stdout, string(b))
		return 1
	}
	if _, err := stdout.Write(r.Bundle); err != nil {
		return 2
	}
	return 0
}
