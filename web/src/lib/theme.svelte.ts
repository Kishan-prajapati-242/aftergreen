// The colour theme: the system's until the reader chooses, for this tab
// only. Nothing is stored. A change spreads from the toggle as a circle
// where the browser has view transitions and motion is not reduced.
import { motion } from "./motion.svelte.ts";

type Theme = "light" | "dark";
const system = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;

export const theme = $state<{ current: Theme; chosen: boolean }>({ current: system?.matches ? "dark" : "light", chosen: false });
// Counts theme changes, so that only the latest one clears the circle's mark.
let changes = 0;

function apply(t: Theme) {
  theme.current = t;
  document.documentElement.dataset.theme = t;
}

system?.addEventListener("change", (e) => {
  if (!theme.chosen) apply(e.matches ? "dark" : "light");
});

export function initTheme() {
  document.documentElement.dataset.theme = theme.current;
}

export function toggleTheme(origin?: { x: number; y: number }) {
  const next: Theme = theme.current === "dark" ? "light" : "dark";
  theme.chosen = true;
  const doc = document as Document & { startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void>; updateCallbackDone: Promise<void> } };
  if (!doc.startViewTransition || motion.still) {
    apply(next);
    return;
  }
  const root = document.documentElement;
  const x = origin?.x ?? innerWidth - 40, y = origin?.y ?? 40;
  const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  root.style.setProperty("--vt-x", `${x}px`);
  root.style.setProperty("--vt-y", `${y}px`);
  root.style.setProperty("--vt-r", `${r}px`);
  // Only a theme change spreads as a circle; the CSS reads this attribute.
  // A second change skips the first one's transition; the first must not
  // then clear the mark that the second still needs.
  const mine = ++changes;
  root.dataset.vt = "theme";
  const t = doc.startViewTransition(() => apply(next));
  for (const p of [t.ready, t.updateCallbackDone]) p.catch(() => {});
  t.finished
    .catch(() => {})
    .finally(() => {
      if (mine === changes) delete root.dataset.vt;
    });
}
