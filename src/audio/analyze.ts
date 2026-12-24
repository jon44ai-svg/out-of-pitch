import { fft, hann } from "./stft";

/**
 * Key + BPM detection (roadmap #7). Pure TS, no deps, worker-friendly:
 * one STFT pass over a capped slice of the song feeds both detectors.
 *
 * BPM: spectral-flux onset envelope -> autocorrelation over lags for
 * 60-180 BPM with a log-normal tempo prior (centre 120) for octave
 * disambiguation. Confidence = normalized autocorrelation at the peak,
 * discounted when a competing peak is nearly as strong.
 *
 * Key: chromagram (magnitude folded to 12 pitch classes, 55 Hz-4 kHz)
 * correlated against Krumhansl-Schmuckler major/minor profiles for all
 * 24 keys. Confidence from the correlation value + margin over the
 * runner-up (relative major/minor confusion is the classic failure, so
 * a small margin is honestly reported as low confidence).
 *
 * Honesty contract: silence / too-short / atonal input returns nulls
 * with confidence 0 rather than a made-up key or tempo.
 */

export interface KeyEstimate {
  /** Pitch class 0=C .. 11=B. */
  tonic: number;
  mode: "major" | "minor";
  /** e.g. "A minor", "F# major". */
  name: string;
  /** 0..1 */
  confidence: number;
}

export interface SongAnalysis {
  bpm: number | null;
  bpmConfidence: number;
  key: KeyEstimate | null;
  /** Seconds of audio actually analysed. */
  analyzedSec: number;
}

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] as const;

export function keyName(tonic: number, mode: "major" | "minor"): string {
  return `${NOTE_NAMES[((tonic % 12) + 12) % 12]} ${mode}`;
}

/**
 * Semitone shift that moves `fromTonic` to `toTonic` by the shortest
 * path, in [-6, +6]. Transposition cannot change major<->minor; the
 * caller warns when modes differ (tonic still moves as requested).
 */
export function transposeShift(fromTonic: number, toTonic: number): number {
  let diff = (((toTonic - fromTonic) % 12) + 12) % 12;
  if (diff > 6) diff -= 12;
  return diff;
}

const N_FFT = 2048;
const HOP = 512;
const MAX_ANALYZE_SEC = 90;
const MIN_ANALYZE_SEC = 8;

// Krumhansl-Schmuckler key profiles (Krumhansl & Kessler 1982).
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function correlation(a: number[], b: number[]): number {
  const n = a.length;
  const meanA = a.reduce((s, v) => s + v, 0) / n;
  const meanB = b.reduce((s, v) => s + v, 0) / n;
  let num = 0, denA = 0, denB = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - meanA) * (b[i] - meanB);
    denA += (a[i] - meanA) ** 2;
    denB += (b[i] - meanB) ** 2;
  }
  return denA > 0 && denB > 0 ? num / Math.sqrt(denA * denB) : 0;
}

export function estimateKey(chroma: number[]): KeyEstimate | null {
  const total = chroma.reduce((s, v) => s + v, 0);
  if (!(total > 0)) return null;
  const scored: { tonic: number; mode: "major" | "minor"; score: number }[] = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const mode of ["major", "minor"] as const) {
      const profile = mode === "major" ? MAJOR_PROFILE : MINOR_PROFILE;
      const rotated = profile.map((_, i) => chroma[(tonic + i) % 12]);
      scored.push({ tonic, mode, score: correlation(rotated, profile) });
    }
  }
  scored.sort((x, y) => y.score - x.score);
  const best = scored[0];
  const margin = best.score - scored[1].score;
  // Correlation ~0.9 + clear margin = confident; ~0.5 or a near-tie
  // (relative major/minor) = low. Clamp into 0..1.
  const confidence = Math.max(0, Math.min(1,
    ((best.score - 0.35) / 0.6) * 0.7 + Math.min(1, margin / 0.25) * 0.3));
  return { tonic: best.tonic, mode: best.mode, name: keyName(best.tonic, best.mode), confidence };
}

