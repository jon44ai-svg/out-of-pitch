// Waveform view (roadmap #4): canvas peaks drawn once (DPR-scaled,
// redrawn on resize), played-region tint + loop-region overlay +
// playhead as absolutely-positioned divs moved by transform/width —
// no canvas redraw per tick. Two gesture modes:
//  - "select" (player bar, original): drag selects a loop region,
//    drag a region edge (24 px hit zone) adjusts it, tap seeks,
//    double-tap clears. touch-action:none so drags don't scroll.
//  - "tap" (stem rows): tap seeks only; touch-action:pan-y keeps
//    page scroll working over the stem waveforms.
// All controls custom — no native/default UI.

import type { LoopRegion } from "./player";

export interface WaveformOptions {
  peaks: Float32Array | null;
  durationSec: number;
  /** "select" = drag-to-loop (player bar); "tap" = tap-to-seek (stems). */
  mode: "select" | "tap";
  dimmed?: boolean;
  label: string;
  onSeek: (sec: number) => void;
  onRegionChange?: (region: LoopRegion | null) => void;
}

export const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** Seconds for a horizontal fraction of the waveform. */
export function fractionToSec(fraction: number, durationSec: number): number {
  return clamp01(fraction) * Math.max(0, durationSec);
}

/** Region from two drag endpoints (seconds, any order), or null if tiny. */
export function regionFromDrag(aSec: number, bSec: number, durationSec: number): LoopRegion | null {
  const startSec = Math.max(0, Math.min(aSec, bSec));
  const endSec = Math.min(Math.max(0, durationSec), Math.max(aSec, bSec));
  return endSec - startSec >= 0.2 ? { startSec, endSec } : null;
}

function div(className: string): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  return node;
}

function drawPeaks(canvas: HTMLCanvasElement, peaks: Float32Array | null, dimmed: boolean): void {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const dpr = typeof devicePixelRatio !== "undefined" ? devicePixelRatio : 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext?.("2d");
  if (!ctx) return; // jsdom / no canvas: overlays still work
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);
  const accent = getComputedStyle(document.documentElement)
    .getPropertyValue("--accent").trim() || "#7ee2a8";
  ctx.fillStyle = accent;
  ctx.globalAlpha = dimmed ? 0.35 : 0.9;
  const mid = height / 2;
  if (!peaks?.length) {
    ctx.fillRect(0, mid - 1, width, 2); // placeholder while peaks compute
    return;
  }
  const buckets = peaks.length / 2;
  const barWidth = Math.max(1, width / buckets);
  for (let bucket = 0; bucket < buckets; bucket++) {
    const x = (bucket / buckets) * width;
    const min = peaks[bucket * 2];
    const max = peaks[bucket * 2 + 1];
    const top = mid - Math.max(0, max) * (mid - 1);
    const bottom = mid - Math.min(0, min) * (mid - 1);
    ctx.fillRect(x, top, barWidth, Math.max(1, bottom - top));
  }
}

