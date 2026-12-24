import { hann } from "./stft";
import { semitonesToFactor } from "./pitch";
import { pcm16ToFloat } from "./pcm16";

/**
 * Fast pitch preview (roadmap #9). The full phase-vocoder render costs
 * RTF ~0.07 on desktop, ~0.2+ on Jon's phone — a 4-minute stem is tens
 * of seconds, so dragging the pitch slider cannot wait for it. Preview
 * instead renders a short window around the playhead with a cheap OLA
 * (overlap-add) granular shifter: resample by the pitch factor, then
 * OLA time-stretch back to the original duration. That is plain
 * copy-add DSP (RTF well under 0.01), so a 12 s window renders in a few
 * ms and the audible pitch follows the slider within the debounce
 * (~90 ms) + crossfade. OLA is phasier than the phase vocoder, so it is
 * labeled a fast preview in the UI; the full-quality render runs in a
 * worker (pitch-worker.ts) and crossfades in when ready, and preview
 * windows chain if playback reaches the window end first.
 */

const GRAIN = 2048;
const ANALYSIS_HOP = 512;

/** OLA time-stretch interleaved stereo by `rate` (>1 = longer/slower). */
export function olaStretchStereo(pcm: Float32Array, rate: number): Float32Array {
  if (rate === 1 || pcm.length < GRAIN * 2) return pcm.slice();
  const frames = Math.floor(pcm.length / 2);
  const synthHop = Math.max(64, Math.round(ANALYSIS_HOP * rate));
  const window = hann(GRAIN);
  const outFrames = Math.round(frames * rate) + GRAIN;
  const out = new Float32Array(outFrames * 2);
  const envelope = new Float32Array(outFrames);
  for (let inPos = 0, outPos = 0; inPos + GRAIN <= frames; inPos += ANALYSIS_HOP, outPos += synthHop) {
    for (let i = 0; i < GRAIN; i++) {
      const w = window[i];
      const o = (outPos + i) * 2;
      const s = (inPos + i) * 2;
      out[o] += pcm[s] * w;
      out[o + 1] += pcm[s + 1] * w;
      envelope[outPos + i] += w;
    }
  }
  const resultFrames = Math.round(frames * rate);
  const result = new Float32Array(resultFrames * 2);
  for (let i = 0; i < resultFrames; i++) {
    const env = envelope[i];
    const scale = env > 1e-4 ? 1 / env : 0;
    result[i * 2] = Math.max(-1, Math.min(1, out[i * 2] * scale));
    result[i * 2 + 1] = Math.max(-1, Math.min(1, out[i * 2 + 1] * scale));
  }
  return result;
}

function resampleStereo(pcm: Float32Array, factor: number): Float32Array {
  const frames = Math.floor(pcm.length / 2);
  const outFrames = Math.max(1, Math.round(frames / factor));
  const out = new Float32Array(outFrames * 2);
  for (let i = 0; i < outFrames; i++) {
    const src = i * factor;
    const idx = Math.min(frames - 1, Math.floor(src));
    const frac = src - idx;
    const next = Math.min(frames - 1, idx + 1);
    for (let ch = 0; ch < 2; ch++) {
      const a = pcm[idx * 2 + ch];
      out[i * 2 + ch] = a + (pcm[next * 2 + ch] - a) * frac;
    }
  }
  return out;
}

/** Fast granular pitch shift (preview quality), duration preserved. */
export function olaPitchShiftStereo(pcm: Float32Array, semitones: number): Float32Array {
  if (semitones === 0) return pcm.slice();
  const factor = semitonesToFactor(semitones);
  return olaStretchStereo(resampleStereo(pcm, factor), factor);
}

export interface PreviewWindow {
  /** Song-second where the window PCM starts. */
  startSec: number;
  /** Song-second where it ends (start + frames/sampleRate at tempo 1). */
  endSec: number;
}

/**
 * Window around the playhead: starts a little before it (so the
 * crossfade swap never needs audio from the past) and runs
 * `windowSec` ahead. Near the song end it slides back so the window
 * stays full-length when possible.
 */
export function planPreviewWindow(
  positionSec: number,
  durationSec: number,
  windowSec = 12,
  leadInSec = 1,
): PreviewWindow {
  const start = Math.max(0, Math.min(positionSec - leadInSec, Math.max(0, durationSec - windowSec)));
  return { startSec: start, endSec: Math.min(durationSec, start + windowSec) };
}

/**
 * Render the preview window for one stem at the effective pitch/tempo.
 * Tempo is folded in with the same OLA stretch (pitch preserved), so
 * the returned PCM plays at bufferScale 1/tempo like full renders.
 */
export function renderPreviewWindow(
  pcm: Float32Array | Int16Array,
  sampleRate: number,
  semitones: number,
  tempo: number,
  window: PreviewWindow,
): Float32Array {
  const startFrame = Math.max(0, Math.floor(window.startSec * sampleRate));
  const endFrame = Math.min(Math.floor(pcm.length / 2), Math.ceil(window.endSec * sampleRate));
  const raw = pcm.slice(startFrame * 2, Math.max(startFrame, endFrame) * 2);
  const slice = raw instanceof Int16Array ? pcm16ToFloat(raw) : raw;
  let rendered = olaPitchShiftStereo(slice, semitones);
  if (tempo !== 1) rendered = olaStretchStereo(rendered, 1 / tempo);
  return rendered;
}

/**
 * Small LRU for preview windows. Key = stem + effective semitones +
 * tempo + window start (rounded to 0.5 s so tiny playhead moves reuse);
 * any pitch/tempo change is a different key, and `invalidate` drops a
 * stem's windows outright (new separation, project load, reset).
 */
export class PreviewCache {
  private entries = new Map<string, { pcm: Float32Array; window: PreviewWindow }>();
  constructor(private capacity = 6) {}

  static key(stemName: string, semitones: number, tempo: number, startSec: number): string {
    return `${stemName}|${semitones}|${tempo}|${Math.floor(startSec * 2) / 2}`;
  }

  get(key: string): { pcm: Float32Array; window: PreviewWindow } | null {
    const hit = this.entries.get(key);
    if (!hit) return null;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(key: string, value: { pcm: Float32Array; window: PreviewWindow }): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  invalidate(stemName?: string): void {
    if (!stemName) { this.entries.clear(); return; }
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(`${stemName}|`)) this.entries.delete(key);
    }
  }

  get size(): number { return this.entries.size; }
}
