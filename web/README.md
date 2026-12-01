# Aftergreen web prototype

A local, interactive prototype of the investigation workspace. It opens with a synthetic demo and can open a retrieval view you saved ([contracts/retrieval-v0.md](../contracts/retrieval-v0.md)). It shows the ranked evidence, original-line citations, coverage gaps, and filters by source and side.

What it is not:

- **No retrieval in the browser.** The retriever runs in Go (`aftergreen-retrieve`). This page shows views that the retriever already made. It does not rank, and it cannot answer a new question.
- **No diagnosis.** A score is BM25 retrieval relevance, not a probability or a cause.
- **No verification.** An imported view is marked unverified: this page checks only the file's shape. Only `aftergreen-retrieve -check VIEW FAILED BASELINE SUPPLEMENT` checks a view against its inputs.
- **No server, storage or network for imported content.** A file you open is read in the tab and kept in memory.
  - It is never uploaded, stored in the browser, put in the address or logged, and its text is rendered only as text. Reloading forgets it.
  - The page loads only its own files. The dev server's console forwarding is turned off (`forwardConsole: false`), so it never copies the page's console to its own log.

## Run it

From the repository root, with Node 22.18 or later:

```sh
cd web
npm ci --ignore-scripts
npm run dev
```

Open <http://127.0.0.1:5173/>. `npm ci` downloads the pinned packages in `package-lock.json` from the npm registry once, and `--ignore-scripts` runs no package install script. Later starts need only `npm run dev`.

To serve the production build instead, with its Content-Security-Policy (`connect-src 'none'`, nothing from another origin):

```sh
npm run build
npm run preview
```

Then open <http://127.0.0.1:4173/>.

## Checks

```sh
npm test          # the view reader, file opening, the coverage map, line segments, and a source guard (Node's test runner)
npm run check     # svelte-check: types and accessibility warnings
(cd ../collector && GOTOOLCHAIN=local go test ./retrieve -run 'TestDemo')
```

- `src/lib/importer.test.ts`: opening files, with each read and hash settled by hand in a chosen order. An earlier file never replaces a later one or raises a notice after it, closing the view stops a file still being read or hashed, and a file that cannot be read is refused rather than thrown.
- `src/lib/coverage.test.ts`: the coverage map's parts. Every listed card that holds lines is mapped once, in line order, and each gap is described by its lines, size and reason.
- `src/lib/view.test.ts`:
  - every demo view reads;
  - malformed and forged views are refused with a fixed code and a pointer that repeats no content. These include repeated or unordered words, reasons the contracts do not define, gaps larger than the lines before a card, and control characters in lines;
  - markup in a line stays text.
- `src/lib/guard.test.ts` fails if the source uses:
  - browser storage, network APIs (fetch, XMLHttpRequest, WebSocket, beacons, workers, messaging and the like), or HTML rendering. It cannot see a request made by markup, such as an image source; the production build's Content-Security-Policy allows only the page's own files;
  - `console` or history state;
  - evaluator files;
  - live evidence, by its shape: a path into `imports/live`, or a long number or hex digest like a run ID, job ID or hash. The guard names no live identifier itself.
- The Go tests build the demo views and check each with `Check`. They fail:
  - if a stored view differs from the retriever's output;
  - if a demo question is an evaluation question;
  - if a diagnosis name appears in a demo view, or an evaluation question, label note or diagnosis name of 12 characters or more appears whole in a demo view or in the prototype's source. They cannot catch a paraphrase or a shorter phrase.

## The synthetic demo

`src/lib/demo/views/` holds nine views. The Go retriever built them from the synthetic inputs in `eval/retrieval/inputs/`, for questions written for the demo (`collector/retrieve/demo_test.go`), and checked each one.

- No relevance label, label note or diagnosis name is shipped, and each case's description says only what its views show.
- The demo uses the evaluation's synthetic cases, and several of its questions are close in meaning to evaluation questions. So it says nothing about accuracy.

To rebuild the views after a change to the retriever:

```sh
(cd collector && GOTOOLCHAIN=local go test ./retrieve -run TestDemoViews -update-demo)
```

The demo shows real lexical behaviour, including misses: for "Which TypeScript errors were reported?", the manifest and lockfile entries that contain "typescript" rank above the compiler errors, whose codes do not share that word.

