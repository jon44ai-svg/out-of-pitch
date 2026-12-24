import { stemFloat } from "../src/audio/pcm16";
import { describe, expect, it, vi } from "vitest";
import type { AudioModel } from "../src/types";
import type { ModelStore } from "../src/storage/modelStore";

/**
 * Engine integration with a mocked ONNX Runtime: verifies the full
 * STFT -> tensor -> mask/residual -> iSTFT path and tensor shapes without
 * downloading real models. Real-model inference is exercised on-device.
 */
vi.mock("../src/engines/ort", () => ({
  createSession: vi.fn(async () => ({
    inputNames: ["input"],
    run: async () => ({}),
    release: async () => undefined,
  })),
  runModel: vi.fn(async (_session: unknown, input: Float32Array, dims: number[]) => {
    // Spleeter dims [2,1,512,1024]: return half-magnitude masks.
    // MDX dims [1,4,3072,256]: return vocals = half the mix spectrogram.
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) out[i] = input[i] * 0.5;
    void dims;
    return out;
  }),
}));

import { createSpleeterEngine } from "../src/engines/spleeter";
import { createMdxEngine } from "../src/engines/mdx";

const fakeStore = {
  readFile: async () => new ArrayBuffer(8),
} as unknown as ModelStore;

function stereoSine(seconds: number): Float32Array {
  const frames = Math.round(seconds * 44100);
  const pcm = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const v = Math.sin((2 * Math.PI * 440 * i) / 44100) * 0.5;
    pcm[i * 2] = v;
    pcm[i * 2 + 1] = v;
  }
  return pcm;
}

const spleeterModel: AudioModel = {
  id: "spleeter-test", name: "Spleeter", task: "separation", description: "",
  runtime: "browser", license: "MIT", homepage: "", engine: "spleeter",
  stems: ["vocals", "accompaniment"],
  files: [
    { name: "vocals.fp16.onnx", url: "u", sizeBytes: 1 },
    { name: "accompaniment.fp16.onnx", url: "u", sizeBytes: 1 },
  ],
};

const mdxModel: AudioModel = {
  id: "mdx-test", name: "MDX", task: "separation", description: "",
  runtime: "browser", license: "MIT", homepage: "", engine: "mdx",
  files: [{ name: "UVR-MDX-NET-Voc_FT.onnx", url: "u", sizeBytes: 1 }],
};

describe("Spleeter engine (mocked ORT)", () => {
  it("separates into vocals + accompaniment at input length", async () => {
    const engine = await createSpleeterEngine(spleeterModel, fakeStore);
    const pcm = stereoSine(3);
    const stems = await engine.separate(pcm, 44100, () => undefined);
    expect(stems.map((s) => s.name)).toEqual(["vocals", "accompaniment"]);
    for (const stem of stems) {
      expect(stem.pcm16.length).toBe(pcm.length);
      expect(stem.sampleRate).toBe(44100);
      const peak = Math.max(...stemFloat(stem).slice(44100, 88200).map(Math.abs));
      expect(peak).toBeGreaterThan(0.05);
      expect(peak).toBeLessThanOrEqual(1);
    }
    await engine.dispose();
  }, 30_000);
});

describe("Spleeter 4-stem engine (mocked ORT, bug #3)", () => {
  it("separates into vocals/drums/bass/other at input length", async () => {
    const model4: AudioModel = {
      ...spleeterModel, id: "spleeter-4-test", name: "Spleeter 4-stem",
      stems: ["vocals", "drums", "bass", "other"],
      files: ["vocals", "drums", "bass", "other"].map((stem) => ({
        name: `${stem}.fp16.onnx`, url: "u", sizeBytes: 1,
      })),
    };
    const engine = await createSpleeterEngine(model4, fakeStore);
    const pcm = stereoSine(3);
    const stems = await engine.separate(pcm, 44100, () => undefined);
    expect(stems.map((s) => s.name)).toEqual(["vocals", "drums", "bass", "other"]);
    for (const stem of stems) expect(stem.pcm16.length).toBe(pcm.length);
    // Masks sum to 1 at every bin, so stems reconstruct the mix (mid-file).
    let maxErr = 0;
    for (let i = 44100; i < 88200; i++) {
      const sum = stems.reduce((acc, stem) => acc + stem.pcm16[i] / 32768, 0);
      maxErr = Math.max(maxErr, Math.abs(sum - pcm[i]));
    }
    expect(maxErr).toBeLessThan(0.05);
    await engine.dispose();
  }, 30_000);
});

describe("MDX engine (mocked ORT)", () => {
  it("separates into vocals + residual accompaniment", async () => {
    const engine = await createMdxEngine(mdxModel, fakeStore);
    const pcm = stereoSine(3);
    const stems = await engine.separate(pcm, 44100, () => undefined);
    expect(stems.map((s) => s.name)).toEqual(["vocals", "accompaniment"]);
    for (const stem of stems) expect(stem.pcm16.length).toBe(pcm.length);
    await engine.dispose();
  }, 30_000);
});
