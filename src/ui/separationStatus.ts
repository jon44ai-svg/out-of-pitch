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
}

/** One status line: %, segment x/y, elapsed, ETA — whatever is known. */
export function formatSeparationProgress(p: SeparationProgress): string {
  const parts = [p.label];
  if (p.fraction !== null) parts.push(`${Math.round(Math.min(1, Math.max(0, p.fraction)) * 100)}%`);
  if (p.segmentCount) parts.push(`segment ${Math.min(p.segmentIndex ?? 0, p.segmentCount)}/${p.segmentCount}`);
  parts.push(`${Math.floor(p.elapsedSec)}s elapsed`);
  if (p.fraction !== null && p.fraction > 0.02 && p.fraction < 1) {
    parts.push(`~${Math.ceil(p.elapsedSec / p.fraction - p.elapsedSec)}s left`);
  }
  return parts.join(" · ");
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
  const tick = () => render(formatSeparationProgress(getProgress()));
  tick();
  const timer = setInterval(tick, intervalMs);
  return () => clearInterval(timer);
}
