import type { OrtCacheState } from "../engines/ort";

/**
 * Status shown while ONNX Runtime + the (already downloaded) model load,
 * before the first progress callback. Only a verified cache miss may say
 * "first run" / "downloading" — returning users must not be told their
 * cached runtime is being downloaded again.
 */
export function separationLoadStatus(
  state: OrtCacheState,
  title: string,
  modelName: string,
): string {
  switch (state) {
    case "download":
      return `Downloading ONNX Runtime (first run)… then separating "${title}" with ${modelName}.`;
    case "cached":
    case "loaded":
      return `Loading cached ${modelName}…`;
    case "unknown":
      return `Loading ONNX Runtime and ${modelName}…`;
  }
}

export interface SeparationProgress {
  label: string;
  /** 0..1, or null when unknown (companion / loading phases). */
  fraction: number | null;
  elapsedSec: number;
  segmentIndex?: number;
  segmentCount?: number;
  /**
   * Seconds left from SegmentEtaEstimator, or null while it has no
   * finished segment to base an estimate on. Never derive this from
   * elapsed/fraction in the heartbeat: fraction only changes when a
   * segment finishes (minutes apart on a phone), so that formula made
   * the ETA grow by (1/fraction - 1) seconds per real second between
   * segments, then collapse at the next segment (bug #8).
   */
  etaSec?: number | null;
}

/** 45s / 3m 05s / 1h 02m — raw seconds (3245s) are unreadable mid-run. */
export function formatClockDuration(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
  return `${Math.floor(total / 3600)}h ${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}m`;
}

/** One status line: %, segment x/y, elapsed, ETA — whatever is known. */
export function formatSeparationProgress(p: SeparationProgress): string {
  const parts = [p.label];
  if (p.fraction !== null) parts.push(`${Math.round(Math.min(1, Math.max(0, p.fraction)) * 100)}%`);
  if (p.segmentCount) parts.push(`segment ${Math.min(p.segmentIndex ?? 0, p.segmentCount)}/${p.segmentCount}`);
  parts.push(`${formatClockDuration(p.elapsedSec)} elapsed`);
  if (p.etaSec !== undefined && p.fraction !== null && p.fraction < 1) {
    parts.push(p.etaSec === null
      ? "estimating time left…"
      : `~${formatClockDuration(Math.ceil(p.etaSec))} left`);
  }
  return parts.join(" · ");
}

/**
 * ETA from finished-segment durations (bug #8: "progress is slow and
 * unpredictable", "time jumped so much").
 *
 * Segment callbacks can be minutes apart, so the estimate is anchored
 * at the last finished segment and only ever counts down between
 * callbacks — it never inflates while a segment is running. The
 * per-segment cost is the median of the last few finished segments,
 * so one slow/fast segment adjusts the ETA gently instead of
 * whipsawing it. If the current segment overruns the median, its
 * remaining time floors at 10% of a segment instead of hitting zero
 * and sitting there while later segments are still queued.
 */
export class SegmentEtaEstimator {
  private durations: number[] = [];
  private lastIndex = 0;
  private lastAtSec = 0;
  private index = 0;
  private count = 0;

  /** Baseline at engine start; on resume, index = already-finished segments. */
  begin(finishedSegments: number, segmentCount: number, atSec = 0): void {
    this.durations = [];
    this.lastIndex = finishedSegments;
    this.index = finishedSegments;
    this.count = segmentCount;
    this.lastAtSec = atSec;
  }

  /** Record a progress callback: `finishedSegments` done at `atSec`. */
  observe(finishedSegments: number, segmentCount: number, atSec: number): void {
    if (segmentCount > 0) this.count = segmentCount;
    if (finishedSegments > this.lastIndex) {
      const perSegment = (atSec - this.lastAtSec) / (finishedSegments - this.lastIndex);
      if (perSegment > 0) {
        this.durations.push(perSegment);
        if (this.durations.length > 8) this.durations.shift();
      }
    }
    if (finishedSegments >= this.lastIndex) {
      this.lastIndex = finishedSegments;
      this.lastAtSec = atSec;
      this.index = finishedSegments;
    }
  }

  private medianSegmentSec(): number | null {
    if (!this.durations.length) return null;
    const sorted = [...this.durations].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  /** Seconds left at `atSec`, or null until one segment has finished. */
  etaSec(atSec: number): number | null {
    const median = this.medianSegmentSec();
    if (median === null || !this.count) return null;
    const remaining = this.count - this.index;
    if (remaining <= 0) return 0;
    const inCurrent = Math.max(0, atSec - this.lastAtSec);
    const currentLeft = inCurrent < median ? median - inCurrent : median * 0.1;
    return (remaining - 1) * median + currentLeft;
  }

  /**
   * Display fraction that creeps through the current segment (capped
   * at 95% of it) instead of freezing for minutes then jumping a
   * whole segment at once. Null until the segment count is known.
   */
  displayFraction(atSec: number): number | null {
    if (!this.count) return null;
    const median = this.medianSegmentSec();
    if (median === null) return Math.min(1, this.index / this.count);
    const inCurrent = Math.min(Math.max(0, atSec - this.lastAtSec) / median, 0.95);
    return Math.min(1, (this.index + inCurrent) / this.count);
  }
}

/**
 * Heartbeat (Jon 2026-12-23: "I don't get that much progress updates even
 * after 3 minutes" — one engine segment can run for minutes, so progress
 * callbacks alone leave the status frozen). Ticks every second with the
 * latest known progress so elapsed/ETA always move. Returns stop().
 */
export function startProgressHeartbeat(
  getProgress: () => SeparationProgress,
  render: (status: string) => void,
  intervalMs = 1000,
): () => void {
  // Hidden tab/app: skip the DOM write (nobody sees it); render once
  // immediately on return so elapsed/ETA are fresh.
  const tick = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    render(formatSeparationProgress(getProgress()));
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  const onVisible = () => { if (!document.hidden) tick(); };
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
  return () => {
    clearInterval(timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  };
}
