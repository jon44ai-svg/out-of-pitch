import { fft, hann } from "./stft";

/**
 * Built-in pitch shifter: phase-vocoder time-stretch + resample.
 * v0.7.38 quality pass (Jon: robotic/unappealing at ±2-4 st):
 * - 4096 FFT / 512 hop (was 2048/512): finer harmonic resolution,
 *   less phasiness on vocals; still worker-rendered.
 * - Identity phase locking (Laroche/Dolson): only spectral peaks
 *   advance by their true frequency; neighbouring bins keep their
 *   phase offset to the peak, preserving vertical coherence — the
 *   main cure for the robotic/chorusy vocoder sound.
 * - Stereo-coherent: peaks/phase advance computed on the mid
 *   channel and the same rotation applied to L and R, so the
 *   inter-channel phase (stereo image) survives the shift.
 * - Transient phase reset: onset frames reset synthesis phase to
 *   the analysis phase, reducing pre-echo/smearing of attacks.
 * - Cubic (Catmull-Rom) resample instead of linear.
 * Rubber Band (better formants, GPL/commercial) can still replace
 * this behind the same interface once licensing is decided.
 */

export function semitonesToFactor(semitones: number): number {
  return Math.pow(2, semitones / 12);
}

const N_FFT = 4096;
const HOP = 512;

interface ChannelSpec { mag: Float64Array[]; phase: Float64Array[]; re: Float64Array[]; im: Float64Array[] }

function analyze(signal: Float32Array, window: Float32Array, frameCount: number, bins: number): ChannelSpec {
  const mag: Float64Array[] = [];
  const phase: Float64Array[] = [];
  const res: Float64Array[] = [];
  const ims: Float64Array[] = [];
  for (let frame = 0; frame < frameCount; frame++) {
    const re = new Float64Array(N_FFT);
    const im = new Float64Array(N_FFT);
    const start = frame * HOP;
    for (let i = 0; i < N_FFT; i++) {
      const idx = start + i;
      if (idx < signal.length) re[i] = signal[idx] * window[i];
    }
    fft(re, im, false);
    const m = new Float64Array(bins);
    const p = new Float64Array(bins);
    for (let bin = 0; bin < bins; bin++) {
      m[bin] = Math.hypot(re[bin], im[bin]);
      p[bin] = Math.atan2(im[bin], re[bin]);
    }
    mag.push(m); phase.push(p); res.push(re.slice(0, bins)); ims.push(im.slice(0, bins));
  }
  return { mag, phase, re: res, im: ims };
}

/** Peak bins of a magnitude frame + each bin's owning peak (nearest). */
function peakOwners(mag: Float64Array, bins: number): { peaks: number[]; owner: Int32Array } {
  const peaks: number[] = [];
  for (let bin = 1; bin < bins - 1; bin++) {
    if (mag[bin] > mag[bin - 1] && mag[bin] >= mag[bin + 1] && mag[bin] > 1e-6) peaks.push(bin);
  }
  if (!peaks.length) peaks.push(1);
  const owner = new Int32Array(bins);
  let pi = 0;
  for (let bin = 0; bin < bins; bin++) {
    while (pi < peaks.length - 1 && Math.abs(peaks[pi + 1] - bin) < Math.abs(peaks[pi] - bin)) pi++;
    owner[bin] = peaks[pi];
  }
  return { peaks, owner };
}

function wrapPi(x: number): number {
  return x - 2 * Math.PI * Math.round(x / (2 * Math.PI));
}

/**
 * Time-stretch interleaved stereo by `rate` (>1 longer, pitch kept),
 * channels phase-locked together via the mid channel.
 */
