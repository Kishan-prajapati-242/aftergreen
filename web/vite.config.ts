import { defineConfig, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// The built page may not run inline script or load anything from another
// origin. Two permissions exist only for the retriever compiled to
// WebAssembly (src/lib/retriever.ts): 'wasm-unsafe-eval' lets the page
// compile WebAssembly (not run eval), and connect-src 'self' (before it,
// 'none') lets it fetch its own .wasm file. A policy cannot name one file
// without the site's host, so 'self' is the narrowest form; the source guard
// (guard.test.ts) allows a fetch only of that file. The page's other files
// were already 'self'. The dev server needs its own websocket for reloading,
// so the policy is added to builds only.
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

const contentSecurityPolicy: Plugin = {
  name: "aftergreen-content-security-policy",
  apply: "build",
  transformIndexHtml(html) {
    return html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`);
  },
};

// The production build, and its preview, are served from the project site's
// path, /aftergreen/, as GitHub Pages would serve them; the dev server stays
// at /. Vite writes the base into every asset URL it emits (index.html, CSS
// url() and JS-imported assets); the page's own links are hash routes.
export default defineConfig(({ command, isPreview }) => ({
  base: command === "build" || isPreview === true ? "/aftergreen/" : "/",
  plugins: [svelte(), contentSecurityPolicy],
  // No modulepreload polyfill: every browser this targets preloads modules
  // itself, and the polyfill is a second fetch of the page's own chunks.
  build: { target: "es2022", assetsInlineLimit: 0, modulePreload: { polyfill: false } },
  // forwardConsole off: the dev server never copies the page's console or
  // errors to its own log, whatever environment it detects.
  server: { host: "127.0.0.1", port: 5173, strictPort: true, forwardConsole: false },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true },
}));
