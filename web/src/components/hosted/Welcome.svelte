<script lang="ts">
  // The hosted product's first page: what it does today, how it uses GitHub,
  // and what is not built yet. Everything on it is true of this build; the
  // picture is invented, and drawn as this build's bundle would treat it.
  //
  // Its motion answers the reader, then rests; nothing moves on its own. The
  // picture beside the introduction, an invented job log, folds into what a
  // bundle would keep of it once the page has scrolled a little (and back
  // when it scrolls up again), or once a mouse pointer has rested on it for
  // a moment, and leans a little toward the pointer. The cards of text rise
  // the last few pixels into place as they come into view, and a light
  // follows the pointer under them; they do not lean. With reduced motion
  // the picture shows the bundle, the cards are in place, and nothing moves.
  // The other pages, with their forms, run details and logs, have none of
  // this.
  import { onDestroy } from "svelte";
  import { account } from "../../lib/account.svelte.ts";
  import { light, magnet, motion, progress, tilt } from "../../lib/motion.svelte.ts";

  const me = $derived(account.me);

  // Whether the picture shows the bundle (1) or the log (0). A change runs
  // as a short transition (--k in the styles), so the picture never rests
  // halfway, with the rows of both on top of each other.
  let scrolled = $state(false);
  let pointed = $state(false);
  const fold = $derived(motion.still || scrolled || pointed ? 1 : 0);

  // The scroll folds the picture once the page is 80 px past where the
  // picture is wholly on screen: past the top of the page, where it starts
  // on screen; further on a phone, where it is below the introduction. It
  // unfolds once the page is back within 40 px, so a small movement there
  // does not turn it back and forth. Its slot is measured, which nothing
  // moves.
  function foldOnScroll(slot: HTMLElement) {
    return progress(slot, {
      onchange: () => {
        const r = slot.getBoundingClientRect();
        const past = scrollY - Math.max(0, r.bottom + scrollY + 24 - innerHeight);
        if (past >= 80) scrolled = true;
        else if (past < 40) scrolled = false;
      },
    });
  }
  // A card rises into place as its slot comes into view, and sinks back as
  // it leaves below: in place once its top is a third of the window up. It
  // follows the scroll directly, with no easing to run on after it.
  function rise(slot: HTMLElement) {
    return progress(slot, {
      onchange: () => {
        const top = slot.getBoundingClientRect().top;
        slot.style.setProperty("--rise", Math.min(1, Math.max(0, (innerHeight - top) / (innerHeight * 0.33))).toFixed(3));
      },
    });
  }
  // A mouse pointer folds the picture once it has rested on it for 120 ms,
  // so that one crossing it on the way elsewhere does not fold and unfold
  // it; leaving unfolds it at once.
  let pointing: ReturnType<typeof setTimeout> | undefined;
  const pointer = (on: boolean) => (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    clearTimeout(pointing);
    if (on) pointing = setTimeout(() => (pointed = true), 120);
    else pointed = false;
  };
  onDestroy(() => clearTimeout(pointing));

  // The picture's lines: invented, not from any run, and a few of the log's
  // 1,192. This build's bundle of such a log would keep its first 5 lines
  // and its last 20, which hold the failing step, and leave out the lines
  // between, none of which looks like an error here; their group's words say
  // so, as the log page does. The token becomes its rule's marker. Each group
  // is kept or left out whole.
  type Row = { n: number; text: string; kind?: "step" | "error" | "secret" };
  const PICTURE: { kept: boolean; label?: string; rows: Row[] }[] = [
    { kept: true, rows: [{ n: 1, text: "Job started on an ubuntu-24.04 runner" }] },
    {
      kept: false,
      label: "lines 6 to 1,172 · not selected",
      rows: [
        { n: 412, text: "##[group]Run npm ci", kind: "step" },
        { n: 413, text: "added 1204 packages in 9s" },
      ],
    },
    {
      kept: true,
      rows: [
        { n: 1187, text: "##[group]Run npm test", kind: "step" },
        { n: 1188, text: "  ✓ reads an empty file (3 ms)" },
        { n: 1189, text: "  ✘ shows a date in local time" },
        { n: 1190, text: "    Error: expected 09:00, got 14:00", kind: "error" },
        { n: 1191, text: "NPM_TOKEN=", kind: "secret" },
        { n: 1192, text: "##[error]Process completed with exit code 1.", kind: "error" },
      ],
    },
  ];
