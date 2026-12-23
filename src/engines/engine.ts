import type { AudioModel, Stem } from "../types";
import type { ModelStore } from "../storage/modelStore";

/** Separation engine contract. New models implement this; UI never knows internals. */
export interface SeparateOptions {
  /** eco: half overlap + yield to UI between segments (phone stays usable);
   *  balanced: default; max: full overlap, no yielding. */
  heaviness?: "eco" | "balanced" | "max";
}

export interface SeparationEngine {
  readonly modelId: string;
  separate(
    stereoPcm: Float32Array,
    sampleRate: number,
    onProgress: (fraction: number) => void,
    signal?: AbortSignal,
    options?: SeparateOptions,
  ): Promise<Stem[]>;
  dispose(): Promise<void>;
}

export type EngineFactory = (model: AudioModel, store: ModelStore) => Promise<SeparationEngine>;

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
    onProgress: (fraction: number) => void,
    signal?: AbortSignal,
    options?: SeparateOptions,
  ): Promise<Stem[]> {
    const heaviness = options?.heaviness ?? "balanced";
    const overlap = heaviness === "eco" ? Math.floor(this.overlapSamples / 2) : this.overlapSamples;
    const frames = stereoPcm.length / 2;
    if (frames === 0) throw new Error("No audio to separate.");
    const outputs = new Map<string, Float32Array>();
    const weight = new Float32Array(frames);
    const step = Math.max(sampleRate, this.segmentSamples - overlap);
    const segmentCount = Math.max(1, Math.ceil(frames / step));
    let segmentIndex = 0;
    for (let start = 0; start < frames; start += step) {
      if (signal?.aborted) throw new Error("Separation cancelled.");
      const end = Math.min(frames, start + this.segmentSamples);
      const segment = stereoPcm.slice(start * 2, end * 2);
      const stems = await this.separateSegment(segment);
      for (const [name, pcm] of stems) {
        if (!outputs.has(name)) outputs.set(name, new Float32Array(stereoPcm.length));
        const target = outputs.get(name)!;
        for (let i = 0; i < end - start; i++) {
          let w = 1;
          if (start > 0 && i < overlap) w = Math.min(w, i / overlap);
          if (end < frames && i >= end - start - overlap) {
            w = Math.min(w, (end - start - i) / overlap);
          }
          const pos = start + i;
          target[pos * 2] += pcm[i * 2] * w;
          target[pos * 2 + 1] += pcm[i * 2 + 1] * w;
          if (name === [...stems.keys()][0]) weight[pos] += w;
        }
      }
      segmentIndex++;
      onProgress(Math.min(1, segmentIndex / segmentCount));
      // Eco/balanced yield so the phone UI stays responsive during generation.
      if (heaviness !== "max") await new Promise((r) => setTimeout(r, heaviness === "eco" ? 30 : 0));
      if (end >= frames) break;
    }
    onProgress(1);
    const result: Stem[] = [];
    for (const [name, pcm] of outputs) {
      for (let i = 0; i < frames; i++) {
        const w = weight[i];
        if (w > 1e-6) {
          pcm[i * 2] /= w;
          pcm[i * 2 + 1] /= w;
        }
      }
      result.push({ name, pcm, sampleRate });
    }
    return result;
  }
}
