import { defineConfig, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// The built page may not reach any network (connect-src 'none'), run inline
// script, or load anything from another origin. The dev server needs its
// own websocket for reloading, so the policy is added to builds only.
const policy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'none'",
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

export default defineConfig({
  plugins: [svelte(), contentSecurityPolicy],
  build: { target: "es2022", assetsInlineLimit: 0 },
  // forwardConsole off: the dev server never copies the page's console or
  // errors to its own log, whatever environment it detects.
  server: { host: "127.0.0.1", port: 5173, strictPort: true, forwardConsole: false },
  preview: { host: "127.0.0.1", port: 4173, strictPort: true },
});
