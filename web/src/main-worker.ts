// The hosted build's entry (npm run build:worker; vite.config.ts puts it in
// index.html in place of main.ts): the same fonts, styles, theme and motion
// settings as main.ts, and the hosted product's own shell, HostedApp, in
// place of the GitHub Pages prototype's App. The Pages build never loads this
// file, and this build includes none of the prototype's pages.
import "@fontsource-variable/fraunces/full.css";
import "@fontsource-variable/fraunces/full-italic.css";
import "@fontsource-variable/ibm-plex-sans/index.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import "./app.css";
import { mount } from "svelte";
import HostedApp from "./components/hosted/HostedApp.svelte";
import { initTheme } from "./lib/theme.svelte.ts";
import { initMotion } from "./lib/motion.svelte.ts";

initTheme();
initMotion();
const target = document.getElementById("app");
if (target) mount(HostedApp, { target });
