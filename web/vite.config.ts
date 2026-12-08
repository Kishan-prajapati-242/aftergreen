import { defineConfig, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// The built page may not run inline script or load anything from another
// origin. Two permissions exist only for Go compiled to WebAssembly (the
// retriever, src/lib/retriever.ts, in the GitHub Pages build; the bundle
// producer's thread, src/lib/producer.worker.ts, in the hosted build):
// 'wasm-unsafe-eval' lets the page compile WebAssembly (not run eval), and
// connect-src 'self' (before it, 'none') lets it fetch its own .wasm file. A
// policy cannot name one file without the site's host, so 'self' is the
// narrowest form; the source guard (guard.test.ts) allows a fetch only of
// that file. The page's other files were already 'self'. The dev server
// needs its own websocket for reloading, so the policy is added to builds
// only.
const policy = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
// The hosted build's policy is the same: it compiles the bundle producer
// (no retriever), and its connect-src 'self' is also for its own API
// (src/lib/account.ts). The _headers file below gives it to the producer's
// thread too, whose script is one of the build's files.
export const hostedPolicy = policy;

const contentSecurityPolicy = (value: string): Plugin => ({
  name: "aftergreen-content-security-policy",
  apply: "build",
  transformIndexHtml(html) {
    return html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${value}" />`);
  },
});

// The hosted build (npm run build:worker, mode "worker") is the hosted
// product, served by the Worker (worker/) at the root of its own origin: its
// entry is main-worker.ts instead of main.ts, its title and description are
// its own rather than the prototype's, and it is written to dist-worker, so
// that the GitHub Pages build in dist is not touched.
export const HOSTED_TITLE = "Aftergreen";
export const HOSTED_DESCRIPTION =
  "Aftergreen: save a failed GitHub Actions run from a public repository, read it and its jobs from GitHub, get a failed job's log with line numbers and where it came from, and make a checked, redacted bundle of it in your browser.";
const hostedEntry: Plugin = {
  name: "aftergreen-hosted-entry",
  apply: "build",
  transformIndexHtml: {
    order: "pre",
    handler(html) {
      const swaps: [RegExp, string][] = [
        [/<script type="module" src="\/src\/main\.ts"><\/script>/g, '<script type="module" src="/src/main-worker.ts"></script>'],
        [/<title>[^<]*<\/title>/g, `<title>${HOSTED_TITLE}</title>`],
        [/<meta name="description" content="[^"]*" \/>/g, `<meta name="description" content="${HOSTED_DESCRIPTION}" />`],
      ];
      for (const [pattern, replacement] of swaps) {
        if ((html.match(pattern) ?? []).length !== 1) throw new Error(`index.html: expected one match of ${pattern}`);
        html = html.replace(pattern, replacement);
      }
      return html;
    },
  },
};

// Headers for the hosted build's files, which the Worker's static assets
// serve without running the Worker (Cloudflare's _headers file). The page's
// policy again, as a header, with what a meta element cannot say: no framing.
export const hostedHeaders = [
  "/*",
  `  Content-Security-Policy: ${hostedPolicy}; frame-ancestors 'none'`,
  "  X-Content-Type-Options: nosniff",
  "  Referrer-Policy: no-referrer",
  "  X-Frame-Options: DENY",
  "  Cross-Origin-Opener-Policy: same-origin",
  "",
].join("\n");
const hostedHeadersFile: Plugin = {
  name: "aftergreen-hosted-headers",
  apply: "build",
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "_headers", source: hostedHeaders });
  },
};

// The production build, and its preview, are served from the project site's
// path, /aftergreen/, as GitHub Pages would serve them; the dev server stays
// at /. Vite writes the base into every asset URL it emits (index.html, CSS
// url() and JS-imported assets); the page's own links are hash routes.
export default defineConfig(({ command, mode, isPreview }) => {
  const hosted = mode === "worker";
  return {
    base: hosted ? "/" : command === "build" || isPreview === true ? "/aftergreen/" : "/",
    plugins: [svelte(), contentSecurityPolicy(hosted ? hostedPolicy : policy), ...(hosted ? [hostedEntry, hostedHeadersFile] : [])],
    // No modulepreload polyfill: every browser this targets preloads modules
    // itself, and the polyfill is a second fetch of the page's own chunks.
    build: { target: "es2022", assetsInlineLimit: 0, modulePreload: { polyfill: false }, outDir: hosted ? "dist-worker" : "dist" },
    // forwardConsole off: the dev server never copies the page's console or
    // errors to its own log, whatever environment it detects.
    server: { host: "127.0.0.1", port: 5173, strictPort: true, forwardConsole: false },
    preview: { host: "127.0.0.1", port: 4173, strictPort: true },
  };
});
