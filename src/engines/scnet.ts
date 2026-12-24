import { makeStem } from "../audio/pcm16";
import type { AudioModel, Stem } from "../types";
import { fft } from "../audio/stft";
import { perfFor, type ProgressDetail, type SeparateOptions, type ModelFileReader, type SeparationEngine } from "./engine";
import type { SegmentCheckpoint } from "../storage/checkpoint";
import { createSession, runModel, type OrtSession } from "./ort";

/**
 * SCNet / SCNet-large 4-stem separation (audiojs int8 ONNX, MIT weights),
 * pipeline ported from Music-Source-Separation-Training's `demix()` as
 * @audio/neural-separate documents it:
 * - whole input normalized by its mean/std (mean not added back, so the
 *   stems sum to the input less its DC);
 * - 11 s segments (485,100 samples @44.1 kHz) starting every `step` of a
 *   segment (0.25 reference = each sample heard in four segments;
 *   eco 0.5 = half the runs, ~0.1 dB cost), weighted by a window fading
 *   linearly over a tenth of the segment (first/last segment: no
 *   fade-in/fade-out);
 * - long inputs reflected out by (segment - step) on each side first;
 *   a segment running past the end is reflected when more than half of
 *   it is input, zero-padded when not;
 * - per segment: zero-pad right by 1,300 samples to 486,400
 *   (SCNet.forward), then the model's STFT: n_fft 4096, hop 1024, no
 *   window, scaled 1/sqrt(4096), centered with reflect padding ->
 *   476 frames. Graph: mix_spec [1,4,2049,476]
 *   (L re, L im, R re, R im) -> stems_spec [1,16,2049,476]
 *   (drums, bass, other, vocals; each L re, L im, R re, R im).
 */
export const SCNET_SEGMENT_SAMPLES = 485100; // 11 s @ 44.1 kHz
export const SCNET_FRAMES = 476;
export const SCNET_BINS = 2049;
export const SCNET_STEMS = ["drums", "bass", "other", "vocals"] as const;
const N_FFT = 4096;
const HOP = 1024;
const PADDED_SAMPLES = 486400; // segment zero-padded right by 1,300 (SCNet.forward)
const SCALE = 1 / Math.sqrt(N_FFT);

/** Segment step fraction from resolved perf config (perf.json/Settings). */
export function scnetStepFraction(
  heaviness: SeparateOptions["heaviness"],
  perf?: SeparateOptions["perf"],
): number {
  return perfFor({ heaviness, perf }).stepFraction;
}

/** Reflect index into [0, length) without repeating the endpoint (torch reflect). */
export function reflectIndex(index: number, length: number): number {
  if (length <= 1) return 0;
  const period = 2 * (length - 1);
  let i = ((index % period) + period) % period;
  if (i >= length) i = period - i;
  return i;
}

/**
 * Pack one stereo segment (interleaved, SCNET_SEGMENT_SAMPLES frames)
 * into the graph input [1,4,2049,476]. Exported for tests/perf.
 */
export function packScnetSegment(segment: Float32Array): Float32Array {
  const input = new Float32Array(4 * SCNET_BINS * SCNET_FRAMES);
  const re = new Float64Array(N_FFT);
  const im = new Float64Array(N_FFT);
  for (let ch = 0; ch < 2; ch++) {
    for (let frame = 0; frame < SCNET_FRAMES; frame++) {
      const start = frame * HOP - N_FFT / 2; // centered
      for (let i = 0; i < N_FFT; i++) {
        // Reflect only the centering pad of the 486,400-sample padded
        // segment; samples past 485,100 inside it are the zero pad.
        const idx = reflectIndex(start + i, PADDED_SAMPLES);
        re[i] = (idx < SCNET_SEGMENT_SAMPLES ? segment[idx * 2 + ch] : 0) * SCALE;
        im[i] = 0;
      }
      fft(re, im, false);
      const reBase = (ch * 2) * SCNET_BINS * SCNET_FRAMES;
      const imBase = (ch * 2 + 1) * SCNET_BINS * SCNET_FRAMES;
      for (let bin = 0; bin < SCNET_BINS; bin++) {
        input[reBase + bin * SCNET_FRAMES + frame] = re[bin];
        input[imBase + bin * SCNET_FRAMES + frame] = im[bin];
      }
    }
  }
  return input;
}

/**
 * Unpack graph output [1,16,2049,476] into 4 stereo stems (interleaved,
 * SCNET_SEGMENT_SAMPLES frames each, SCNET_STEMS order) via iSTFT
 * (no window, inverse of the centered/scaled STFT above).
 */
