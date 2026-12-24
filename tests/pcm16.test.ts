import { describe, expect, it } from "vitest";
import {
  floatToPcm16, makeStem, pcm16ToFloat, stemDurationSec, stemFloat, stemFrames,
} from "../src/audio/pcm16";
import { encodeWav16 } from "../src/audio/audio";
import { decodeWavPcm } from "../src/storage/projects";
import { computePeaks } from "../src/audio/peaks";
import { renderPreviewWindow } from "../src/audio/preview";

describe("Int16 stem storage (v0.7.34)", () => {
  it("round-trips within quantization error", () => {
    const pcm = new Float32Array([0, 0.5, -0.5, 0.123456, -0.987, 1, -1]);
    const back = pcm16ToFloat(floatToPcm16(pcm));
    back.forEach((v, i) => expect(Math.abs(v - pcm[i])).toBeLessThan(2 / 32767));
  });

  it("clips out-of-range instead of wrapping", () => {
    expect([...floatToPcm16(new Float32Array([2, -2, 100, -100]))])
      .toEqual([32767, -32768, 32767, -32768]);
  });

  it("halves stem bytes vs Float32", () => {
    const stem = makeStem("vocals", new Float32Array(44100 * 2), 44100);
    expect(stem.pcm16.byteLength).toBe(44100 * 2 * 2);
    expect(stemFrames(stem)).toBe(44100);
    expect(stemDurationSec(stem)).toBe(1);
    expect(stemFloat(stem)).toHaveLength(44100 * 2);
  });

  it("encodeWav16 round-trips through project WAV decode exactly", async () => {
    const stem = makeStem("vocals", new Float32Array([0.5, -0.5, 0.25, -0.25]), 44100);
    const bytes = await encodeWav16(stem.pcm16, 44100).arrayBuffer();
    const decoded = decodeWavPcm(bytes);
    expect(decoded.sampleRate).toBe(44100);
    expect([...decoded.pcm16]).toEqual([...stem.pcm16]);
  });

  it("peaks accept Int16 and match float peaks", async () => {
    const pcm = new Float32Array(44100 * 2).map((_, i) => Math.sin(i / 100) * 0.8);
    const [a, b] = await Promise.all([
      computePeaks(pcm, 100), computePeaks(floatToPcm16(pcm), 100),
    ]);
    a.forEach((v, i) => expect(Math.abs(v - b[i])).toBeLessThan(0.001));
  });

  it("preview window renders from Int16 slice", () => {
    const pcm16 = floatToPcm16(new Float32Array(44100 * 2 * 4).fill(0.3));
    const out = renderPreviewWindow(pcm16, 44100, 2, 1, { startSec: 1, endSec: 3 });
    expect(out.length).toBeGreaterThan(44100);
    expect(Math.max(...out.slice(0, 1000).map(Math.abs))).toBeGreaterThan(0.1);
  });
});
