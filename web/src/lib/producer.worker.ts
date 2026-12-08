// The bundle producer's own thread: a dedicated Web Worker that
// lib/producer.ts starts for one bundle and stops once it answers. It runs
// Aftergreen's Go producer (collector/cmd/aftergreen-hosted-bundle),
// compiled to WebAssembly by web/scripts/build-wasm.mjs ("bundle"), with the
// Go runtime's own loader (wasm_exec.js) from the same Go installation, so
// that a received job log becomes a bundle v2 by the same numbering,
// cleaning, redaction and selection code as the command-line collector. A
// long log takes seconds (scripts/bundle-wasm.test.mjs reports the time), so
// it runs here and the page stays responsive. Only the hosted build includes
// this file.
//
// It holds the hosted build's one fetch besides the account client's: this
// site's own WebAssembly file. What the site read and the log's bytes arrive
// in one message, and a bundle or a refusal goes back in one message;
// nothing is sent anywhere else. scripts/bundle-wasm.test.mjs checks that the
// module calls no network API while it builds, and that its output is the
// native build's, byte for byte.
import wasmUrl from "../../wasm/bundle.wasm?url";
import "../../wasm/wasm_exec.js";
import type { ProducerAnswer, ProducerReply, ProducerRequest } from "./producer.ts";

interface GoRuntime {
  importObject: WebAssembly.Imports;
  exit: (code: number) => void;
  run(instance: WebAssembly.Instance): Promise<void>;
}
interface Scope {
  Go: new () => GoRuntime;
  fs: { writeSync: (fd: number, buf: Uint8Array) => number };
  aftergreenHostedBundle?: (read: Uint8Array, log: Uint8Array) => ProducerAnswer;
  onmessage: ((e: MessageEvent<ProducerRequest>) => void) | null;
  postMessage(message: ProducerReply): void;
}
const scope = globalThis as unknown as Scope;

async function start(): Promise<(read: Uint8Array, log: Uint8Array) => ProducerAnswer> {
  // The Go runtime writes its standard output and errors (only a crash would
  // write any) through fs; here they go nowhere, so the console shows none.
  scope.fs.writeSync = (_fd, buf) => buf.length;
  const go = new scope.Go();
  go.exit = () => {};
  const response = await fetch(wasmUrl);
  if (!response.ok) throw new Error("unavailable");
  // Compile while it downloads where the server names the type; otherwise
  // compile the whole file.
  const { instance } =
    response.headers.get("content-type") === "application/wasm"
      ? await WebAssembly.instantiateStreaming(response, go.importObject)
      : await WebAssembly.instantiate(await response.arrayBuffer(), go.importObject);
  void go.run(instance);
  const produce = scope.aftergreenHostedBundle;
  if (typeof produce !== "function") throw new Error("unavailable");
  return produce;
}

// One request, one reply: the page stops this thread when it has the reply.
scope.onmessage = async (e) => {
  let reply: ProducerReply;
  try {
    const produce = await start();
    reply = { answer: produce(e.data.read, e.data.log) };
  } catch {
    reply = { unavailable: true };
  }
  scope.postMessage(reply);
};
