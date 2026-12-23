import { describe, expect, it } from "vitest";
import { istft, stft } from "../src/audio/stft";
import { pitchShiftStereo, semitonesToFactor } from "../src/audio/pitch";

function sine(freq: number, seconds: number, sampleRate = 44100): Float32Array {
  const out = new Float32Array(Math.round(seconds * sampleRate));
  for (let i = 0; i < out.length; i++) out[i] = Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.5;
  return out;
}

function dominantFreq(signal: Float32Array, sampleRate = 44100): number {
  // Zero-crossing estimate, good enough for a pure sine.
  let crossings = 0;
  for (let i = 1; i < signal.length; i++) {
    if ((signal[i - 1] < 0 && signal[i] >= 0) || (signal[i - 1] > 0 && signal[i] <= 0)) crossings++;
  }
  return crossings / 2 / (signal.length / sampleRate);
}

describe("STFT round-trip", () => {
  it("reconstructs the signal", () => {
    const signal = sine(440, 1);
    const spec = stft(signal, 4096, 1024);
    const back = istft(spec, 4096, 1024, signal.length);
    let error = 0;
    for (let i = 8192; i < signal.length - 8192; i++) error = Math.max(error, Math.abs(back[i] - signal[i]));
    expect(error).toBeLessThan(0.01);
  });
});

describe("pitch shift", () => {
  it("semitone factors", () => {
    expect(semitonesToFactor(12)).toBeCloseTo(2);
    expect(semitonesToFactor(-12)).toBeCloseTo(0.5);
    expect(semitonesToFactor(0)).toBe(1);
  });

  it("+12 st doubles frequency, preserves duration", () => {
    const mono = sine(440, 1);
    const stereo = new Float32Array(mono.length * 2);
    for (let i = 0; i < mono.length; i++) { stereo[i * 2] = mono[i]; stereo[i * 2 + 1] = mono[i]; }
    const shifted = pitchShiftStereo(stereo, 12);
    expect(shifted.length).toBe(stereo.length);
    const left = new Float32Array(mono.length);
    for (let i = 0; i < mono.length; i++) left[i] = shifted[i * 2];
    const freq = dominantFreq(left.slice(8192, -8192));
    expect(freq).toBeGreaterThan(800);
    expect(freq).toBeLessThan(960);
  });
});

describe("non-power-of-two FFT (MDX n_fft=7680)", () => {
  it("STFT round-trips at n_fft 7680 via Bluestein", () => {
    const signal = sine(440, 1);
    const spec = stft(signal, 7680, 1024);
    const back = istft(spec, 7680, 1024, signal.length);
    let error = 0;
    for (let i = 16384; i < signal.length - 16384; i++) error = Math.max(error, Math.abs(back[i] - signal[i]));
    expect(error).toBeLessThan(0.01);
  });
});
