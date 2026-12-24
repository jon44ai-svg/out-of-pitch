import { fft, hann } from "./stft";

/**
 * Built-in pitch shifter: phase-vocoder time-stretch + resample.
 * This is the dependency-free DSP path; Rubber Band (better formants,
 * GPL/commercial license) can replace it behind the same interface once
 * licensing is decided — see the rubber-band catalog entry.
 */

export function semitonesToFactor(semitones: number): number {
  return Math.pow(2, semitones / 12);
}

const N_FFT = 2048;
const HOP = 512;

function timeStretchChannel(signal: Float32Array, rate: number): Float32Array {
  // rate > 1 => longer output (slower), pitch unchanged.
  const window = hann(N_FFT);
  const bins = N_FFT / 2 + 1;
  const frameCount = Math.max(1, Math.ceil(signal.length / HOP));
  const magnitudes: Float64Array[] = [];
  const phases: Float64Array[] = [];
  for (let frame = 0; frame < frameCount; frame++) {
    const re = new Float64Array(N_FFT);
    const im = new Float64Array(N_FFT);
    const start = frame * HOP;
    for (let i = 0; i < N_FFT; i++) {
      const idx = start + i;
      if (idx < signal.length) re[i] = signal[idx] * window[i];
    }
    fft(re, im, false);
    const mag = new Float64Array(bins);
    const phase = new Float64Array(bins);
    for (let bin = 0; bin < bins; bin++) {
      mag[bin] = Math.hypot(re[bin], im[bin]);
      phase[bin] = Math.atan2(im[bin], re[bin]);
    }
    magnitudes.push(mag);
    phases.push(phase);
  }

  const outFrames = Math.max(1, Math.round(frameCount * rate));
  const expectedAdvance = (2 * Math.PI * HOP) / N_FFT;
  const sumPhase = new Float64Array(bins);
  const prevPhase = phases[0].slice();
  sumPhase.set(phases[0]);
  const outLength = outFrames * HOP + N_FFT;
  const out = new Float64Array(outLength);
  const envelope = new Float64Array(outLength);

  for (let outFrame = 0; outFrame < outFrames; outFrame++) {
    const srcPos = outFrame / rate;
    const srcFrame = Math.min(frameCount - 1, Math.floor(srcPos));
    const frac = srcPos - srcFrame;
    const nextFrame = Math.min(frameCount - 1, srcFrame + 1);
    const re = new Float64Array(N_FFT);
    const im = new Float64Array(N_FFT);
    for (let bin = 0; bin < bins; bin++) {
      const mag = magnitudes[srcFrame][bin] * (1 - frac) + magnitudes[nextFrame][bin] * frac;
      if (outFrame > 0) {
        let delta = phases[srcFrame][bin] - prevPhase[bin] - bin * expectedAdvance;
        delta -= 2 * Math.PI * Math.round(delta / (2 * Math.PI));
        const trueFreq = bin * expectedAdvance + delta;
        sumPhase[bin] += trueFreq / rate;
      }
      re[bin] = mag * Math.cos(sumPhase[bin]);
      im[bin] = mag * Math.sin(sumPhase[bin]);
    }
    prevPhase.set(phases[srcFrame]);
    for (let bin = 1; bin < N_FFT / 2; bin++) {
      re[N_FFT - bin] = re[bin];
      im[N_FFT - bin] = -im[bin];
    }
    fft(re, im, true);
    const start = outFrame * HOP;
    for (let i = 0; i < N_FFT; i++) {
      const idx = start + i;
      if (idx < outLength) {
        out[idx] += re[i] * window[i];
        envelope[idx] += window[i] * window[i];
      }
    }
  }
  const result = new Float32Array(Math.round(signal.length * rate));
  for (let i = 0; i < result.length; i++) {
    result[i] = envelope[i] > 1e-8 ? out[i] / envelope[i] : 0;
  }
  return result;
}

function resampleChannel(signal: Float32Array, factor: number, outLength: number): Float32Array {
  // factor > 1 => read faster (pitch up, shorter); we size output to outLength.
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const src = i * factor;
    const idx = Math.floor(src);
    const frac = src - idx;
    const a = signal[Math.min(idx, signal.length - 1)] ?? 0;
    const b = signal[Math.min(idx + 1, signal.length - 1)] ?? 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/**
 * Tempo-change interleaved stereo PCM by `rate` (1.25 = 25% faster,
 * shorter), preserving pitch via the same phase vocoder. Roadmap #7.
 */
export function timeStretchStereo(pcm: Float32Array, rate: number): Float32Array {
  if (rate === 1) return pcm.slice();
  const frames = pcm.length / 2;
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < 2; ch++) {
    const mono = new Float32Array(frames);
    for (let i = 0; i < frames; i++) mono[i] = pcm[i * 2 + ch];
    channels.push(timeStretchChannel(mono, 1 / rate));
  }
  const outFrames = Math.min(channels[0].length, channels[1].length);
  const out = new Float32Array(outFrames * 2);
  for (let i = 0; i < outFrames; i++) {
    out[i * 2] = Math.max(-1, Math.min(1, channels[0][i]));
    out[i * 2 + 1] = Math.max(-1, Math.min(1, channels[1][i]));
  }
  return out;
}

/** Pitch-shift interleaved stereo PCM by `semitones`, preserving duration. */
export function pitchShiftStereo(pcm: Float32Array, semitones: number): Float32Array {
  if (semitones === 0) return pcm.slice();
  const factor = semitonesToFactor(semitones);
  const frames = pcm.length / 2;
  const channels: Float32Array[] = [];
  for (let ch = 0; ch < 2; ch++) {
    const mono = new Float32Array(frames);
    for (let i = 0; i < frames; i++) mono[i] = pcm[i * 2 + ch];
    const stretched = timeStretchChannel(mono, factor);
    channels.push(resampleChannel(stretched, factor, frames));
  }
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < frames; i++) {
    out[i * 2] = Math.max(-1, Math.min(1, channels[0][i]));
    out[i * 2 + 1] = Math.max(-1, Math.min(1, channels[1][i]));
  }
  return out;
}
