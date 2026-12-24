import type { AudioModel, Stem } from "../types";
import type { ModelStore } from "../storage/modelStore";
import type { PerfMode, PerfModeConfig } from "../runtime/perfConfig";
import { DEFAULT_PERF_CONFIG } from "../runtime/perfConfig";
import type { SegmentCheckpoint } from "../storage/checkpoint";
import type { ProviderInfo } from "./ort";
import { makeStem } from "../audio/pcm16";

/** Separation engine contract. New models implement this; UI never knows internals. */
export interface SeparateOptions {
  heaviness?: PerfMode;
  /** Resolved perf-mode config (perf.json + Settings overrides). */
  perf?: PerfModeConfig;
  /** Stored segments to replay without inference (auto-resume). */
  resumeSegments?: SegmentCheckpoint[];
  /** Called after each finished segment so the UI can checkpoint it. */
  onCheckpoint?: (segment: SegmentCheckpoint) => Promise<void> | void;
  /** Worker transport phase ("loading" model / "separating"); main-thread
   *  engines never call it. */
  onPhase?: (phase: "loading" | "separating") => void;
  /** Actual ORT provider once a session exists (speed bundle). */
  onProvider?: (info: ProviderInfo) => void;
  /** Song title for native job records (resume offer after app kill). */
  songTitle?: string;
}

export interface ProgressDetail {
  segmentIndex: number;
  segmentCount: number;
}

export interface SeparationEngine {
  readonly modelId: string;
  separate(
    stereoPcm: Float32Array,
    sampleRate: number,
    onProgress: (fraction: number, detail?: ProgressDetail) => void,
    signal?: AbortSignal,
    options?: SeparateOptions,
  ): Promise<Stem[]>;
  dispose(): Promise<void>;
}

/** Engines only ever read model files; the worker supplies an OPFS shim
 *  with this shape instead of a full ModelStore. */
export type ModelFileReader = Pick<ModelStore, "readFile">;

export type EngineFactory = (model: AudioModel, store: ModelFileReader) => Promise<SeparationEngine>;

/** Resolved config for a run: explicit perf wins, else mode defaults. */
export function perfFor(options?: SeparateOptions): PerfModeConfig {
  return options?.perf ?? DEFAULT_PERF_CONFIG[options?.heaviness ?? "balanced"];
}

/**
 * Segmented driver shared by spectrogram models: overlapping segments with
 * linear crossfade, so memory stays bounded regardless of song length.
 * Ported from the Grayjay fork's SegmentedEngine.
 */
export abstract class SegmentedEngine implements SeparationEngine {
  abstract readonly modelId: string;
  protected abstract readonly segmentSamples: number;
  protected readonly overlapSamples = 44100; // 1 s at 44.1 kHz

  protected abstract separateSegment(segment: Float32Array): Promise<Map<string, Float32Array>>;
  abstract dispose(): Promise<void>;

  async separate(
    stereoPcm: Float32Array,
    sampleRate: number,
    onProgress: (fraction: number, detail?: ProgressDetail) => void,
    signal?: AbortSignal,
    options?: SeparateOptions,
  ): Promise<Stem[]> {
    const perf = perfFor(options);
    const overlap = Math.floor(this.overlapSamples * perf.overlapFraction);
    const frames = stereoPcm.length / 2;
    if (frames === 0) throw new Error("No audio to separate.");
    const outputs = new Map<string, Float32Array>();
    const weight = new Float32Array(frames);
    const step = Math.max(sampleRate, this.segmentSamples - overlap);
    const segmentCount = frames <= this.segmentSamples
      ? 1
      : 1 + Math.ceil((frames - this.segmentSamples) / step);
    const accumulate = (seg: SegmentCheckpoint) => {
      for (const { name, pcm } of seg.stems) {
        if (!outputs.has(name)) outputs.set(name, new Float32Array(stereoPcm.length));
        const target = outputs.get(name)!;
        for (let i = 0; i < seg.weights.length; i++) {
          const pos = seg.startFrame + i;
          target[pos * 2] += pcm[i * 2] * seg.weights[i];
          target[pos * 2 + 1] += pcm[i * 2 + 1] * seg.weights[i];
        }
      }
      for (let i = 0; i < seg.weights.length; i++) weight[seg.startFrame + i] += seg.weights[i];
    };
    const resumed = options?.resumeSegments ?? [];
    for (const seg of resumed) accumulate(seg);
    let segmentIndex = resumed.length;
    if (segmentIndex) onProgress(segmentIndex / segmentCount, { segmentIndex, segmentCount });
    for (let start = segmentIndex * step; start < frames; start += step) {
      if (signal?.aborted) throw new Error("Separation cancelled.");
      const end = Math.min(frames, start + this.segmentSamples);
      const segment = stereoPcm.slice(start * 2, end * 2);
      const stems = await this.separateSegment(segment);
      const weights = new Float32Array(end - start);
      for (let i = 0; i < weights.length; i++) {
        let w = 1;
        if (start > 0 && i < overlap) w = Math.min(w, i / overlap);
        if (end < frames && i >= end - start - overlap) {
          w = Math.min(w, (end - start - i) / overlap);
        }
        weights[i] = w;
      }
      const checkpoint: SegmentCheckpoint = {
        segmentIndex, segmentCount, startFrame: start, weights,
        stems: [...stems].map(([name, pcm]) => ({ name, pcm })),
      };
      accumulate(checkpoint);
      segmentIndex++;
      await options?.onCheckpoint?.(checkpoint);
      onProgress(Math.min(1, segmentIndex / segmentCount), { segmentIndex, segmentCount });
      // Duty cycle: yield so the phone UI stays responsive (configurable).
      if (perf.dutyCycleMs > 0 || (options?.heaviness ?? "balanced") !== "max") {
        await new Promise((r) => setTimeout(r, perf.dutyCycleMs));
      }
      if (end >= frames) break;
    }
    onProgress(1, { segmentIndex: segmentCount, segmentCount });
    const result: Stem[] = [];
    for (const [name, pcm] of outputs) {
      for (let i = 0; i < frames; i++) {
        const w = weight[i];
        if (w > 1e-6) {
          pcm[i * 2] /= w;
          pcm[i * 2 + 1] /= w;
        }
      }
      result.push(makeStem(name, pcm, sampleRate));
    }
    return result;
  }
}