## Open a saved view

Make a view with the Go command, then choose "Open a saved view", or drop the file on the page:

```sh
(cd collector && go run ./cmd/aftergreen-retrieve -q "QUESTION" -out ../imports/retrieval/NAME.json FAILED_BUNDLE BASELINE SUPPLEMENT)
```

- **Shape check:** the page checks the file against the contract's shape and bounds (`src/lib/view.ts`), up to 4 MiB. Anything else is refused with a fixed message. The message never repeats the file's content.
- **Digest:** it shows the file's SHA-256, computed in the tab, where the browser offers a digest (a secure context, such as `127.0.0.1`); otherwise it says that none was computed. Compare it with the `view.sha256` in the command's summary.
- **Verification:** it stays marked unverified, because the browser cannot run the Go check.
- **Overlapping opens:** reading and hashing take time. Only the latest file opened can change the view or the notice (`src/lib/importer.ts`). Closing the view, or going to another view, supersedes a file still being read or hashed: that work finishes, and its result is dropped. Closing also clears any notice about the view and the file the picker held.

## Motion, themes and layout

- **Scroll effects** are tied to scroll position, not direction, so scrolling back up plays them backwards. One `requestAnimationFrame` reads every tracked section, then writes (`src/lib/motion.svelte.ts`).
- **The background** is a 2D canvas, `src/components/Background.svelte`:
  - rows of log-like segments, with matched segments that turn from coral toward green as the overview is read;
  - the pointer as a lens.
  - It draws at most about 60 frames a second, caps the device-pixel ratio at 2, and stops while the tab is hidden.
  - In the workspace, where you read, it is drawn once and stays still.
- **Pause:** the header's pause button, on every screen size, stops all motion for the tab: the background, the scroll story and the hover effects. It is disabled when the system already reduces motion. The page keeps your place when motion stops or starts. The scroll story changes length then, so it is shown from its top.
- **Hover:** buttons move a few pixels toward the pointer, the hero stack tilts, and cards lift and highlight their place in the coverage map, which stays in view in the left panel. Hover effects apply only on devices that can hover.
- **The coverage map** draws each source's ruler to scale over the lines the view describes for that source, from its first listed card or gap to its last. So a one-line card is thin beside a long gap, but fills a ruler that holds nothing else. A part under 0.8% of the ruler is widened to that, to stay visible. The ruler is only a drawing. Under it, the same parts are listed in line order: a button for each card, at least 30 px tall, that goes to it, and each gap's lines, size and reason as text.
- **Keyboard:** the cases and questions are links. Tab moves between them, and following one keeps focus on it. The arrow keys move between the side choices, a radio group. A card button in the map moves focus to its card, and Escape there returns to the button. When a change removes the focused control (Overview, Close, the demo button), focus goes to the main region instead of the page. Focus on every control is always visible.
- **Screen readers:** a change of view, or of the cards that the filters show, is said in a polite status region, without moving focus.
- **Theme:** it follows the system until you choose. The choice lasts for the tab only; nothing is stored. Where the browser supports view transitions, a theme change spreads as a circle from the toggle; a change of page cross-fades. The two themes share their hues: the dark one reverses the light one's paper and ink, with lifted surfaces and softer accents.
- **Reduced motion** (`prefers-reduced-motion: reduce`), or paused motion:
  - the background is drawn once and does not move, even when you scroll;
  - the scroll story is not pinned, and every section is shown settled;
  - transitions are cut to a millisecond.
- **Layouts:** from phone width (390 px) to wide desktop. On a phone, the workspace folds its map and filters and the view's facts, and its questions scroll sideways in one row, so the cards start sooner.

## Stack

Svelte 5 with runes, Vite 8 and TypeScript, without SvelteKit, because nothing here needs a server. Svelte compiles components to direct DOM updates, and its transitions and `animate:flip` drive the motion without an animation library. It keeps the interface apart from a future API behind the shared JSON contract (the retrieval view). Fonts are self-hosted from `@fontsource` packages (Fraunces, IBM Plex Sans, IBM Plex Mono; SIL Open Font License). Every version is pinned, and `package-lock.json` is kept.