export function createWaveform(opts: WaveformOptions): HTMLElement {
  const root = div(`waveform waveform-${opts.mode}${opts.dimmed ? " dimmed" : ""}`);
  root.dataset.waveform = opts.mode;
  root.setAttribute("role", "img");
  root.setAttribute("aria-label", opts.label);
  const canvas = document.createElement("canvas");
  canvas.className = "waveform-canvas";
  const played = div("waveform-played");
  played.dataset.waveformPlayed = "";
  const regionBox = div("waveform-region");
  regionBox.dataset.waveformRegion = "";
  regionBox.hidden = true;
  const playhead = div("waveform-playhead");
  playhead.dataset.waveformPlayhead = "";
  root.append(canvas, played, regionBox, playhead);

  const draw = () => drawPeaks(canvas, opts.peaks, !!opts.dimmed);
  // Draw after layout (clientWidth is 0 until attached) + on resize.
  if (typeof requestAnimationFrame !== "undefined") requestAnimationFrame(draw);
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(draw).observe(root);
  }

  const secAt = (clientX: number): number => {
    const rect = root.getBoundingClientRect();
    return fractionToSec(rect.width ? (clientX - rect.left) / rect.width : 0, opts.durationSec);
  };
  const showRegion = (region: LoopRegion | null) => {
    updateWaveformRegion(root, region, opts.durationSec);
  };

  let dragStart: { x: number; sec: number; edge: "start" | "end" | null; region: LoopRegion | null } | null = null;
  let lastTapAt = 0;

  root.addEventListener("pointerdown", (event) => {
    const sec = secAt(event.clientX);
    let edge: "start" | "end" | null = null;
    const current = currentRegion(root);
    if (opts.mode === "select" && current && opts.durationSec > 0) {
      const rect = root.getBoundingClientRect();
      const pxPerSec = rect.width / opts.durationSec;
      if (Math.abs(sec - current.startSec) * pxPerSec <= 24) edge = "start";
      else if (Math.abs(sec - current.endSec) * pxPerSec <= 24) edge = "end";
    }
    dragStart = { x: event.clientX, sec, edge, region: current };
    try { root.setPointerCapture(event.pointerId); } catch { /* not critical */ }
  });

  root.addEventListener("pointermove", (event) => {
    if (!dragStart || opts.mode !== "select") return;
    const sec = secAt(event.clientX);
    if (dragStart.edge && dragStart.region) {
      const region = dragStart.edge === "start"
        ? regionFromDrag(sec, dragStart.region.endSec, opts.durationSec)
        : regionFromDrag(dragStart.region.startSec, sec, opts.durationSec);
      if (region) showRegion(region);
    } else if (Math.abs(event.clientX - dragStart.x) > 4) {
      showRegion(regionFromDrag(dragStart.sec, sec, opts.durationSec));
    }
  });

  const finish = (event: PointerEvent, cancelled: boolean) => {
    if (!dragStart) return;
    const start = dragStart;
    dragStart = null;
    if (cancelled) { showRegion(start.region); return; }
    const sec = secAt(event.clientX);
    const moved = Math.abs(event.clientX - start.x) > 4;
    if (opts.mode === "select" && start.edge && start.region) {
      const region = start.edge === "start"
        ? regionFromDrag(sec, start.region.endSec, opts.durationSec)
        : regionFromDrag(start.region.startSec, sec, opts.durationSec);
      if (region) { opts.onRegionChange?.(region); return; }
    }
    if (opts.mode === "select" && moved) {
      const region = regionFromDrag(start.sec, sec, opts.durationSec);
      if (region) { opts.onRegionChange?.(region); return; }
    }
    if (moved) return; // tap-mode drag = scroll attempt, not a seek
    // Tap: double-tap clears the region (select mode), else seek.
    const now = performance.now();
    if (opts.mode === "select" && now - lastTapAt < 350 && currentRegion(root)) {
      lastTapAt = 0;
      opts.onRegionChange?.(null);
      return;
    }
    lastTapAt = now;
    opts.onSeek(sec);
  };
  root.addEventListener("pointerup", (event) => finish(event, false));
  root.addEventListener("pointercancel", (event) => finish(event, true));
  return root;
}

function currentRegion(root: HTMLElement): LoopRegion | null {
  const start = Number(root.dataset.regionStart);
  const end = Number(root.dataset.regionEnd);
  return Number.isFinite(start) && Number.isFinite(end) && end > start
    ? { startSec: start, endSec: end } : null;
}

/** Move playhead + played tint. Cheap: transform/width writes only. */
export function updateWaveformPosition(
  root: HTMLElement, positionSec: number, durationSec: number,
): void {
  const fraction = durationSec > 0 ? clamp01(positionSec / durationSec) : 0;
  const playhead = root.querySelector<HTMLElement>("[data-waveform-playhead]");
  const played = root.querySelector<HTMLElement>("[data-waveform-played]");
  if (playhead) playhead.style.transform = `translateX(${fraction * root.clientWidth}px)`;
  if (played) played.style.width = `${fraction * 100}%`;
}

/** Show/hide the loop-region overlay. */
export function updateWaveformRegion(
  root: HTMLElement, region: LoopRegion | null, durationSec: number,
): void {
  const box = root.querySelector<HTMLElement>("[data-waveform-region]");
  if (!box) return;
  if (!region || durationSec <= 0) {
    box.hidden = true;
    delete root.dataset.regionStart;
    delete root.dataset.regionEnd;
    return;
  }
  box.hidden = false;
  box.style.left = `${clamp01(region.startSec / durationSec) * 100}%`;
  box.style.width = `${clamp01((region.endSec - region.startSec) / durationSec) * 100}%`;
  root.dataset.regionStart = String(region.startSec);
  root.dataset.regionEnd = String(region.endSec);
}
