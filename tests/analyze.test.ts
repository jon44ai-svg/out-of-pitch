import { describe, expect, it } from "vitest";
import { analyzeSong, estimateKey, keyName, transposeShift } from "../src/audio/analyze";

const SR = 44100;

function stereo(mono: Float32Array): Float32Array {
  const out = new Float32Array(mono.length * 2);
  for (let i = 0; i < mono.length; i++) { out[i * 2] = mono[i]; out[i * 2 + 1] = mono[i]; }
  return out;
}

/** Click track: short decaying bursts on every beat, accent on beat 1 of 4. */
function clickTrack(bpm: number, seconds = 30): Float32Array {
  const mono = new Float32Array(SR * seconds);
  const beat = (60 / bpm) * SR;
  for (let b = 0; b * beat < mono.length; b++) {
    const start = Math.round(b * beat);
    const amp = b % 4 === 0 ? 0.9 : 0.55;
    const freq = b % 4 === 0 ? 180 : 320;
    for (let i = 0; i < 2205 && start + i < mono.length; i++) {
      mono[start + i] += amp * Math.sin((2 * Math.PI * freq * i) / SR) * Math.exp(-i / 500);
    }
  }
  return stereo(mono);
}

/** Chord progression: sine triads (+octave root), one chord per 2 s. */
function progression(chords: number[][], secondsPerChord = 2, repeats = 4): Float32Array {
  const total = chords.length * secondsPerChord * repeats;
  const mono = new Float32Array(SR * total);
  const freq = (midi: number) => 440 * Math.pow(2, (midi - 69) / 12);
  let t = 0;
  for (let r = 0; r < repeats; r++) {
    for (const chord of chords) {
      const start = Math.round(t * SR);
      const len = Math.round(secondsPerChord * SR);
      for (const midi of [...chord, chord[0] + 12]) {
        for (let i = 0; i < len && start + i < mono.length; i++) {
          const env = Math.min(1, i / 2000, (len - i) / 4000);
          mono[start + i] += 0.18 * env * (
            Math.sin((2 * Math.PI * freq(midi) * i) / SR) +
            0.4 * Math.sin((4 * Math.PI * freq(midi) * i) / SR));
        }
      }
      t += secondsPerChord;
    }
  }
  return stereo(mono);
}

describe("BPM detection (synthetic click tracks)", () => {
  for (const bpm of [90, 120, 140]) {
    it(`detects ${bpm} BPM within 2`, () => {
      const result = analyzeSong(clickTrack(bpm), SR);
      expect(result.bpm).not.toBeNull();
      expect(Math.abs(result.bpm! - bpm)).toBeLessThanOrEqual(2);
      expect(result.bpmConfidence).toBeGreaterThan(0.4);
    });
  }
  it("does not halve 140 to 70 or double 90 to 180", () => {
    expect(analyzeSong(clickTrack(140), SR).bpm!).toBeGreaterThan(120);
    expect(analyzeSong(clickTrack(90), SR).bpm!).toBeLessThan(120);
  });
});

describe("key detection (synthetic progressions)", () => {
  it("C major: C - F - G - C", () => {
    const pcm = progression([[60, 64, 67], [65, 69, 72], [67, 71, 74], [60, 64, 67]]);
    const { key } = analyzeSong(pcm, SR);
    expect(key?.name).toBe("C major");
  });
  it("A minor: Am - F - G - Am", () => {
    const pcm = progression([[57, 60, 64], [53, 57, 60], [55, 59, 62], [57, 60, 64]]);
    const { key } = analyzeSong(pcm, SR);
    expect(key?.name).toBe("A minor");
  });
  it("G major: G - C - D - G", () => {
    const pcm = progression([[55, 59, 62], [60, 64, 67], [62, 66, 69], [55, 59, 62]]);
    const { key } = analyzeSong(pcm, SR);
    expect(key?.name).toBe("G major");
  });
});

describe("honesty on degenerate input", () => {
  it("silence -> nulls", () => {
    const result = analyzeSong(new Float32Array(SR * 20 * 2), SR);
    expect(result.bpm).toBeNull();
    expect(result.key).toBeNull();
  });
  it("too short -> nulls", () => {
    const result = analyzeSong(clickTrack(120, 4), SR);
    expect(result.bpm).toBeNull();
    expect(result.key).toBeNull();
  });
  it("estimateKey of empty chroma -> null", () => {
    expect(estimateKey(new Array(12).fill(0))).toBeNull();
  });
});

describe("transposeShift", () => {
  it("shortest path within ±6", () => {
    expect(transposeShift(9, 0)).toBe(3);   // A -> C
    expect(transposeShift(0, 9)).toBe(-3);  // C -> A
    expect(transposeShift(0, 6)).toBe(6);   // tritone
    expect(transposeShift(11, 0)).toBe(1);  // B -> C
    expect(transposeShift(0, 11)).toBe(-1); // C -> B
    expect(transposeShift(4, 4)).toBe(0);
  });
  it("keyName wraps", () => {
    expect(keyName(9, "minor")).toBe("A minor");
    expect(keyName(12, "major")).toBe("C major");
  });
});

describe("analysis speed", () => {
  it("90 s cap keeps a 4-minute song fast", () => {
    const pcm = clickTrack(120, 240);
    const start = performance.now();
    const result = analyzeSong(pcm, SR);
    const elapsed = performance.now() - start;
    expect(result.analyzedSec).toBeLessThanOrEqual(90);
    expect(Math.abs(result.bpm! - 120)).toBeLessThanOrEqual(2);
    // VM budget; phone is slower but this must stay a few seconds.
    expect(elapsed).toBeLessThan(4000);
  });
});

describe("tempo time-stretch (pitch preserved)", () => {
  it("1.25x shortens, 0.8x lengthens, pitch stays", async () => {
    const { timeStretchStereo } = await import("../src/audio/pitch");
    const seconds = 4;
    const mono = new Float32Array(SR * seconds);
    for (let i = 0; i < mono.length; i++) mono[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR);
    const pcm = stereo(mono);
    const faster = timeStretchStereo(pcm, 1.25);
    const slower = timeStretchStereo(pcm, 0.8);
    expect(faster.length / 2 / SR).toBeCloseTo(seconds / 1.25, 1);
    expect(slower.length / 2 / SR).toBeCloseTo(seconds / 0.8, 1);
    // Zero-crossing rate of the middle second ~440 Hz both ways.
    const zcr = (buf: Float32Array) => {
      const mid = Math.floor(buf.length / 4);
      let crossings = 0;
      for (let i = mid; i < mid + SR; i++) {
        if (buf[i * 2] <= 0 && buf[(i + 1) * 2] > 0) crossings++;
      }
      return crossings;
    };
    expect(Math.abs(zcr(faster) - 440)).toBeLessThan(40) // varispeed would read 550/352 Hz;
    expect(Math.abs(zcr(slower) - 440)).toBeLessThan(40) // varispeed would read 550/352 Hz;
    expect(timeStretchStereo(pcm, 1).length).toBe(pcm.length);
  });
});