</script>

<div class="welcome">
  <div class="hero">
    <div class="intro">
      <p class="eyebrow">Aftergreen</p>
      <h1>Look into a failed GitHub Actions run</h1>
      <p class="lead">
        Save the address of a failed run in a public repository. Aftergreen reads the run and its jobs from GitHub, and gets the log of the failed job you choose,
        with line numbers and where it came from. For a run triggered by a push, it then makes a checked evidence bundle of the log in your browser.
      </p>
      <div class="actions">
        {#if me?.signedIn}
          <a class="btn btn-primary" href="#investigations" use:magnet>Your investigations</a>
        {:else if me?.signIn === "available"}
          <a class="btn btn-primary" href="/api/auth/login" use:magnet>Sign in with GitHub</a>
        {:else if me}
          <p class="status">Sign-in is not set up on this server yet.</p>
        {/if}
      </div>
    </div>

    <div class="picture-slot" use:foldOnScroll>
      <figure class="picture" aria-hidden="true" style:--k={fold} use:tilt={3} onpointerenter={pointer(true)} onpointerleave={pointer(false)}>
        <div class="picture-head"><span class="dot"></span><span>test (node 22) · job log</span><span class="total">1,192 lines</span></div>
        {#each PICTURE as group, g (g)}
          <div class="group" class:kept={group.kept} class:out={!group.kept}>
            {#each group.rows as row (row.n)}
              <div class="row" class:step={row.kind === "step"} class:error={row.kind === "error"}>
                <span class="n">{row.n.toLocaleString("en")}</span>
                {#if row.kind === "secret"}
                  <span class="text">{row.text}<span class="swap"><span class="secret">npm_••••••••••</span><span class="marker">[REDACTED:npm-token]</span></span></span>
                {:else}
                  <span class="text">{row.text}</span>
                {/if}
              </div>
            {/each}
            {#if group.label}<span class="left-out">{group.label}</span>{/if}
          </div>
        {/each}
        <div class="picture-foot">
          <span class="tag">bundle v2</span><span class="tag">checked twice</span><span class="digest">evidence 3f9a…c1</span>
        </div>
      </figure>
      <p class="caption">
        An invented log, shortened, and what a bundle of it would keep: its first lines, and its last ones with the failing step, the token redacted; every line
        left out is accounted for.
      </p>
    </div>
  </div>

  <div class="columns">
    <div class="slot" use:rise>
      <div class="lift">
        <section class="card" aria-labelledby="works" use:light>
          <h2 id="works">What it does</h2>
          <ol class="steps">
            <li>Sign in with GitHub.</li>
            <li>Save a failed run's address as an investigation.</li>
            <li>Read the run, the attempt and its jobs from GitHub, and choose the failed job.</li>
            <li>Get that job's log: its size, its SHA-256, and whether it arrived complete, with every line numbered.</li>
            <li>
              For a push run, make an evidence bundle of the log in your browser: the lines around the failure and at its start and end, cleaned, with secrets of
              known shapes redacted, and checked by two validators, ready to download.
            </li>
          </ol>
        </section>
      </div>
    </div>

    <div class="slot" use:rise>
      <div class="lift">
        <section class="card" aria-labelledby="access" use:light>
          <h2 id="access">How GitHub access works</h2>
          <p>
            Each read from GitHub goes through a new GitHub authorization. The server uses the token GitHub gives for that one read, then asks GitHub to revoke
            it, and the page says whether GitHub confirmed. No token is stored or sent to your browser. GitHub also gives a refresh token, which the server never
            reads or keeps. Revoking the app in your GitHub settings ends all of its tokens.
          </p>
          <p>
            A log goes from GitHub's storage, through this site's server, to your tab. The server keeps only its size, SHA-256, whether it arrived complete, the
            size the storage declared, and when. A bundle is made in your tab, and kept only there until you download it.
          </p>
        </section>
      </div>
    </div>

    <div class="slot" use:rise>
      <div class="lift">
        <section class="card" aria-labelledby="later" use:light>
          <h2 id="later">Not in this site yet</h2>
          <p>
            Choosing a passing run as a baseline, comparing the failed run with it, finding what changed in its workflow and dependency files, and finding the
            passages for a question. Aftergreen's command-line tools do these offline, from bundles of the earlier version that they make from runs they read
            themselves; none of them reads a bundle made here yet. Answering questions is not built anywhere.
          </p>
        </section>
      </div>
    </div>
  </div>
</div>

<style>
  /* --k, the picture's fold, eases from the log (0) to the bundle (1) and
     back, in a moment, when the scroll or the pointer turns it. */
  @property --k {
    syntax: "<number>";
    inherits: true;
    initial-value: 0;
  }
  .welcome {
    width: min(1080px, var(--wrap));
    margin-inline: auto;
    padding: clamp(40px, 8vw, 88px) 0 64px;
  }
  .hero {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(300px, 440px);
    gap: clamp(28px, 5vw, 64px);
    align-items: center;
  }
  .intro {
    max-width: 46rem;
  }
  h1 {
    font-size: clamp(34px, 5.4vw, 58px);
    margin: 10px 0 18px;
  }
  .lead {
    font-size: clamp(17px, 2vw, 19px);
    line-height: 1.6;
    color: var(--ink-2);
    max-width: 62ch;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    margin-top: 26px;
    min-height: 46px;
  }

  /* The picture: an opaque card of invented lines. Its slot, which nothing
     moves, is what the scroll is measured by. */
  .picture {
    --rx: 0deg;
    --ry: 0deg;
    --gx: 50%;
    --gy: 50%;
    position: relative;
    isolation: isolate;
    margin: 0;
    padding: 14px 0 12px;
    border-radius: var(--radius);
    border: 1px solid var(--rule);
    background: var(--raise);
    box-shadow: var(--shadow);
    font: 400 12.5px/1.55 var(--font-mono);
    overflow: hidden;
    transform: perspective(1000px) rotateX(var(--rx)) rotateY(var(--ry));
    transition:
      --k 0.45s var(--ease),
      transform 0.5s var(--ease),
      box-shadow 0.4s var(--ease);
  }
  /* A soft light that follows the pointer, under the text. */
  .picture::before {
    content: "";
    position: absolute;
    inset: 0;
    z-index: -1;
    background: radial-gradient(340px circle at var(--gx) var(--gy), color-mix(in oklab, var(--green) 13%, transparent), transparent 70%);
    opacity: 0;
    transition: opacity 0.4s var(--ease);
  }
  @media (hover: hover) {
    .picture:hover {
      box-shadow: var(--shadow-lift);
    }
    .picture:hover::before {
      opacity: 1;
    }
  }
  .picture-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 16px 10px;
    margin-bottom: 6px;
    border-bottom: 1px solid var(--rule-2);
    font: 560 12.5px/1.4 var(--font-ui);
    color: var(--ink-2);
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--coral);
  }
  .total {
    margin-left: auto;
    font-family: var(--font-mono);
    color: var(--ink-3);
  }
  .group {
    position: relative;
  }
  .row {
    display: grid;
    grid-template-columns: 5ch minmax(0, 1fr);
    gap: 12px;
    padding: 1px 16px 1px 13px;
    border-left: 3px solid transparent;
    white-space: pre;
    overflow: hidden;
    text-overflow: ellipsis;
    transition: background-color 0.25s var(--ease);
  }
  .row .n {
    text-align: right;
    color: var(--ink-3);
    font-variant-numeric: tabular-nums;
    transition: color 0.25s var(--ease);
  }
  .row .text {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .row.step {
    font-weight: 600;
  }
  .row.error .text {
    color: var(--coral-ink);
  }
  /* The pointer picks out a line. */
  @media (hover: hover) {
    .row:hover {
      background: color-mix(in oklab, var(--focus) 9%, transparent);
    }
    .row:hover .n {
      color: var(--ink);
    }
  }
  /* Folding: the lines left out slide away and the words that account for
     them take their place; the lines kept are marked; the secret becomes
     its redaction marker; the bundle's tags arrive. */
  .out .row {
    opacity: calc(1 - var(--k) * 1.25);
    transform: translateX(calc(var(--k) * -10px));
  }
  .left-out {
    position: absolute;
    inset: 0 16px 0 calc(5ch + 28px);
    display: flex;
    align-items: center;
    font: italic 400 12.5px/1.4 var(--font-ui);
    color: var(--ink-2);
    opacity: calc(var(--k) * 1.4 - 0.4);
    transform: translateX(calc((1 - var(--k)) * 12px));
    pointer-events: none;
  }
  .left-out::before {
    content: "";
    width: 18px;
    margin-right: 8px;
    border-top: 1px dashed var(--ink-3);
  }
  .kept .row {
    background: color-mix(in oklab, var(--green-wash) calc(var(--k) * 70%), transparent);
    border-left-color: color-mix(in oklab, var(--green) calc(var(--k) * 100%), transparent);
  }
  .swap {
    display: inline-grid;
  }
  .swap > * {
    grid-area: 1 / 1;
  }
  .secret {
    opacity: calc(1 - var(--k) * 1.5);
  }
  .marker {
    opacity: calc(var(--k) * 1.5 - 0.5);
    padding: 0 3px;
    border-radius: 4px;
    background: var(--amber-wash);
    color: var(--ink);
  }
  .picture-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    margin-top: 10px;
    padding: 10px 16px 0;
    border-top: 1px solid var(--rule-2);
    opacity: calc(var(--k) * 1.3 - 0.3);
    transform: translateY(calc((1 - var(--k)) * 6px));
  }
  .tag {
    padding: 2px 8px;
    border-radius: 5px;
    border: 1px solid color-mix(in oklab, var(--green) 50%, var(--rule));
    color: var(--green-ink);
    font: 600 12px/1.4 var(--font-ui);
  }
  .digest {
    margin-left: auto;
    color: var(--ink-2);
  }
  .caption {
    margin-top: 12px;
    font-size: 13.5px;
    line-height: 1.5;
    color: var(--ink-2);
  }

  .columns {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 18px;
    margin-top: clamp(40px, 7vw, 72px);
  }
  .slot {
    --rise: 1;
    display: grid;
  }
  .lift {
    display: grid;
    transform: translateY(calc((1 - var(--rise)) * 18px));
  }
  /* A card of text does not move under the pointer; a light follows the
     pointer under it. */
  .card {
    --gx: 50%;
    --gy: 50%;
    position: relative;
    isolation: isolate;
    padding: 22px 22px 24px;
    border-radius: var(--radius);
    border: 1px solid var(--rule-2);
    background: var(--surface);
    transition:
      box-shadow 0.4s var(--ease),
      border-color 0.3s var(--ease);
  }
  .card p + p {
    margin-top: 10px;
  }
  .card::before {
    content: "";
    position: absolute;
    inset: 0;
    z-index: -1;
    border-radius: inherit;
    background: radial-gradient(420px circle at var(--gx) var(--gy), color-mix(in oklab, var(--green) 8%, transparent), transparent 70%);
    opacity: 0;
    transition: opacity 0.4s var(--ease);
  }
  @media (hover: hover) {
    .card:hover {
      border-color: var(--rule);
      box-shadow: var(--shadow);
    }
    .card:hover::before {
      opacity: 1;
    }
  }
  h2 {
    font-size: 22px;
    margin-bottom: 12px;
  }
  .card p,
  .card li {
    font-size: 15.5px;
    line-height: 1.6;
    color: var(--ink-2);
  }
  /* The steps, numbered in pills that fill as the pointer reaches them. */
  .steps {
    margin: 0;
    padding: 0;
    list-style: none;
    counter-reset: step;
    display: grid;
    gap: 8px;
  }
  .steps li {
    counter-increment: step;
    display: grid;
    grid-template-columns: 26px minmax(0, 1fr);
    gap: 10px;
    align-items: start;
  }
  .steps li::before {
    content: counter(step);
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    margin-top: 1px;
    border-radius: 50%;
    border: 1px solid var(--rule);
    font: 600 12.5px/1 var(--font-ui);
    color: var(--ink-2);
    transition:
      background-color 0.25s var(--ease),
      color 0.25s var(--ease),
      border-color 0.25s var(--ease);
  }
  @media (hover: hover) {
    .steps li:hover::before {
      background: var(--green-ink);
      border-color: var(--green-ink);
      color: var(--raise);
    }
  }
  .status {
    color: var(--ink-2);
  }
  /* Still: the bundle shown, the cards in place, nothing leaning. */
  :global(:root[data-motion="still"]) .picture,
  :global(:root[data-motion="still"]) .lift {
    transform: none;
  }
  @media (max-width: 900px) {
    .hero,
    .columns {
      grid-template-columns: minmax(0, 1fr);
    }
    .picture-slot {
      max-width: 460px;
    }
  }
  /* Too narrow for the longest line: the rows wrap, as the log page's do,
     rather than end in an ellipsis. */
  @media (max-width: 480px) {
    .row,
    .row .text {
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      text-overflow: clip;
    }
  }
</style>
