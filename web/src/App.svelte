<script lang="ts">
  // The prototype's shell: the overview, the synthetic demo and an imported
  // view. An imported file is read in this tab and kept in memory only: it is
  // never sent, stored, put in the address or logged, and its text is only
  // ever rendered as text. Reloading the page forgets it.
  import { flushSync, tick } from "svelte";
  import Background from "./components/Background.svelte";
  import Header from "./components/Header.svelte";
  import Landing from "./components/Landing.svelte";
  import Workspace from "./components/Workspace.svelte";
  import Ask from "./components/Ask.svelte";
  import { isExample, type ExampleId } from "./lib/examples.ts";
  import { DEMO_CASES } from "./lib/demo.ts";
  import type { View } from "./lib/view.ts";
  import { IMPORT_MESSAGES, createImporter, type ImportRefusal } from "./lib/importer.ts";
  import { sha256Hex } from "./lib/digest.ts";
  import { motion } from "./lib/motion.svelte.ts";
  import { announce, status } from "./lib/announce.svelte.ts";

  type Route = { kind: "landing" } | { kind: "demo"; caseIndex: number; viewIndex: number } | { kind: "imported" } | { kind: "ask"; example: ExampleId | null };

  // The address names only a public demo case or example, "view" for
  // whatever is open in this tab, or "ask" for the new-question page; never
  // anything from a file, and never a question.
  function parse(hash: string): Route {
    const m = /^#demo\/(case-[a-z])\/([1-9])$/.exec(hash);
    if (m) {
      const caseIndex = DEMO_CASES.findIndex((c) => c.id === m[1]);
      const viewIndex = Number(m[2]) - 1;
      if (caseIndex >= 0 && DEMO_CASES[caseIndex].views[viewIndex]) return { kind: "demo", caseIndex, viewIndex };
    }
    if (hash === "#view") return { kind: "imported" };
    if (hash === "#ask") return { kind: "ask", example: null };
    const a = /^#ask\/(case-[a-z])$/.exec(hash);
    if (a && isExample(a[1])) return { kind: "ask", example: a[1] };
    return { kind: "landing" };
  }

  const forgotten = "An opened view is not kept. Open the file again to see it.";

  // Loaded at #view: nothing is kept across a reload, so the overview shows
  // and says so, and the address stays as it is (see the hashchange below).
  const first = parse(location.hash);
  let route = $state<Route>(first.kind === "imported" ? { kind: "landing" } : first);
  let imported = $state<{ view: View; sha256: string | null; bytes: number } | null>(null);
  let notice = $state<{ text: string; pointer: string } | null>(first.kind === "imported" ? { text: forgotten, pointer: "" } : null);
  let dragging = $state(false);
  let picker: HTMLInputElement;

  type Transition = { ready: Promise<void>; finished: Promise<void>; updateCallbackDone: Promise<void> };
  let main: HTMLElement;

  // Focus stays where it is, unless a change removed the focused control: the
  // workspace's Overview or Close, the overview's demo button, or a view
  // replaced by another file. Then it goes to the main region, which can take
  // focus only for that moment, so that a click on plain text never moves
  // focus to it.
  function focusMain() {
    main.setAttribute("tabindex", "-1");
    main.focus({ preventScroll: true });
    main.addEventListener("blur", () => main.removeAttribute("tabindex"), { once: true });
  }
  function recoverFrom(had: Element | null) {
    if (had && had !== document.body && !had.isConnected && (!document.activeElement || document.activeElement === document.body)) focusMain();
  }

  function show(next: Route) {
    const had = document.activeElement;
    const recover = () => recoverFrom(had);
    const go = () => {
      route = next;
      scrollTo(0, 0);
    };
    // Back to the overview: say so. A workspace says its own view when it
    // opens.
    if (next.kind === "landing") announce("Overview.");
    const doc = document as Document & { startViewTransition?: (cb: () => void) => Transition };
    if (!doc.startViewTransition || motion.still) {
      go();
      tick().then(recover);
      return;
    }
    // A transition that a newer one replaces rejects its promises; that is
    // expected, not an error.
    const t = doc.startViewTransition(() => flushSync(go));
    for (const p of [t.ready, t.finished]) p.catch(() => {});
    t.updateCallbackDone.then(recover, () => {});
  }

  // Every change of view goes through the address, and so through one
  // hashchange. When the address is already there (a stale #view showing the
  // overview, below), the view is shown directly.
  function navigate(hash: string) {
    if (location.hash.replace(/^#/, "") === hash) {
      const next = parse(location.hash);
      if (JSON.stringify(next) !== JSON.stringify(route)) show(next);
      return;
    }
    location.hash = hash;
  }

  function refuse(code: ImportRefusal, pointer = "") {
    // A refused file changes nothing: say so when a view is already open.
    const unchanged = route.kind === "imported" && imported ? " The view already open is unchanged." : "";
    notice = { text: IMPORT_MESSAGES[code] + unchanged, pointer };
  }

  // Only the latest open may change the view or the notice (lib/importer.ts).
  // Closing the view, or going to any other view, supersedes an open that is
  // still reading or hashing: that work finishes, and its result is dropped.
  const importer = createImporter({
    opened: (r) => {
      const had = document.activeElement;
      notice = null;
      imported = r;
      navigate("view");
      tick().then(() => recoverFrom(had));
    },
    refused: (code, pointer) => refuse(code, pointer),
    digest: sha256Hex,
  });

  $effect(() => {
    const on = () => {
      const next = parse(location.hash);
      if (next.kind !== "imported") {
        importer.cancel();
        // The "not kept" notice is about the #view entry just left.
        if (notice?.text === forgotten) notice = null;
      }
      // A #view entry reached by Back or Forward after the view was closed
      // holds nothing: show the overview and say so. The address is left
      // alone, since moving it would add an entry that Back returns to every
      // time.
      if (next.kind === "imported" && !imported) {
        notice = { text: forgotten, pointer: "" };
        if (route.kind !== "landing") show({ kind: "landing" });
        return;
      }
      if (JSON.stringify(next) !== JSON.stringify(route)) show(next);
    };
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  });

  function open(file: File | undefined) {
    if (!file) return;
    notice = null;
    importer.open(file);
  }

  function choose() {
    picker.value = "";
    picker.click();
  }

  // Closing forgets the view: its result, any notice about it, and the file
  // the picker still holds.
  function close() {
    const had = document.activeElement;
    importer.cancel();
    notice = null;
    imported = null;
    picker.value = "";
    navigate("");
    tick().then(() => recoverFrom(had));
  }

  function section(id: string) {
    document.getElementById(id)?.scrollIntoView({ behavior: motion.still ? "auto" : "smooth", block: "start" });
  }

  // Dropping a file anywhere opens it, except on the new-question page, which
  // takes each file through its own button: there a dropped file is not read,
  // and the page and its files stay as they are.
  let depth = 0;
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  function dragenter(e: DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (route.kind === "ask") return;
    depth++;
    dragging = true;
  }
  function dragleave(e: DragEvent) {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) dragging = false;
  }
  function dragover(e: DragEvent) {
    if (hasFiles(e)) e.preventDefault();
  }
  function drop(e: DragEvent) {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    dragging = false;
    if (route.kind === "ask") {
      notice = { text: "On this page, choose each file with its own button. The dropped file was not read.", pointer: "" };
      return;
    }
    open(e.dataTransfer?.files[0]);
  }

  // The picker forgets the chosen file at once (the File stays readable), so
  // that the browser has no chosen path to keep in its saved page state.
  function picked() {
    const file = picker.files?.[0];
    picker.value = "";
    open(file);
  }

  const demoView = $derived(route.kind === "demo" ? DEMO_CASES[route.caseIndex].views[route.viewIndex] : null);
