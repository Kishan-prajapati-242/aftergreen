// The Go retriever (collector/cmd/aftergreen-wasm), compiled to WebAssembly
// and run in this tab, so that a new question is ranked by the same code as
// aftergreen-retrieve. web/scripts/build-wasm.mjs builds it, with the Go
// runtime's own loader (wasm_exec.js) from the same Go installation.
//
// This module loads only when the page asks a question. It holds the one call
// to fetch in the page's source: the page's own WebAssembly file, from its own
// origin, which is all that the Content-Security-Policy's connect-src 'self'
// allows. (The page's script chunks, fonts and synthetic example load as its
// own files too, by import.) The files and the question go into the module's
// memory and come back out as a view; nothing is sent. wasm.test.ts checks
// that the module calls no network API while it ranks.
import wasmUrl from "../../wasm/retrieve.wasm?url";
import "../../wasm/wasm_exec.js";
import type { Retrieve } from "./ask.ts";

interface GoRuntime {
  importObject: WebAssembly.Imports;
  exit: (code: number) => void;
  run(instance: WebAssembly.Instance): Promise<void>;
}
interface Loaded {
  Go: new () => GoRuntime;
  fs: { writeSync: (fd: number, buf: Uint8Array) => number };
  aftergreenRetrieve?: Retrieve;
}

let loading: Promise<Retrieve> | null = null;

// loadRetriever starts the module once and gives its one function. A failed
// load can be tried again, and a module that has stopped (only a crash of
// the Go runtime stops it) is started afresh on the next question.
export function loadRetriever(): Promise<Retrieve> {
  if (!loading) {
    const p: Promise<Retrieve> = start(() => {
      if (loading === p) loading = null;
    });
    loading = p;
    p.catch(() => {
      if (loading === p) loading = null;
    });
  }
  return loading;
}

async function start(stopped: () => void): Promise<Retrieve> {
  const g = globalThis as unknown as Loaded;
  // The Go runtime writes its standard output and errors (only a crash would
  // write any) through fs; here they go nowhere, so the console shows none.
  g.fs.writeSync = (_fd, buf) => buf.length;
  const go = new g.Go();
  go.exit = () => {};
  const response = await fetch(wasmUrl);
  if (!response.ok) throw new Error("unavailable");
  // Compile while it downloads where the server names the type; otherwise
  // compile the whole file.
  const { instance } =
    response.headers.get("content-type") === "application/wasm"
      ? await WebAssembly.instantiateStreaming(response, go.importObject)
      : await WebAssembly.instantiate(await response.arrayBuffer(), go.importObject);
  void go.run(instance).then(stopped, stopped);
  const retrieve = g.aftergreenRetrieve;
  if (typeof retrieve !== "function") throw new Error("unavailable");
  return retrieve;
}