function timeStretchStereoPcm(pcm: Float32Array, rate: number): Float32Array {
  const frames = Math.floor(pcm.length / 2);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = pcm[i * 2]; right[i] = pcm[i * 2 + 1];
  }
  const window = hann(N_FFT);
  const bins = N_FFT / 2 + 1;
  const frameCount = Math.max(1, Math.ceil(frames / HOP));
  const specL = analyze(left, window, frameCount, bins);
  const specR = analyze(right, window, frameCount, bins);
  // Mid spectrum = average of L/R complex spectra (no third FFT pass).
  const specM: ChannelSpec = { mag: [], phase: [], re: [], im: [] };
  for (let f = 0; f < frameCount; f++) {
    const m = new Float64Array(bins); const ph = new Float64Array(bins);
    for (let bin = 0; bin < bins; bin++) {
      const re = (specL.re[f][bin] + specR.re[f][bin]) / 2;
      const im = (specL.im[f][bin] + specR.im[f][bin]) / 2;
      m[bin] = Math.hypot(re, im); ph[bin] = Math.atan2(im, re);
    }
    specM.mag.push(m); specM.phase.push(ph);
  }

  // Transient frames: mid energy jump vs previous frame.
  const energy = specM.mag.map((m) => m.reduce((s, v) => s + v * v, 0));
  const isTransient = energy.map((e, i) => i > 0 && e > energy[i - 1] * 2.2 && e > 1e-4);

  const outFrames = Math.max(1, Math.round(frameCount * rate));
  const expectedAdvance = (2 * Math.PI * HOP) / N_FFT;
  const sumPhase = new Float64Array(bins); // mid synthesis phase (peaks advance, rest locked)
  sumPhase.set(specM.phase[0]);
  let prevSrcFrame = 0;
  const outLength = outFrames * HOP + N_FFT;
  const outL = new Float64Array(outLength);
  const outR = new Float64Array(outLength);
  const envelope = new Float64Array(outLength);

  for (let outFrame = 0; outFrame < outFrames; outFrame++) {
    const srcPos = outFrame / rate;
    const srcFrame = Math.min(frameCount - 1, Math.floor(srcPos));
    const frac = srcPos - srcFrame;
    const nextFrame = Math.min(frameCount - 1, srcFrame + 1);

    if (outFrame > 0) {
      if (isTransient[srcFrame] && srcFrame !== prevSrcFrame) {
        // Attack: reset to analysis phase — keeps transients sharp.
        sumPhase.set(specM.phase[srcFrame]);
      } else {
        const { peaks, owner } = peakOwners(specM.mag[srcFrame], bins);
        const peakPhase = new Float64Array(bins);
        for (const peak of peaks) {
          // Instantaneous frequency from the analysis frame pair.
          // (Old code diffed against the previous *output* frame's
          // source: when rate>1 repeats a source frame the delta was
          // garbage, cancelling energy — RMS halved, robotic phasiness.)
          const delta = wrapPi(specM.phase[nextFrame][peak] - specM.phase[srcFrame][peak]
            - peak * expectedAdvance);
          const trueFreq = peak * expectedAdvance + delta;
          peakPhase[peak] = sumPhase[peak] + trueFreq; // synth hop = analysis hop: full advance keeps pitch; dividing by rate (old code) detuned every frame
        }
        for (let bin = 0; bin < bins; bin++) {
          const peak = owner[bin];
          // Identity locking: bin keeps its analysis offset to its peak.
          sumPhase[bin] = peakPhase[peak]
            + wrapPi(specM.phase[srcFrame][bin] - specM.phase[srcFrame][peak]);
        }
      }
    }
    prevSrcFrame = srcFrame;

    for (const [spec, out] of [[specL, outL], [specR, outR]] as const) {
      const re = new Float64Array(N_FFT);
      const im = new Float64Array(N_FFT);
      for (let bin = 0; bin < bins; bin++) {
        const mag = spec.mag[srcFrame][bin] * (1 - frac) + spec.mag[nextFrame][bin] * frac;
        // Same rotation as mid, preserving L/R phase difference.
        const phase = sumPhase[bin]
          + wrapPi(spec.phase[srcFrame][bin] - specM.phase[srcFrame][bin]);
        re[bin] = mag * Math.cos(phase);
        im[bin] = mag * Math.sin(phase);
      }
      for (let bin = 1; bin < N_FFT / 2; bin++) {
        re[N_FFT - bin] = re[bin];
        im[N_FFT - bin] = -im[bin];
      }
      fft(re, im, true);
      const start = outFrame * HOP;
      for (let i = 0; i < N_FFT; i++) {
        const idx = start + i;
        if (idx < outLength) out[idx] += re[i] * window[i];
      }
    }
    const start = outFrame * HOP;
    for (let i = 0; i < N_FFT; i++) {
      const idx = start + i;
      if (idx < outLength) envelope[idx] += window[i] * window[i];
    }
  }

  const resultFrames = Math.round(frames * rate);
  const result = new Float32Array(resultFrames * 2);
  for (let i = 0; i < resultFrames; i++) {
    const env = envelope[i] > 1e-8 ? envelope[i] : 1;
    result[i * 2] = outL[i] / env;
    result[i * 2 + 1] = outR[i] / env;
  }
  return result;
}

function cubicResampleStereo(pcm: Float32Array, factor: number, outFrames: number): Float32Array {
  const frames = Math.floor(pcm.length / 2);
  const out = new Float32Array(outFrames * 2);
  const at = (idx: number, ch: number) =>
    pcm[Math.max(0, Math.min(frames - 1, idx)) * 2 + ch] ?? 0;
  for (let i = 0; i < outFrames; i++) {
    const src = i * factor;
    const idx = Math.floor(src);
    const t = src - idx;
    for (let ch = 0; ch < 2; ch++) {
      const p0 = at(idx - 1, ch), p1 = at(idx, ch), p2 = at(idx + 1, ch), p3 = at(idx + 2, ch);
      out[i * 2 + ch] = p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3
        + t * (3 * (p1 - p2) + p3 - p0)));
    }
  }
  return out;
}

function clampStereo(pcm: Float32Array): Float32Array {
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.max(-1, Math.min(1, pcm[i]));
  return pcm;
}

/**
 * Tempo-change interleaved stereo PCM by `rate` (1.25 = 25% faster,
 * shorter), preserving pitch via the same phase vocoder. Roadmap #7.
 */
export function timeStretchStereo(pcm: Float32Array, rate: number): Float32Array {
  if (rate === 1) return pcm.slice();
  return clampStereo(timeStretchStereoPcm(pcm, 1 / rate));
}

/** Pitch-shift interleaved stereo PCM by `semitones`, preserving duration. */
export function pitchShiftStereo(pcm: Float32Array, semitones: number): Float32Array {
  if (semitones === 0) return pcm.slice();
  const factor = semitonesToFactor(semitones);
  const frames = Math.floor(pcm.length / 2);
  const stretched = timeStretchStereoPcm(pcm, factor);
  return clampStereo(cubicResampleStereo(stretched, factor, frames));
}
