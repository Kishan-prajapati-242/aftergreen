//go:build !(js && wasm)

package main

import (
	"fmt"
	"os"
)

// Outside WebAssembly the command has nothing to do; its logic, run, is
// tested natively.
func main() {
	fmt.Fprintln(os.Stderr, "aftergreen-wasm: build with GOOS=js GOARCH=wasm")
	os.Exit(2)
}
