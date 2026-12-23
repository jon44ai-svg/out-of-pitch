import { describe, expect, it } from "vitest";
import { encodeWav } from "../src/audio/audio";
import { pitchShiftStereo, semitonesToFactor } from "../src/audio/pitch";
import { deinterleave, hann, interleave } from "../src/audio/stft";
import { parseCsvRows } from "../src/catalog/csv";
import { formatDuration, formatViews } from "../src/youtube/companion";

describe("unit: wav encode", () => {
  it("writes a valid 16-bit stereo WAV header + data", async () => {
    const pcm = new Float32Array(4410 * 2).fill(0.5);
    const buf = new Uint8Array(await encodeWav(pcm, 44100).arrayBuffer());
    expect(String.fromCharCode(...buf.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...buf.slice(8, 12))).toBe("WAVE");
    expect(buf.length).toBe(44 + pcm.length * 2);
  });
  it("clips out-of-range samples instead of wrapping", async () => {
    const buf = new DataView(await encodeWav(new Float32Array([2, -2]), 44100).arrayBuffer());
    expect(buf.getInt16(44, true)).toBe(32767);
    expect(buf.getInt16(46, true)).toBe(-32767);
  });
});

describe("unit: pitch edges", () => {
  it("0 st is identity-ish, -12 halves, factors compose", () => {
    expect(semitonesToFactor(0)).toBe(1);
    expect(semitonesToFactor(-12)).toBeCloseTo(0.5);
    expect(semitonesToFactor(7) * semitonesToFactor(5)).toBeCloseTo(2);
  });
  it("pitch shift preserves length at extremes", () => {
    const pcm = new Float32Array(8192).map((_, i) => Math.sin(i / 10));
    expect(pitchShiftStereo(pcm, -12).length).toBe(pcm.length);
    expect(pitchShiftStereo(pcm, 12).length).toBe(pcm.length);
  });
});

describe("unit: stft helpers + csv + formatting", () => {
  it("hann window peaks at center, zero at ends", () => {
    const w = hann(1024);
    expect(w[0]).toBeCloseTo(0);
    expect(Math.max(...w)).toBeCloseTo(1, 2);
  });
  it("interleave/deinterleave round-trip", () => {
    const l = new Float32Array([0.1, 0.2, 0.3]); const r = new Float32Array([0.4, 0.5, 0.6]);
    const [l2, r2] = deinterleave(interleave(l, r, 3), 3);
    [...l2].forEach((v, i) => expect(v).toBeCloseTo(l[i]));
    [...r2].forEach((v, i) => expect(v).toBeCloseTo(r[i]));
  });
  it("csv rows handle CRLF, quotes, empty lines", () => {
    expect(parseCsvRows('a,b\r\n"x,y",z\r\n\r\n')).toEqual([["a", "b"], ["x,y", "z"]]);
  });
  it("duration/views formatting edges", () => {
    expect(formatDuration(0)).toBe("");
    expect(formatDuration(3725)).toBe("1:02:05");
    expect(formatViews(999)).toBe("999 views");
    expect(formatViews(2_500_000)).toBe("2.5M views");
  });
});
