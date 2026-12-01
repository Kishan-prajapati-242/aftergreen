<script lang="ts">
  // The strata field: faint rows of log-like segments that drift slowly.
  // Sparse matched segments turn from coral toward green as the page is read
  // downward, and back on the way up. The pointer is a lens that lifts and
  // brightens what is near it.
  //
  // calm (the workspace, where people read) and still (reduced motion, or
  // motion paused) draw the field once: no drift, no lens, nothing tied to
  // scrolling. It is redrawn only when the window or the theme changes. The
  // loop never runs while the tab is hidden, and draws at most about sixty
  // frames a second.
  import { onMount } from "svelte";
  import { motion } from "../lib/motion.svelte.ts";

  let { calm = false }: { calm?: boolean } = $props();
  let canvas: HTMLCanvasElement;

  interface Segment {
    x: number;
    len: number;
    kind: 0 | 1 | 2; // line, matched, gap
  }
  interface Row {
    speed: number;
    width: number;
    segs: Segment[];
  }

  const ROW = 22;
  const LENS = 170;

  function rng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
  }

  function hexToRgb(hex: string): [number, number, number] {
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
    return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : [128, 128, 128];
  }

  // Exponential smoothing that takes the same time at any frame rate.
  const approach = (from: number, to: number, dt: number, tau: number) => from + (to - from) * (1 - Math.exp(-dt / tau));

  let stillNow = $state(false);
  let redraw: () => void = () => {};
  let wake: () => void = () => {};

  $effect(() => {
    stillNow = calm || motion.still;
    redraw();
    wake();
  });

  onMount(() => {
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let w = 0,
      h = 0,
      dpr = 1;
    let rows: Row[] = [];
    let raf = 0;
    let px = -1e4,
      py = -1e4,
      lens = 0,
      lensTarget = 0;
    let lastY = scrollY,
      lastT = performance.now(),
      lastDraw = 0,
      velocity = 0;
    let colors = { line: [23, 32, 27], alpha: 0.08, coral: [194, 69, 42], green: [42, 122, 78], amber: [156, 106, 12] };

    function readColors() {
      const cs = getComputedStyle(document.documentElement);
      const line = cs.getPropertyValue("--field-line").split(",").map((v) => parseFloat(v));
      colors = {
        line: line.length === 3 && line.every((v) => Number.isFinite(v)) ? line : [128, 128, 128],
        alpha: parseFloat(cs.getPropertyValue("--field-alpha")) || 0.08,
        coral: hexToRgb(cs.getPropertyValue("--coral")),
        green: hexToRgb(cs.getPropertyValue("--green")),
        amber: hexToRgb(cs.getPropertyValue("--amber")),
      };
    }

    function layout() {
      dpr = Math.min(devicePixelRatio || 1, 2);
      w = innerWidth;
      h = innerHeight;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const random = rng(20261130);
      const count = Math.ceil(h / ROW) + 8;
      rows = [];
      for (let r = 0; r < count; r++) {
        const width = w + 480;
        const segs: Segment[] = [];
        let x = random() * 60;
        while (x < width) {
          const roll = random();
          const kind: Segment["kind"] = roll < 0.055 ? 1 : roll < 0.12 ? 2 : 0;
          const len = kind === 2 ? 30 + random() * 90 : 14 + random() * (random() < 0.2 ? 220 : 90);
          segs.push({ x, len, kind });
          x += len + 8 + random() * 34;
        }
        rows.push({ speed: (4 + random() * 11) * (r % 3 === 0 ? -0.6 : 1), width, segs });
      }
      draw(performance.now());
    }

    function mix(a: number[], b: number[], t: number) {
      return `${Math.round(a[0] + (b[0] - a[0]) * t)}, ${Math.round(a[1] + (b[1] - a[1]) * t)}, ${Math.round(a[2] + (b[2] - a[2]) * t)}`;
    }

    function draw(now: number) {
      const still = stillNow;
      const dt = Math.min(100, Math.max(1, now - lastT));
      if (!still) {
        velocity = approach(velocity, Math.abs(scrollY - lastY) / dt, dt, 120);
        lens = approach(lens, lensTarget, dt, 180);
      } else {
        velocity = 0;
        lens = 0;
      }
      lastY = scrollY;
      lastT = now;
      // Still, the field ignores the scroll position altogether.
      const doc = Math.max(1, document.documentElement.scrollHeight - h);
      const read = still ? 0.35 : Math.min(1, Math.max(0, scrollY / doc));
      const shift = still ? 0 : scrollY * 0.22;
      const stretch = still ? 1 : 1 + Math.min(velocity, 4) * 0.08;
      const matched = mix(colors.coral, colors.green, read);
      const line = colors.line.join(", ");
      const amber = colors.amber.join(", ");

      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx!.clearRect(0, 0, w, h);
      const first = Math.floor(shift / ROW);
      const offset = -(shift % ROW);
      const visible = Math.ceil(h / ROW) + 2;
      const t = still ? 0 : now / 1000;
      for (let r = 0; r < visible; r++) {
        const row = rows[(((first + r) % rows.length) + rows.length) % rows.length];
        const y = offset + r * ROW + ROW / 2;
        const drift = (t * row.speed) % row.width;
        for (const seg of row.segs) {
          const x = (((seg.x - drift) % row.width) + row.width) % row.width - 240;
          const len = seg.len * stretch;
          if (x > w || x + len < 0) continue;
          const f = lens > 0.001 ? lens * Math.max(0, 1 - Math.hypot(x + len / 2 - px, y - py) / LENS) : 0;
          const lift = f * f * 7;
          if (seg.kind === 2) {
            // A gap: a dotted run, like omitted lines.
            ctx!.fillStyle = `rgba(${amber}, ${0.1 + f * 0.5})`;
            for (let dx = 0; dx < len; dx += 7) ctx!.fillRect(x + dx, y - lift - 1, 3, 2);
          } else if (seg.kind === 1) {
            ctx!.fillStyle = `rgba(${matched}, ${0.22 + f * 0.6})`;
            ctx!.fillRect(x, y - lift - 1.5, len, 3);
          } else {
            ctx!.fillStyle = `rgba(${line}, ${colors.alpha + f * 0.32})`;
            ctx!.fillRect(x, y - lift - 1.25, len, 2.5);
          }
        }
      }
    }

    function loop(now: number) {
      raf = requestAnimationFrame(loop);
      if (now - lastDraw < 15) return; // about sixty frames a second at most
      lastDraw = now;
      draw(now);
    }
    function start() {
      if (!raf && !stillNow && !document.hidden) raf = requestAnimationFrame(loop);
    }
    function stop() {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    redraw = () => draw(performance.now());
    wake = () => (stillNow ? stop() : start());

    const onPointer = (e: PointerEvent) => {
      px = e.clientX;
      py = e.clientY;
      lensTarget = e.pointerType === "mouse" ? 1 : 0.7;
    };
    const onLeave = () => (lensTarget = 0);
    const onVisibility = () => (document.hidden ? stop() : start());
    const observer = new MutationObserver(() => {
      readColors();
      draw(performance.now());
    });
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () =>
      requestAnimationFrame(() => {
        readColors();
        draw(performance.now());
      });

    readColors();
    layout();
    start();
    addEventListener("resize", layout, { passive: true });
    addEventListener("pointermove", onPointer, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    document.addEventListener("visibilitychange", onVisibility);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    scheme.addEventListener("change", onScheme);

    return () => {
      stop();
      redraw = () => {};
      wake = () => {};
      removeEventListener("resize", layout);
      removeEventListener("pointermove", onPointer);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      document.removeEventListener("visibilitychange", onVisibility);
      observer.disconnect();
      scheme.removeEventListener("change", onScheme);
    };
  });
</script>

<canvas bind:this={canvas} class="field" class:calm aria-hidden="true"></canvas>
<div class="veil" aria-hidden="true"></div>

<style>
  .field {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    z-index: 0;
    pointer-events: none;
    transition: opacity 0.6s var(--ease);
  }
  .field.calm {
    opacity: 0.55;
  }
  .veil {
    position: fixed;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    background:
      radial-gradient(120% 80% at 50% 0%, transparent 40%, color-mix(in oklab, var(--bg) 70%, transparent) 100%),
      linear-gradient(180deg, transparent 60%, color-mix(in oklab, var(--bg) 55%, transparent));
  }
</style>
