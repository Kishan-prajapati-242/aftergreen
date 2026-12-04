# Aftergreen web prototype

An interactive prototype of the investigation workspace. It is live at <https://kishan-prajapati-242.github.io/aftergreen/> ([GitHub Pages](#github-pages)), and it also runs on your computer. It opens with a synthetic demo, can open a retrieval view you saved (contract [v0](../contracts/retrieval-v0.md) or [v1](../contracts/retrieval-v1.md)), and can rank a new question in the tab. It shows the ranked evidence, original-line citations, coverage gaps, and filters by source and side.

What it is not:

- **No answers.** A new question is ranked in the tab by the Go retriever itself, compiled to WebAssembly: the code of `aftergreen-retrieve`, with its checks and bounds. It lists cited passages; it does not answer the question.
- **No diagnosis.** A score is BM25 retrieval relevance, not a probability or a cause.
- **No verification of saved views.** An imported view is marked unverified: this page checks only the file's shape. Only `aftergreen-retrieve -check VIEW FAILED BASELINE SUPPLEMENT` checks a view against its inputs. A view ranked in the tab follows from the three files by construction, but what the files say, such as their evidence class, is their producers' claim.
- **This page's code sends and stores nothing of your files or questions.** It keeps a file you open or rank, and a question you type, in the tab's memory, and its code sends them to no server.
  - This page does not upload them, store them in the browser, put them in the address or log them, and it renders their text only as text.
  - Each file picker is cleared as soon as it hands over its file, so the page holds no chosen path for the browser to save with its state; in scratch runs, Chrome wrote an uncleared picker's path to its session files. The operating system's file dialog may still remember the folder. The question box has spellcheck and autocomplete off; in one run of the browser test with autocomplete left on, Chrome wrote a typed question to its session files and its autofill database. A view of your own evidence is marked not to be translated, since page translation sends the text to a service.
  - Reloading forgets them. The new-question page also clears them on Forget, when you leave it, and before the browser keeps the page for Back and Forward. Copies stay in the retriever's memory until it reuses that memory or the tab is closed; the page's code sends them nowhere. Extensions, the browser's own services, crash reports and the operating system are outside the page's control, and nothing here promises what they do; in the browser test's network log, Chrome itself tried to query Google's autofill service about the page's forms.
  - The page loads only its own files: its code, fonts, the synthetic example, and the WebAssembly file, on the first question. The dev server's console forwarding is turned off (`forwardConsole: false`), so it never copies the page's console to its own log.
  - Whoever serves the page sees which of its files a browser fetches, and when: the retriever and its WebAssembly file on the first question, the synthetic example when it is chosen, and a font file when text on screen, a typed question or a file's lines included, needs another alphabet (each font is split into files by alphabet), or a weight or style not shown before. No request carries a file or a question. GitHub Pages also logs and stores each visitor's IP address, as [its documentation](https://docs.github.com/en/pages/getting-started-with-github-pages/about-github-pages#data-collection) says.

## Run it

From the repository root, with Node 22.18 or later and Go 1.27.3 (the version `collector/go.mod` names). `npm run dev`, `build` and `test` first compile the retriever to WebAssembly (`scripts/build-wasm.mjs`), into the ignored `web/wasm/`, with Go's own `wasm_exec.js` beside it:

```sh
cd web
npm ci --ignore-scripts
npm run dev
```

Open <http://127.0.0.1:5173/>. `npm ci` downloads the pinned packages in `package-lock.json` from the npm registry once, and `--ignore-scripts` runs no package install script. Later starts need only `npm run dev`.

To serve the production build instead, with its Content-Security-Policy: nothing from another origin, and two permissions for the retriever, `'wasm-unsafe-eval'` to compile WebAssembly (not to run `eval`) and `connect-src 'self'` (before it, `'none'`) to fetch its own file:

```sh
npm run build
npm run preview
```

Then open <http://127.0.0.1:4173/aftergreen/>. The build and its preview use the base `/aftergreen/`, the path of the GitHub Pages project site; the dev server stays at `/`.

## Checks

```sh
npm test          # the view reader, file opening, the coverage map, line segments, a source guard, and the WebAssembly retriever against Go (Node's test runner)
npm run check     # svelte-check: types and accessibility warnings
npm run test:browser  # builds, then runs the new-question page in a local headless Chrome
npm run check:pages   # after a build: the checks the Pages workflow makes on dist before it uploads it
(cd ../collector && GOTOOLCHAIN=local go test ./retrieve ./cmd/aftergreen-wasm)
```

- `scripts/ask-browser.test.mjs` (`npm run test:browser`): the production build in headless Chrome, at desktop and phone widths, with the synthetic example only. It serves `dist` on 127.0.0.1 itself, under `/aftergreen/` as GitHub Pages serves the project site (a redirect from `/aftergreen`, nothing outside the base, as [observed](#github-pages) on the live site), and drives Chrome through its DevTools pipe, with a throwaway profile in which no host name but 127.0.0.1 resolves; nothing is installed. Set `CHROME` if Chrome is not found.
  - A question edited while its ranking loads the retriever (the WebAssembly file held back, or failing) or waits to start, or after its cards are shown, must leave none of the old ranking's cards, status or refusal. A refusal of an example that could not be loaded stays. The files stay chosen, and the edited question is ranked.
  - A question that the example's files share only common words with, such as "what was the project goal?", must be said to, in the status region and before its cards, which stay listed and are each marked "only common words". A question that shares other words must get no such notice, and one that shares no word must be told that this does not mean it has no answer.
  - Every request DevTools reports in the run must be a GET of one of the page's own files, with no query or body. After each width's checks there must be no console output, nothing in local or session storage, cookies, caches or IndexedDB, and none of the questions it searches for in the address, title or history; the failure checks allow only the network errors of the loads they fail.
  - Once Chrome has closed itself, none of the typed questions the test searches for may be in its profile's files, as typed, in UTF-16 or percent-encoded, and the search must find the page's address in Chrome's session files. The search reads files as stored, so it cannot see text that Chrome keeps encrypted or compressed.
  - The question box must keep spellcheck off and autocomplete off (on the box and its form), inside `translate="no"`.
  - Under the base, at each width: the landing page must show through the redirect, with its favicon and its three fonts from under `/aftergreen/`; a demo route and the new-question route must load directly, through the redirect, and again after a reload, which forgets the question; the retriever must rank when its file is served without the WebAssembly type too; every page response must be 200, nothing may break the Content-Security-Policy, and nothing may be wider than the screen. Typing "Łódź" must fetch a font file for that alphabet, and an ASCII question none: what a host can see.
  - It chooses no file, so it does not cover the files' path through the page; the sentinel runs below do.
  - One run with Chrome's network log (Chrome 158, through a scratch wrapper that is not in the repository) showed Chrome itself trying to reach Google services: autofill queries about the page's forms, sign-in, network time and updates. None resolved, and every byte in that log went to the test's server. The log does not cover Chrome's other processes or the operating system, and the rule does not stop a connection made to an IP address.

- `src/lib/importer.test.ts`: opening files, with each read and hash settled by hand in a chosen order. An earlier file never replaces a later one or raises a notice after it, closing the view stops a file still being read or hashed, and a file that cannot be read is refused rather than thrown.
- `src/lib/wasm.test.ts`: the WebAssembly build, run in Node (Chrome's engine), against the Go retriever run natively.
  - It must reproduce the nine demo views byte for byte, and the v0 view of every question in `src/lib/examples/agreement.json` by SHA-256; through the page's own path, which asks for v1, it must give the v1 view of each by `agreement-v1.json`'s SHA-256 and count. The 177 questions include a cut at k, 512 bytes, 64 words, repeated words, capitals, letters outside ASCII and the Basic Multilingual Plane, letters new in Unicode 17, and 9 that share no word.
  - Mismatched files, swapped files, a file past its limit and bad questions get fixed refusals, and a question with no shared word gets a view with no card.
  - A 48 MiB input and an 8 MiB question are refused without growing the module's memory, and the module calls no network API while it ranks.
  - Four arguments still mean v0. A fifth that names neither version, is not bytes, or is 48 MiB long is refused, and is not copied into the module.
- `src/lib/ask.test.ts`: refusals keep only code-shaped details, and every refusal code in the Go sources has a fixed message. Missing files, no question, and a question over 512 bytes or with a lone surrogate are refused before the retriever is asked. A file is read only to one byte past its limit. The page asks the module for v1 and refuses a view of another version.
- `src/lib/coverage.test.ts`: the coverage map's parts. Every listed card that holds lines is mapped once, in line order, and each gap is described by its lines, size and reason.
- `src/lib/view.test.ts`:
  - every demo view reads;
  - malformed and forged views are refused with a fixed code and a pointer that repeats no content. These include repeated or unordered words, reasons the contracts do not define, gaps larger than the lines before a card, and control characters in lines;
  - markup in a line stays text;
  - a v1 view reads with its own members and statements; a v1 view whose function words are not the question's, or whose `content_matched` contradicts its cards, and a v0 view with v1's members or statements, are refused.
- `src/lib/matching.test.ts` (`src/lib/matching.ts`, what the page says about a view's matches): a v0 view is never marked; a v1 view marks each card that shares only function words, in its place; and the states for only common words, for other words only below the listed cards, for no match and for no passage.
- `src/lib/guard.test.ts` fails if the source uses:
  - browser storage, network APIs (XMLHttpRequest, WebSocket, WebRTC, beacons, workers, messaging and the like), a fetch anywhere but `src/lib/retriever.ts` (whose one fetch is the WebAssembly file), or HTML rendering. It cannot see a request made by markup, such as an image source; the production build's Content-Security-Policy allows only the page's own origin;
  - `console`, history state, the page's title, or an address set anywhere but the router;
  - evaluator files;
  - live evidence, by its shape: a path into `imports/live`, or a long number or hex digest like a run ID, job ID or hash. The guard names no live identifier itself.
- The guard scans `src/` and `index.html`, not tests, the demo views or the example's input files. It also checks the policy the build writes into the page, the question box and file pickers (no spellcheck, autocomplete or kept path), no translation of private views, and that `web/wasm/wasm_exec.js` is Go's own, with no network API and only known console calls.
- The guard reads source text only. Browser runs with sentinel file names, file contents and questions (scratch scripts, not in the repository) found every request DevTools reported a GET of the page's own files, and no sentinel in any such request, storage, the address or the console.
- The Go tests build the demo views and check each with `Check`. They fail:
  - if a stored view differs from the retriever's output;
  - if a demo question is an evaluation question;
  - if a diagnosis name appears in a demo view, or an evaluation question, label note or diagnosis name of 12 characters or more appears whole in a demo view or in the prototype's source. They cannot catch a paraphrase or a shorter phrase.

## GitHub Pages

`.github/workflows/pages.yml` builds this page and deploys it as the repository's GitHub Pages project site, <https://kishan-prajapati-242.github.io/aftergreen/>. Its first run, [47251252065](https://github.com/Kishan-prajapati-242/aftergreen/actions/runs/47251252065), deployed commit `26e1ca0` on 2026-12-04 once the owner, as the environment's required reviewer, had approved it. That run's artifact was byte for byte the build tested locally, and the 49 files the site serves have the artifact's SHA-256.

- **When it runs:** only when a person starts it (`workflow_dispatch`); committing or pushing the file starts nothing. It uses a standard GitHub-hosted runner (`ubuntu-24.04`), which is free in public repositories, and only the workflow's own token: the build job may read the repository's contents, and the deploy job may write Pages and ask for an OIDC token, which GitHub's deployment needs. Each action is pinned to the commit of its release tag.
- **The build:** Go exactly as `collector/go.mod` names it (a step fails otherwise), Node.js 22.23.5, `npm ci --ignore-scripts --no-audit --no-fund` from `package-lock.json`, and `npm run build` with `GOTOOLCHAIN=local` and `GOPROXY=off`, which compiles the retriever with that Go installation and copies its `wasm_exec.js` (`scripts/build-wasm.mjs`).
- **The artifact:** `scripts/check-pages.mjs` lists every file in `dist` with its size and SHA-256, and fails on anything that should not be published; its rules are at the top of the script. Then `dist` alone is uploaded.
- **Set up once** (done on 2026-12-04): the repository's Pages source is "GitHub Actions" (Settings, Pages), not "Deploy from a branch", which would publish the repository's own files, and no suggested workflow was added; the `github-pages` environment lets only `main` deploy and has the owner as its required reviewer, so the deploy job waits for approval (GitHub Free allows environments in public repositories). As GitHub's default, repository administrators may bypass that rule.
- **To deploy a new commit, a person:**
  1. runs the workflow from `main` (Actions, Pages, "Run workflow");
  2. before approving the deploy job, tests the same commit locally (`npm test`, then `npm run test:browser`, which builds `dist`), runs `npm run check:pages`, and compares its file list and SHA-256 values with those that the "Check the artifact" step printed. If they differ, the files to be deployed are not the tested ones: reject the deployment, or download the run's `github-pages` artifact (a zip holding `artifact.tar`), unpack that tar into an emptied `web/dist`, and approve only if `node --test scripts/ask-browser.test.mjs` and `npm run check:pages` pass on it. On the first run they did not differ. The artifact expires after a day, so a later approval fails; reject or cancel a run that will not be approved before starting another, since a new run waits behind it;
  3. after the deploy, checks the site: `curl -sI https://kishan-prajapati-242.github.io/aftergreen` (a 301 to `/aftergreen/` is expected) and the same for its `.wasm` file (its type and caching), the page in a browser, and each served file's SHA-256 against the list; a site found wrong can be unpublished ("Unpublish site", next to the "Your site is live at" message);
  4. if the change alters what the page does or says, updates this file and README.md.
- **Stop rather than pay:** the $0 basis is a public repository and a standard runner. If any step asks for a plan, a payment method, a budget or a personal access token, stop; `npm run build` and `npm run preview` still serve the page locally.
- **Limits of a project site:**
  - GitHub Pages sends no header that this page chooses, so its Content-Security-Policy is a `<meta>` element, and what only a header can set, such as `frame-ancestors`, is not set.
  - Everything published at `kishan-prajapati-242.github.io`, a user site and every project site, is one origin. The policy's `'self'` admits all of it, and a page there can open or frame this one and read it, or, from the root, install a service worker that controls it.
  - GitHub logs and stores visitors' IP addresses, and sees which of the page's files are fetched ([above](#aftergreen-web-prototype)).
  - The build is tied to `/aftergreen/`: a renamed repository or a custom domain needs another base.
  - After a redeploy, a tab opened before it may ask for a lazy file that no longer exists; the page then says that the retriever or the example could not be loaded.
- **Observed on the live site** (2026-12-04, with curl and headless Chrome 158):
  - `/aftergreen` answers with a 301 to `/aftergreen/`, plain HTTP with a 301 to HTTPS, and the origin's root and `/favicon.svg` answer 404 (no other site shares the origin today).
  - Each of the 49 files comes with its type (the `.wasm` file as `application/wasm`, gzip-encoded when the browser accepts it: 2,205,495 bytes over the network for 7,775,700) and `cache-control: max-age=600`, and none with a Content-Security-Policy header, so the page's `<meta>` policy is the one in force.
  - At 1280 and 390 px wide: the landing page with its favicon and three fonts; `#ask/case-a` and `#demo/case-b/2` loaded directly and after a reload; a ranking of the example (8 cards); every request a GET of the site's own files; nothing stored; no policy violation, console message or page error. At 1280 px, the example's three files chosen through the file pickers gave the same 8 cards, and the four steps of README.md's "Try it", followed in one tab, gave the results it states.
  - Not tested: other browsers, real phones and screen readers.

## The synthetic demo

`src/lib/demo/views/` holds nine views. The Go retriever built them from the synthetic inputs in `eval/retrieval/inputs/`, for questions written for the demo (`collector/retrieve/demo_test.go`), and checked each one.

- No relevance label, label note or diagnosis name is shipped, and each case's description says only what its views show.
- The demo uses the evaluation's synthetic cases, and several of its questions are close in meaning to evaluation questions. So it says nothing about accuracy.

To rebuild the views, and the agreement set the WebAssembly test replays, after a change to the retriever:

```sh
(cd collector && GOTOOLCHAIN=local go test ./retrieve -run 'TestDemoViews|TestWasmAgreement' -update-demo)
(cd collector && GOTOOLCHAIN=local go test ./retrieve -run TestWasmAgreementV1 -update-agreement-v1)
```

The first rewrites the v0 views and digests, the second only the v1 digests (`agreement-v1.json`), so a change to v1 cannot rewrite a v0 file.

The demo shows real lexical behaviour, including misses: for "Which TypeScript errors were reported?", the manifest and lockfile entries that contain "typescript" rank above the compiler errors, whose codes do not share that word.

## Ask a new question

Choose "Ask a new question" (`#ask`). Choose the synthetic example, or your own three files: a failed bundle v1, the baseline success artifact captured for it, and a source context supplement made from both. Type a question and rank it. Change the question and rank again as often as you like.

- **Editing the question** clears the cards and the status, and drops a ranking still loading the retriever or waiting to start, so the page does not show one question's cards under another. It clears a refusal too, except one saying that a file or the example could not be read, which stays until the files change or Rank is pressed. The files stay chosen, and Rank ranks the edited question.
- **The same retriever:** `collector/cmd/aftergreen-wasm` is `retrieve.BuildV1` (and `retrieve.Build`, for v0) compiled to WebAssembly; the page asks for a v1 view ([contract v1](../contracts/retrieval-v1.md)). It validates the three files, checks that the baseline names this failed job (its repository, run, attempt, job and start time) and that the supplement checks against both, then ranks. A file is bound to the others by what it states; that is not proof of where it came from.
- **Refusals:** files that do not belong together, an invalid file, a file past its limit (128 KiB for the bundle and the baseline, 2 MiB for the supplement), and a question with no word to rank by, a control character, more than 64 words or more than 512 bytes get a fixed message and the retriever's codes, never the files' text or the question. Missing files and a question over the limit are refused before the retriever is fetched.
- **No match:** when no passage shares a word with the question, the page says so, lists no card, and says that this does not mean the question has no answer.
- **Only common words:** a v1 view also names the question's function words, from a fixed list of 206 English words of closed classes such as "the", "what" and "with". It counts the matched passages that share any other of the question's words.
  - When some passage matched and that count is 0, no passage of these files shares more than common words with the question. The page says so before the cards, with the words the listed cards share.
  - The cards stay listed, in their order, each marked "only common words". The page adds that this is not evidence that they bear on the question, and that it does not mean the question has no answer. Among other cards, one that shares only function words is marked the same way.
  - The ranking is unchanged: nothing is removed or reordered.
  - The list is English and fixed, so a relevant card is marked when its only shared words are listed, as for a question about a `with:` block, or "What ran out?" against a heap that ran out of memory. Among other cards, the marked one can be the relevant one: in CI logs a function word can be the most specific word a question shares. A coincidental shared word, such as "version" in a question about a website, is not caught ([evaluation](../eval/retrieval/README.md#no-match-labels)).
- **The file:** the WebAssembly file is 7.4 MiB (2.0 MiB with gzip -9, 1.5 MiB with brotli; GitHub Pages sends it gzip-encoded, 2.1 MiB) and is fetched on the first question only. Measured in headless Chrome on the Mac it was built on, serving locally: the first question took about 0.1 s, including starting the module; later ones 6 to 18 ms on the synthetic example, and about 0.13 s on a synthetic input set of 2,115 passages (0.4 s with the CPU slowed four times). The ranking holds the page's main thread for that long. Download time depends on the host and was not measured.
- **Rounding between processors:** Go's `math.Log` can differ in its last bit between native arm64, which fuses multiply-adds, and WebAssembly, which does not. In a check of 8.5 million IDF values, 1.2% differed by one unit in the last place. Scores are rounded to 6 decimals before they are ranked, so a view built in the tab can differ from the command's only where a score lies at a rounding boundary, by 0.000001 ([retrieval contract, section 4](../contracts/retrieval-v0.md#4-ranking-bm25)). None of the views compared differed: the 9 demo views and 177 agreement questions in the tests, and 40 questions on the 2,115-passage set in Chrome.
- **Your files:** a file dropped on this page is not read; choose each with its own button.

The synthetic example (`src/lib/examples/`) is the evaluation's inputs for its three cases, byte for byte; `collector/retrieve/demo_test.go` checks the copies. No evaluator file is copied.

## Open a saved view

Make a view with the Go command, then choose "Open a saved view", or drop the file on the page:

```sh
(cd collector && go run ./cmd/aftergreen-retrieve -q "QUESTION" -schema aftergreen.retrieval.v1 -out ../imports/retrieval/NAME.json FAILED_BUNDLE BASELINE SUPPLEMENT)
```

- **Shape check:** the page checks the file against the contract's shape and bounds (`src/lib/view.ts`), up to 4 MiB. Anything else is refused with a fixed message. The message never repeats the file's content.
- **Digest:** it shows the file's SHA-256, computed in the tab, where the browser offers a digest (a secure context, such as `127.0.0.1`); otherwise it says that none was computed. Compare it with the `view.sha256` in the command's summary.
- **Verification:** it stays marked unverified, because the browser cannot run the Go check.
- **Versions:** the page reads views of contract v0 and v1. A v0 view does not say which of the question's words are common words, so its cards are not marked; the demo views are v0.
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
- **Layouts:** from phone width (390 px) to wide desktop. On a phone, the workspace folds its map and filters and the view's facts, and its questions scroll sideways in one row, so the cards start sooner. The new-question page stacks its three file slots.

## Stack

Svelte 5 with runes, Vite 8 and TypeScript, without SvelteKit, because nothing here needs a server; the retriever itself is Go, compiled to WebAssembly. Svelte compiles components to direct DOM updates, and its transitions and `animate:flip` drive the motion without an animation library. It keeps the interface apart from a future API behind the shared JSON contract (the retrieval view). Fonts are self-hosted from `@fontsource` packages (Fraunces, IBM Plex Sans, IBM Plex Mono; SIL Open Font License). Every version is pinned, and `package-lock.json` is kept.