export function unpackScnetSegment(output: Float32Array): Map<string, Float32Array> {
  const expected = 16 * SCNET_BINS * SCNET_FRAMES;
  if (output.length < expected) {
    throw new Error(`SCNet model returned unexpected output size (${output.length} < ${expected}).`);
  }
  const result = new Map<string, Float32Array>();
  const re = new Float64Array(N_FFT);
  const im = new Float64Array(N_FFT);
  for (let s = 0; s < SCNET_STEMS.length; s++) {
    const channels: Float32Array[] = [];
    for (let ch = 0; ch < 2; ch++) {
      const acc = new Float64Array(PADDED_SAMPLES + N_FFT);
      const envelope = new Float64Array(PADDED_SAMPLES + N_FFT);
      const reBase = (s * 4 + ch * 2) * SCNET_BINS * SCNET_FRAMES;
      const imBase = (s * 4 + ch * 2 + 1) * SCNET_BINS * SCNET_FRAMES;
      for (let frame = 0; frame < SCNET_FRAMES; frame++) {
        for (let bin = 0; bin < SCNET_BINS; bin++) {
          re[bin] = output[reBase + bin * SCNET_FRAMES + frame];
          im[bin] = output[imBase + bin * SCNET_FRAMES + frame];
        }
        for (let bin = 1; bin < N_FFT / 2; bin++) {
          re[N_FFT - bin] = re[bin];
          im[N_FFT - bin] = -im[bin];
        }
        fft(re, im, true); // includes 1/N_FFT
        const start = frame * HOP;
        for (let i = 0; i < N_FFT; i++) {
          // Undo the 1/sqrt(N_FFT) forward scale; envelope (frame count
          // per sample, no window) divides out the overlap-add gain.
          acc[start + i] += re[i] / SCALE;
          envelope[start + i] += 1;
        }
      }
      const channel = new Float32Array(SCNET_SEGMENT_SAMPLES);
      for (let i = 0; i < SCNET_SEGMENT_SAMPLES; i++) {
        const idx = i + N_FFT / 2; // undo centering
        channel[i] = envelope[idx] > 0 ? acc[idx] / envelope[idx] : 0;
      }
      channels.push(channel);
    }
    const pcm = new Float32Array(SCNET_SEGMENT_SAMPLES * 2);
    for (let i = 0; i < SCNET_SEGMENT_SAMPLES; i++) {
      pcm[i * 2] = channels[0][i];
      pcm[i * 2 + 1] = channels[1][i];
    }
    result.set(SCNET_STEMS[s], pcm);
  }
  return result;
}

class ScnetEngine implements SeparationEngine {
  readonly modelId: string;

  constructor(modelId: string, private readonly session: OrtSession) {
    this.modelId = modelId;
  }

