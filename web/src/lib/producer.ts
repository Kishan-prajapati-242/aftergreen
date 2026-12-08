// The hosted site's bundle producer, from the page's side. Each bundle is
// built in a thread of its own (lib/producer.worker.ts), which this module
// starts with what the site read and the log's bytes, and stops as soon as
// it answers, or when the page asks it to stop (when the page is put away):
// so no copy of the log stays in a thread the page no longer uses. Only the
// hosted build includes this module.
//
// It holds the hosted build's one Worker and its one message to it. The
// thread is this page's own: its script comes from this origin, under the
// same Content-Security-Policy, and a message to it leaves nothing outside
// the tab.

// The module's one function (main_js.go): the hosted read's JSON and the
// log's bytes in; the bundle's bytes and the summary's JSON, or a refusal's
// JSON, out.
export type ProducerAnswer = { bundle?: Uint8Array; summary?: string; refusal?: string };
export type ProducerRequest = { read: Uint8Array; log: Uint8Array };
// The thread's one reply: the module's answer, or that it could not load.
export type ProducerReply = { answer: ProducerAnswer } | { unavailable: true };
export type Produce = (read: Uint8Array, log: Uint8Array, signal?: AbortSignal) => Promise<ProducerAnswer>;

// The thread could not start, load the module, or answer.
export class ProducerUnavailable extends Error {}
// The page stopped the thread before it answered.
export class ProducerStopped extends Error {}

export const produceInThread: Produce = (read, log, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProducerStopped());
      return;
    }
    const worker = new Worker(new URL("./producer.worker.ts", import.meta.url), { type: "module" });
    const end = () => {
      worker.terminate();
      signal?.removeEventListener("abort", stop);
    };
    const stop = () => {
      end();
      reject(new ProducerStopped());
    };
    signal?.addEventListener("abort", stop, { once: true });
    worker.onmessage = (e: MessageEvent<unknown>) => {
      end();
      const reply = e.data;
      if (typeof reply === "object" && reply !== null && "answer" in reply && typeof reply.answer === "object" && reply.answer !== null) resolve(reply.answer as ProducerAnswer);
      else reject(new ProducerUnavailable());
    };
    worker.onerror = () => {
      end();
      reject(new ProducerUnavailable());
    };
    worker.onmessageerror = () => {
      end();
      reject(new ProducerUnavailable());
    };
    // Copied into the thread: the page's own bytes stay as they are.
    const request: ProducerRequest = { read, log };
    worker.postMessage(request);
  });