export function estimateBpm(onset: Float32Array, framesPerSec: number):
  { bpm: number | null; confidence: number } {
  const n = onset.length;
  if (n < framesPerSec * MIN_ANALYZE_SEC) return { bpm: null, confidence: 0 };
  // Remove DC / slow drift so autocorrelation measures periodicity.
  let mean = 0;
  for (const v of onset) mean += v;
  mean /= n;
  const env = new Float32Array(n);
  let energy = 0;
  for (let i = 0; i < n; i++) { env[i] = onset[i] - mean; energy += env[i] * env[i]; }
  if (energy <= 1e-12) return { bpm: null, confidence: 0 };

  const minLag = Math.floor((60 / 180) * framesPerSec);
  const maxLag = Math.ceil((60 / 60) * framesPerSec);
  const autocorr = (lag: number): number => {
    let sum = 0;
    for (let i = 0; i + lag < n; i++) sum += env[i] * env[i + lag];
    return sum / energy; // 1.0 at lag 0
  };
  // Score candidate tempos on a 0.5 BPM grid, interpolating the
  // autocorrelation between integer lags; prior favours ~120 BPM so
  // 70 vs 140 (octave) resolves to the more musical reading.
  const lagScores = new Map<number, number>();
  const scoreAtLag = (lag: number): number => {
    const lo = Math.floor(lag), frac = lag - lo;
    for (const l of [lo, lo + 1]) if (!lagScores.has(l)) lagScores.set(l, autocorr(l));
    return lagScores.get(lo)! * (1 - frac) + lagScores.get(lo + 1)! * frac;
  };
  let best = { bpm: 0, score: -Infinity, raw: 0 };
  const scores: { bpm: number; score: number }[] = [];
  for (let bpm = 60; bpm <= 180; bpm += 0.5) {
    const lag = (60 / bpm) * framesPerSec;
    if (lag < minLag - 1 || lag > maxLag + 1) continue;
    const raw = scoreAtLag(lag);
    // Harmonic support: a true beat also correlates at 2x the period.
    const harmonic = lag * 2 < n / 2 ? scoreAtLag(lag * 2) : 0;
    const prior = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    const score = (raw + 0.35 * Math.max(0, harmonic)) * (0.55 + 0.45 * prior);
    scores.push({ bpm, score });
    if (score > best.score) best = { bpm, score, raw };
  }
  if (!best.bpm || best.raw <= 0.02) return { bpm: null, confidence: 0 };
  // Confidence: peak strength, discounted by the strongest competitor
  // that is not a harmonic (half/double) of the winner.
  let competitor = 0;
  for (const s of scores) {
    const ratio = s.bpm / best.bpm;
    if (Math.abs(ratio - 1) < 0.06 || Math.abs(ratio - 2) < 0.06 || Math.abs(ratio - 0.5) < 0.06) continue;
    competitor = Math.max(competitor, s.score);
  }
  const prominence = best.score > 0 ? Math.max(0, 1 - competitor / best.score) : 0;
  const confidence = Math.max(0, Math.min(1,
    Math.min(1, best.raw / 0.45) * 0.65 + prominence * 0.35));
  return { bpm: Math.round(best.bpm * 2) / 2, confidence };
}

/**
 * Analyse interleaved stereo PCM. Analyses at most MAX_ANALYZE_SEC,
 * starting 10% in for long songs (skips intros/fade-ins).
 */
export function analyzeSong(pcm: Float32Array, sampleRate: number): SongAnalysis {
  const frames = Math.floor(pcm.length / 2);
  const durationSec = frames / sampleRate;
  if (durationSec < MIN_ANALYZE_SEC) {
    return { bpm: null, bpmConfidence: 0, key: null, analyzedSec: durationSec };
  }
  const analyzeSec = Math.min(durationSec, MAX_ANALYZE_SEC);
  const startSec = durationSec > MAX_ANALYZE_SEC ? durationSec * 0.1 : 0;
  const startFrame = Math.floor(startSec * sampleRate);
  const monoFrames = Math.floor(analyzeSec * sampleRate);
  const mono = new Float32Array(monoFrames);
  let peak = 0;
  for (let i = 0; i < monoFrames; i++) {
    const idx = (startFrame + i) * 2;
    mono[i] = ((pcm[idx] ?? 0) + (pcm[idx + 1] ?? 0)) / 2;
    peak = Math.max(peak, Math.abs(mono[i]));
  }
  if (peak < 1e-4) return { bpm: null, bpmConfidence: 0, key: null, analyzedSec: analyzeSec };

  const window = hann(N_FFT);
  const bins = N_FFT / 2 + 1;
  const frameCount = Math.max(1, Math.floor((monoFrames - N_FFT) / HOP));
  const onset = new Float32Array(frameCount);
  const chroma = new Array(12).fill(0) as number[];
  // Pitch-class lookup per bin, -1 = ignore (below 55 Hz / above 4 kHz).
  const binClass = new Int8Array(bins).fill(-1);
  for (let bin = 1; bin < bins; bin++) {
    const freq = (bin * sampleRate) / N_FFT;
    if (freq < 55 || freq > 4000) continue;
    const midi = Math.round(69 + 12 * Math.log2(freq / 440));
    binClass[bin] = ((midi % 12) + 12) % 12;
  }
  let prevMag: Float32Array | null = null;
  const re = new Float64Array(N_FFT);
  const im = new Float64Array(N_FFT);
  for (let frame = 0; frame < frameCount; frame++) {
    const start = frame * HOP;
    for (let i = 0; i < N_FFT; i++) {
      re[i] = (mono[start + i] ?? 0) * window[i];
      im[i] = 0;
    }
    fft(re, im, false);
    const mag = new Float32Array(bins);
    let flux = 0;
    for (let bin = 0; bin < bins; bin++) {
      mag[bin] = Math.hypot(re[bin], im[bin]);
      if (prevMag && binClass[bin] >= 0) {
        const diff = mag[bin] - prevMag[bin];
        if (diff > 0) flux += diff;
      }
    }
    onset[frame] = flux;
    // Chroma every 2nd frame is plenty and halves the fold cost.
    if (frame % 2 === 0) {
      for (let bin = 1; bin < bins; bin++) {
        const pc = binClass[bin];
        if (pc >= 0) chroma[pc] += mag[bin];
      }
    }
    prevMag = mag;
  }
  const { bpm, confidence } = estimateBpm(onset, sampleRate / HOP);
  return { bpm, bpmConfidence: confidence, key: estimateKey(chroma), analyzedSec: analyzeSec };
}

export function confidenceLabel(confidence: number): string {
  return confidence >= 0.65 ? "" : confidence >= 0.4 ? " (uncertain)" : " (low confidence)";
}
