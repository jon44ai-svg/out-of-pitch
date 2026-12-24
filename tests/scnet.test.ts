import { stemFloat } from "../src/audio/pcm16";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { AudioModel } from "../src/types";
import type { ModelStore } from "../src/storage/modelStore";
import { parseModelCsv } from "../src/catalog/csv";
import { isRunnable } from "../src/engines/registry";

/**
 * SCNet engine integration with mocked ORT: the mock returns each stem as
 * mix/4 (replicated input channels), so the four stems must reconstruct
 * the input (less DC, per demix normalization). Real-model inference is
 * exercised on-device; graph contract is pinned by the catalog test.
 */
const runCalls: number[][] = [];
vi.mock("../src/engines/ort", () => ({
  createSession: vi.fn(async () => ({
    inputNames: ["mix_spec"],
    run: async () => ({}),
    release: async () => undefined,
  })),
  runModel: vi.fn(async (_session: unknown, input: Float32Array, dims: number[]) => {
    runCalls.push(dims);
    const [, , bins, frames] = dims;
    const out = new Float32Array(16 * bins * frames);
    for (let stem = 0; stem < 4; stem++) {
      for (let ch = 0; ch < 4; ch++) {
        const src = ch * bins * frames;
        const dst = (stem * 4 + ch) * bins * frames;
        for (let i = 0; i < bins * frames; i++) out[dst + i] = input[src + i] / 4;
      }
    }
    return out;
  }),
}));

import {
  createScnetEngine,
  packScnetSegment,
  reflectIndex,
  scnetStepFraction,
  unpackScnetSegment,
  SCNET_BINS,
  SCNET_FRAMES,
  SCNET_SEGMENT_SAMPLES,
  SCNET_STEMS,
} from "../src/engines/scnet";

const fakeStore = {
  readFile: async () => new ArrayBuffer(8),
} as unknown as ModelStore;

const scnetModel: AudioModel = {
  id: "scnet-int8", name: "SCNet 4-stem (int8 ONNX)", task: "separation",
  description: "", runtime: "browser", license: "MIT", homepage: "",
  engine: "scnet", stems: [...SCNET_STEMS],
  files: [{ name: "scnet.int8.onnx", url: "u", sizeBytes: 12900277 }],
};

function stereoSine(seconds: number, freq = 440): Float32Array {
  const frames = Math.round(seconds * 44100);
  const pcm = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    pcm[i * 2] = Math.sin((2 * Math.PI * freq * i) / 44100) * 0.5;
    pcm[i * 2 + 1] = Math.sin((2 * Math.PI * (freq * 1.5) * i) / 44100) * 0.4;
  }
  return pcm;
}

describe("SCNet pack/unpack (unit)", () => {
  it("reflectIndex mirrors without repeating endpoints", () => {
    expect(reflectIndex(0, 5)).toBe(0);
    expect(reflectIndex(-1, 5)).toBe(1);
    expect(reflectIndex(5, 5)).toBe(3);
    expect(reflectIndex(8, 5)).toBe(0);
    expect(reflectIndex(-8, 5)).toBe(0);
  });

  it("heaviness maps to demix step: eco 0.5, balanced/max 0.25", () => {
    expect(scnetStepFraction("eco")).toBe(0.5);
    expect(scnetStepFraction("balanced")).toBe(0.25);
    expect(scnetStepFraction("max")).toBe(0.25);
    expect(scnetStepFraction(undefined)).toBe(0.25);
  });

  it("pack -> stems=mix/4 -> unpack reconstructs the segment", () => {
    const segment = stereoSine(SCNET_SEGMENT_SAMPLES / 44100);
    const input = packScnetSegment(segment);
    expect(input.length).toBe(4 * SCNET_BINS * SCNET_FRAMES);
    expect(input.some((v) => v !== 0)).toBe(true);
    const out = new Float32Array(16 * SCNET_BINS * SCNET_FRAMES);
    for (let stem = 0; stem < 4; stem++) {
      for (let ch = 0; ch < 4; ch++) {
        out.set(input.subarray(ch * SCNET_BINS * SCNET_FRAMES, (ch + 1) * SCNET_BINS * SCNET_FRAMES)
          .map((v) => v / 4), (stem * 4 + ch) * SCNET_BINS * SCNET_FRAMES);
      }
    }
    const stems = unpackScnetSegment(out);
    expect([...stems.keys()]).toEqual([...SCNET_STEMS]);
    let maxErr = 0;
    for (let i = 44100; i < segment.length - 44100; i++) {
      const sum = [...stems.values()].reduce((acc, pcm) => acc + pcm[i], 0);
      maxErr = Math.max(maxErr, Math.abs(sum - segment[i]));
    }
    expect(maxErr).toBeLessThan(0.01);
  });

  it("unpack rejects a wrong-sized graph output", () => {
    expect(() => unpackScnetSegment(new Float32Array(16))).toThrow(/unexpected output size/);
  });
});