  async separate(
    stereoPcm: Float32Array,
    sampleRate: number,
    onProgress: (fraction: number, detail?: ProgressDetail) => void,
    signal?: AbortSignal,
    options?: SeparateOptions,
  ): Promise<Stem[]> {
    if (sampleRate !== 44100) {
      throw new Error(`SCNet needs 44.1 kHz audio (got ${sampleRate} Hz).`);
    }
    const frames = stereoPcm.length / 2;
    if (frames === 0) throw new Error("No audio to separate.");
    const perf = perfFor(options);
    const step = Math.round(SCNET_SEGMENT_SAMPLES * perf.stepFraction);

    // demix() normalization: mean/std of the mono mix, applied to both
    // channels; mean not added back to any stem.
    let mean = 0;
    for (let i = 0; i < frames; i++) mean += (stereoPcm[i * 2] + stereoPcm[i * 2 + 1]) / 2;
    mean /= frames;
    let variance = 0;
    for (let i = 0; i < frames; i++) {
      const mono = (stereoPcm[i * 2] + stereoPcm[i * 2 + 1]) / 2;
      variance += (mono - mean) * (mono - mean);
    }
    const std = Math.sqrt(variance / frames) || 1;
    const normalized = new Float32Array(stereoPcm.length);
    for (let i = 0; i < stereoPcm.length; i++) normalized[i] = (stereoPcm[i] - mean) / std;

    // Long inputs are reflected out by (segment - step) on each side.
    const pad = frames > 2 * (SCNET_SEGMENT_SAMPLES - step) ? SCNET_SEGMENT_SAMPLES - step : 0;
    const reflectPastEnd = frames > SCNET_SEGMENT_SAMPLES / 2;
    const sampleAt = (frame: number, ch: number): number => {
      if (frame >= 0 && frame < frames) return normalized[frame * 2 + ch];
      if (pad > 0 || reflectPastEnd) return normalized[reflectIndex(frame, frames) * 2 + ch];
      return 0;
    };

    const starts: number[] = [];
    for (let start = -pad; ; start += step) {
      starts.push(start);
      if (start + SCNET_SEGMENT_SAMPLES >= frames + pad) break;
    }

    const outputs = new Map<string, Float32Array>(
      SCNET_STEMS.map((name) => [name, new Float32Array(stereoPcm.length)]),
    );
    const weight = new Float32Array(frames);
    const fade = Math.floor(SCNET_SEGMENT_SAMPLES / 10);

    const accumulate = (seg: SegmentCheckpoint) => {
      for (let i = 0; i < SCNET_SEGMENT_SAMPLES; i++) {
        const pos = seg.startFrame + i;
        if (pos < 0 || pos >= frames) continue;
        weight[pos] += seg.weights[i];
        for (const { name, pcm } of seg.stems) {
          const target = outputs.get(name)!;
          target[pos * 2] += pcm[i * 2] * seg.weights[i];
          target[pos * 2 + 1] += pcm[i * 2 + 1] * seg.weights[i];
        }
      }
    };
    const resumed = options?.resumeSegments ?? [];
    for (const seg of resumed) accumulate(seg);
    if (resumed.length) {
      onProgress(resumed.length / starts.length,
        { segmentIndex: resumed.length, segmentCount: starts.length });
    }
    for (let segIdx = resumed.length; segIdx < starts.length; segIdx++) {
      if (signal?.aborted) throw new Error("Separation cancelled.");
      const start = starts[segIdx];
      const segment = new Float32Array(SCNET_SEGMENT_SAMPLES * 2);
      for (let i = 0; i < SCNET_SEGMENT_SAMPLES; i++) {
        segment[i * 2] = sampleAt(start + i, 0);
        segment[i * 2 + 1] = sampleAt(start + i, 1);
      }
      const input = packScnetSegment(segment);
      const output = await runModel(this.session, input, [1, 4, SCNET_BINS, SCNET_FRAMES]);
      const stems = unpackScnetSegment(output);
      const first = segIdx === 0;
      const last = segIdx === starts.length - 1;
      const weights = new Float32Array(SCNET_SEGMENT_SAMPLES);
      for (let i = 0; i < SCNET_SEGMENT_SAMPLES; i++) {
        let w = 1;
        if (!first && i < fade) w = Math.min(w, i / (fade - 1));
        if (!last && i >= SCNET_SEGMENT_SAMPLES - fade) {
          w = Math.min(w, (SCNET_SEGMENT_SAMPLES - 1 - i) / (fade - 1));
        }
        weights[i] = w;
      }
      const checkpoint: SegmentCheckpoint = {
        segmentIndex: segIdx, segmentCount: starts.length, startFrame: start, weights,
        stems: [...stems].map(([name, pcm]) => ({ name, pcm })),
      };
      accumulate(checkpoint);
      await options?.onCheckpoint?.(checkpoint);
      onProgress(Math.min(1, (segIdx + 1) / starts.length),
        { segmentIndex: segIdx + 1, segmentCount: starts.length });
      if (perf.dutyCycleMs > 0 || (options?.heaviness ?? "balanced") !== "max") {
        await new Promise((r) => setTimeout(r, perf.dutyCycleMs));
      }
    }
    onProgress(1, { segmentIndex: starts.length, segmentCount: starts.length });

    return SCNET_STEMS.map((name) => {
      const pcm = outputs.get(name)!;
      for (let i = 0; i < frames; i++) {
        const w = weight[i];
        if (w > 1e-6) {
          pcm[i * 2] = clamp((pcm[i * 2] / w) * std);
          pcm[i * 2 + 1] = clamp((pcm[i * 2 + 1] / w) * std);
        }
      }
      return makeStem(name, pcm, sampleRate);
    });
  }

  async dispose(): Promise<void> {
    await this.session.release().catch(() => undefined);
  }
}

function clamp(v: number): number {
  return Math.max(-1, Math.min(1, v));
}

export async function createScnetEngine(model: AudioModel, store: ModelFileReader): Promise<ScnetEngine> {
  if (model.stems?.length && model.stems.join("|") !== SCNET_STEMS.join("|")) {
    throw new Error(
      `${model.name}: catalog stems (${model.stems.join("|")}) do not match SCNet graph order (${SCNET_STEMS.join("|")}).`,
    );
  }
  const file = model.files.find((f) => f.name.endsWith(".onnx")) ?? model.files[0];
  if (!file) throw new Error(`${model.name}: no model file in catalog.`);
  const bytes = await store.readFile(model.id, file.name);
  if (!bytes) throw new Error(`${model.name} is not downloaded yet.`);
  return new ScnetEngine(model.id, await createSession(bytes));
}
