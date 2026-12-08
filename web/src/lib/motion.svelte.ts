// Motion that follows the reader both ways: scroll-linked effects read a
// position (--p, 0 to 1) rather than a direction, so scrolling back up plays
// them backwards. Hover effects follow the pointer.
//
// Motion is still when the system asks for reduced motion, or when the reader
// pauses it on the page (for this tab only; nothing is stored). Then the CSS
// shows every section settled, the background is drawn once, and these
// actions do nothing. The root element carries data-motion="still" so the CSS
// can follow both.

import { tick } from "svelte";

const query = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
const coarse = typeof matchMedia === "function" ? matchMedia("(pointer: coarse)") : null;

export const motion = $state({ reduced: query?.matches ?? false, paused: false, still: query?.matches ?? false, coarse: coarse?.matches ?? false });

function settle() {
  motion.still = motion.reduced || motion.paused;
  if (typeof document !== "undefined") {
    if (motion.still) document.documentElement.dataset.motion = "still";
    else delete document.documentElement.dataset.motion;
  }
  queue();
}

// The scroll story is pinned only while motion runs, so a change between
// moving and still changes the page's length. Keep the reader's place: the
// section under the middle of the viewport keeps its offset. A section marked
// data-place="start" (the story) is shown from its top instead, when the
// reader was inside it.
async function keepPlace(change: () => void) {
  if (typeof document === "undefined") return change();
  const hit = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  const section = hit?.closest<HTMLElement>("section, footer") ?? null;
  const before = section?.getBoundingClientRect().top ?? 0;
  change();
  await tick();
  if (!section?.isConnected) return;
  const target = section.dataset.place === "start" ? Math.max(0, before) : before;
  const shift = section.getBoundingClientRect().top - target;
  if (Math.abs(shift) > 1) scrollBy({ top: shift, behavior: "instant" });
}

query?.addEventListener("change", (e) =>
  keepPlace(() => {
    motion.reduced = e.matches;
    settle();
  }),
);
coarse?.addEventListener("change", (e) => (motion.coarse = e.matches));

export function initMotion() {
  settle();
}

export function setPaused(paused: boolean) {
  keepPlace(() => {
    motion.paused = paused;
    settle();
  });
}

type Mode = "through" | "sticky";
interface Options {
  mode?: Mode;
  onchange?: (p: number) => void;
}
const tracked = new Map<HTMLElement, Options>();
let queued = false;

function measure() {
  queued = false;
  const vh = innerHeight;
  // Read every position first, then write, so that the browser lays the page
  // out once per frame.
  const read: [HTMLElement, Options, number][] = [];
  for (const [node, o] of tracked) {
    const r = node.getBoundingClientRect();
    // through: 0 as the top enters at the bottom, 1 as the bottom leaves at
    // the top. sticky: 0 when the top reaches the top, 1 when the bottom
    // reaches the bottom.
    const raw = o.mode === "sticky" ? -r.top / Math.max(1, r.height - vh) : (vh - r.top) / (vh + r.height);
    read.push([node, o, Math.min(1, Math.max(0, raw))]);
  }
  for (const [node, o, p] of read) {
    // A node that takes the value in script does not need it in its style,
    // which every child would inherit.
    if (o.onchange) o.onchange(p);
    else node.style.setProperty("--p", p.toFixed(4));
  }
}

function queue() {
  if (!queued && typeof requestAnimationFrame === "function") {
    queued = true;
    requestAnimationFrame(measure);
  }
}

if (typeof window !== "undefined") {
  addEventListener("scroll", queue, { passive: true });
  addEventListener("resize", queue, { passive: true });
}

// progress sets --p on the node from its place in the viewport, or tells
// onchange instead.
export function progress(node: HTMLElement, options: Options = {}) {
  tracked.set(node, options);
  queue();
  return {
    update(next: Options) {
      tracked.set(node, next);
      queue();
    },
    destroy() {
      tracked.delete(node);
    },
  };
}

const clamp = (v: number, limit: number) => Math.max(-limit, Math.min(limit, v));

// magnet draws the node a little toward the pointer while it hovers, by at
// most a few pixels, so that it never reaches a neighbour.
export function magnet(node: HTMLElement, strength = 0.18) {
  const move = (e: PointerEvent) => {
    if (motion.still || motion.coarse || e.pointerType !== "mouse") return;
    const r = node.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2);
    const dy = e.clientY - (r.top + r.height / 2);
    node.style.setProperty("--mx", `${clamp(dx * strength, 6).toFixed(2)}px`);
    node.style.setProperty("--my", `${clamp(dy * strength, 4).toFixed(2)}px`);
  };
  const leave = () => {
    node.style.setProperty("--mx", "0px");
    node.style.setProperty("--my", "0px");
  };
  node.addEventListener("pointermove", move);
  node.addEventListener("pointerleave", leave);
  return {
    destroy() {
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerleave", leave);
    },
  };
}

// light moves a highlight (--gx, --gy) with a mouse pointer over the node,
// which itself does not move, and returns it to the middle when the pointer
// leaves: for cards of text, which should not lean while they are read.
export function light(node: HTMLElement) {
  const move = (e: PointerEvent) => {
    if (motion.still || motion.coarse || e.pointerType !== "mouse") return;
    const r = node.getBoundingClientRect();
    node.style.setProperty("--gx", `${(((e.clientX - r.left) / r.width) * 100).toFixed(1)}%`);
    node.style.setProperty("--gy", `${(((e.clientY - r.top) / r.height) * 100).toFixed(1)}%`);
  };
  const leave = () => {
    node.style.setProperty("--gx", "50%");
    node.style.setProperty("--gy", "50%");
  };
  node.addEventListener("pointermove", move);
  node.addEventListener("pointerleave", leave);
  return {
    destroy() {
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerleave", leave);
    },
  };
}

// tilt turns the node toward the pointer, up to a few degrees, and moves a
// highlight with it; both return when the pointer leaves.
export function tilt(node: HTMLElement, degrees = 7) {
  const move = (e: PointerEvent) => {
    if (motion.still || motion.coarse || e.pointerType !== "mouse") return;
    const r = node.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - 0.5;
    const y = (e.clientY - r.top) / r.height - 0.5;
    node.style.setProperty("--rx", `${(-y * degrees).toFixed(2)}deg`);
    node.style.setProperty("--ry", `${(x * degrees).toFixed(2)}deg`);
    node.style.setProperty("--gx", `${((x + 0.5) * 100).toFixed(1)}%`);
    node.style.setProperty("--gy", `${((y + 0.5) * 100).toFixed(1)}%`);
  };
  const leave = () => {
    node.style.setProperty("--rx", "0deg");
    node.style.setProperty("--ry", "0deg");
    node.style.setProperty("--gx", "50%");
    node.style.setProperty("--gy", "50%");
  };
  node.addEventListener("pointermove", move);
  node.addEventListener("pointerleave", leave);
  return {
    destroy() {
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerleave", leave);
    },
  };
}