describe("SCNet engine (mocked ORT, integration)", () => {
  it("separates a short song in one segment into 4 stems at input length", async () => {
    runCalls.length = 0;
    const engine = await createScnetEngine(scnetModel, fakeStore);
    const pcm = stereoSine(3);
    const progress: number[] = [];
    const stems = await engine.separate(pcm, 44100, (f) => progress.push(f), undefined, { heaviness: "eco" });
    expect(stems.map((s) => s.name)).toEqual(["drums", "bass", "other", "vocals"]);
    for (const stem of stems) {
      expect(stem.pcm16.length).toBe(pcm.length);
      expect(stem.sampleRate).toBe(44100);
    }
    expect(runCalls).toEqual([[1, 4, SCNET_BINS, SCNET_FRAMES]]);
    expect(progress[progress.length - 1]).toBe(1);
    // Stems sum to the input less DC (sine DC ~0), mid-file.
    let maxErr = 0;
    for (let i = 44100; i < 88200; i++) {
      const sum = stems.reduce((acc, stem) => acc + stem.pcm16[i] / 32768, 0);
      maxErr = Math.max(maxErr, Math.abs(sum - pcm[i]));
    }
    expect(maxErr).toBeLessThan(0.05);
    await engine.dispose();
  });

  it("rejects non-44.1kHz audio and catalog stem-order mismatches", async () => {
    const engine = await createScnetEngine(scnetModel, fakeStore);
    await expect(engine.separate(stereoSine(1), 48000, () => undefined))
      .rejects.toThrow(/44\.1 kHz/);
    await expect(createScnetEngine(
      { ...scnetModel, stems: ["vocals", "drums", "bass", "other"] }, fakeStore,
    )).rejects.toThrow(/do not match SCNet graph order/);
  });

  it("cancellation aborts between segments", async () => {
    const engine = await createScnetEngine(scnetModel, fakeStore);
    const abort = new AbortController();
    abort.abort();
    await expect(engine.separate(stereoSine(3), 44100, () => undefined, abort.signal))
      .rejects.toThrow(/cancelled/);
  });
});

describe("SCNet catalog rows (regression)", () => {
  const bundled = readFileSync(new URL("../public/models.csv", import.meta.url), "utf8");
  const { models } = parseModelCsv(bundled);

  it("scnet-int8 is runnable with pinned exact size/sha256", () => {
    const scnet = models.find((m) => m.id === "scnet-int8")!;
    expect(scnet.engine).toBe("scnet");
    expect(isRunnable(scnet.engine)).toBe(true);
    expect(scnet.stems).toEqual(["drums", "bass", "other", "vocals"]);
    expect(scnet.files).toHaveLength(1);
    expect(scnet.files[0].sizeBytes).toBe(12900277);
    expect(scnet.files[0].sha256)
      .toBe("98228931494151762a1c4ab1ec7899a894b1f81fd4a509921a9d2f9bacc50845");
    expect(scnet.description).not.toContain("not wired");
  });

  it("scnet-large-int8 rides the same engine with pinned size/sha256", () => {
    const large = models.find((m) => m.id === "scnet-large-int8")!;
    expect(large.engine).toBe("scnet");
    expect(large.files[0].sizeBytes).toBe(45082486);
    expect(large.files[0].sha256)
      .toBe("b2dc586a1e0e6c0afe4915e9057ea29111397b7bbf589edc3d85de91de79cd72");
  });
});