</script>

<svelte:window ondragenter={dragenter} ondragleave={dragleave} ondragover={dragover} ondrop={drop} />

<Background calm={route.kind !== "landing"} />
<Header landing={route.kind === "landing"} onhome={() => navigate("")} onopen={choose} onsection={section} />

<input bind:this={picker} class="visually-hidden" type="file" accept=".json,application/json" autocomplete="off" tabindex="-1" aria-hidden="true" onchange={picked} />

<main bind:this={main}>
  {#if route.kind === "demo" && demoView}
    <Workspace view={demoView} kind="demo" demo={{ caseIndex: route.caseIndex, viewIndex: route.viewIndex }} onnavigate={navigate} onclose={close} />
  {:else if route.kind === "imported" && imported}
    <!-- If a view that passed the shape check still fails to render, show a
         fixed message: no error text, which could hold the file's content. -->
    {#key imported}
      <svelte:boundary onerror={() => {}}>
        <Workspace view={imported.view} kind="imported" file={{ sha256: imported.sha256, bytes: imported.bytes }} onnavigate={navigate} onclose={close} />
        {#snippet failed()}
          <div class="failed wrap" role="alert">
            <p>This view could not be shown. It may use the contract in a way this prototype does not support.</p>
            <button class="btn btn-quiet" onclick={close}>Close it</button>
          </div>
        {/snippet}
      </svelte:boundary>
    {/key}
  {:else if route.kind === "ask"}
    <Ask example={route.example} onhome={() => navigate("")} />
  {:else}
    <Landing onopendemo={() => navigate("demo/case-a/1")} onopen={choose} />
  {/if}
</main>

{#if dragging}
  <div class="drop" aria-hidden="true">
    <div><strong>Drop a retrieval view</strong><span>This page reads it in this tab; its code does not upload it.</span></div>
  </div>
{/if}

<!-- Changes of view and of the cards shown, said without moving focus. -->
<div class="visually-hidden" role="status">{status.text}</div>

<div class="notice-area" aria-live="polite">
  {#if notice}
    <div class="notice" role="status">
      <p>{notice.text}{#if notice.pointer}<span class="at">at <code>{notice.pointer}</code></span>{/if}</p>
      <button onclick={() => (notice = null)} aria-label="Dismiss">✕</button>
    </div>
  {/if}
</div>

<style>
  /* main takes focus only when the focused control was removed (focusMain);
     it is a place to start from, not a control, so it draws no ring. */
  main {
    position: relative;
    z-index: 1;
  }
  main:focus {
    outline: none;
  }
  .failed {
    padding: 140px 0 80px;
    display: grid;
    gap: 16px;
    justify-items: start;
  }
  .drop {
    position: fixed;
    inset: 12px;
    z-index: 50;
    display: grid;
    place-items: center;
    border: 2px dashed var(--green);
    border-radius: calc(var(--radius) * 1.6);
    background: color-mix(in oklab, var(--bg) 82%, transparent);
    backdrop-filter: blur(6px);
  }
  .drop div {
    display: grid;
    gap: 6px;
    text-align: center;
  }
  .drop strong {
    font: 600 32px/1.1 var(--font-display);
  }
  .drop span {
    color: var(--ink-2);
  }
  .notice-area {
    position: fixed;
    left: 50%;
    bottom: 22px;
    transform: translateX(-50%);
    z-index: 60;
    width: min(560px, calc(100vw - 32px));
  }
  .notice {
    display: flex;
    gap: 12px;
    align-items: flex-start;
    padding: 14px 16px;
    border-radius: var(--radius);
    background: var(--raise);
    border: 1px solid color-mix(in oklab, var(--amber) 45%, var(--rule));
    box-shadow: var(--shadow-lift);
    font-size: 14.5px;
  }
  .notice p {
    flex: 1;
  }
  .at {
    display: block;
    margin-top: 4px;
    font-size: 12.5px;
    color: var(--ink-3);
  }
  .notice button {
    border: 0;
    background: none;
    color: var(--ink-3);
    padding: 2px 4px;
  }
</style>
