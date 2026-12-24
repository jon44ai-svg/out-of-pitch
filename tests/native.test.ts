import { describe, expect, it } from "vitest";
import {
  NativeOrFallbackEngine, NativeSpleeterEngine, base64ToBytes, bytesToBase64,
  mdxDescriptor, nativePlugin, parseWav16, scnetDescriptor, shouldUseNative, stemDescriptors,
  type NativePlugin,
} from "../src/engines/native";
import { encodeWav } from "../src/audio/audio";
import type { AudioModel } from "../src/types";
import type { SeparationEngine } from "../src/engines/engine";

const model = {
  id: "spleeter-2stems-fp16", name: "Spleeter 2-stem", engine: "spleeter",
  stems: ["vocals", "accompaniment"],
  files: [
    { name: "vocals.fp16.onnx", url: "https://x/vocals", sizeBytes: 10, sha256: "aa" },
    { name: "accompaniment.fp16.onnx", url: "https://x/acc", sizeBytes: 11 },
  ],
} as unknown as AudioModel;

describe("native routing (roadmap #2)", () => {
  const base = { nativeApp: true, engineKey: "spleeter", computeMode: "local",
    computeModeExplicit: undefined, resume: false };
  it("auto prefers native for Spleeter in the APK", () => {
    expect(shouldUseNative(base)).toBe(true);
    expect(shouldUseNative({ ...base, computeMode: "native", computeModeExplicit: true })).toBe(true);
  });
  it("explicit local, companion, resume, PWA, non-Spleeter stay web", () => {
    expect(shouldUseNative({ ...base, computeModeExplicit: true })).toBe(false);
    expect(shouldUseNative({ ...base, computeMode: "companion" })).toBe(false);
    expect(shouldUseNative({ ...base, resume: true })).toBe(false);
    expect(shouldUseNative({ ...base, nativeApp: false })).toBe(false);
    expect(shouldUseNative({ ...base, engineKey: "htdemucs" })).toBe(false);
  });
  it("auto/native prefers native for MDX in the APK (slice 2)", () => {
    expect(shouldUseNative({ ...base, engineKey: "mdx" })).toBe(true);
    expect(shouldUseNative({ ...base, engineKey: "mdx", computeMode: "native",
      computeModeExplicit: true })).toBe(true);
    expect(shouldUseNative({ ...base, engineKey: "mdx",
      computeModeExplicit: true })).toBe(false);
    expect(shouldUseNative({ ...base, engineKey: "mdx",
      computeMode: "companion" })).toBe(false);
  });
  it("auto/native prefers native for SCNet in the APK (slice 3)", () => {
    expect(shouldUseNative({ ...base, engineKey: "scnet" })).toBe(true);
    expect(shouldUseNative({ ...base, engineKey: "scnet", computeMode: "native",
      computeModeExplicit: true })).toBe(true);
    expect(shouldUseNative({ ...base, engineKey: "scnet",
      computeModeExplicit: true })).toBe(false);
    expect(shouldUseNative({ ...base, engineKey: "scnet",
      computeMode: "companion" })).toBe(false);
    expect(shouldUseNative({ ...base, engineKey: "scnet", resume: true })).toBe(false);
  });
  it("plugin absent outside the APK shell", () => {
    expect(nativePlugin({})).toBeNull();
    expect(nativePlugin({ Capacitor: { Plugins: {} } })).toBeNull();
  });
  it("stem descriptors carry url/sha/size for the Java downloader", () => {
    const d = stemDescriptors(model);
    expect(d.map((x) => x.name)).toEqual(["vocals", "accompaniment"]);
    expect(d[0]).toMatchObject({ modelId: model.id, sha256: "aa", sizeBytes: 10 });
    expect(d[1].sha256).toBe("");
  });
});

describe("native WAV + base64 helpers", () => {
  it("round-trips encodeWav through parseWav16", async () => {
    const pcm = new Float32Array([0, 0.5, -0.5, 1, -1, 0.25]);
    const bytes = new Uint8Array(await encodeWav(pcm, 44100).arrayBuffer());
    const decoded = parseWav16(bytes);
    expect(decoded.sampleRate).toBe(44100);
    expect(decoded.pcm.length).toBe(6);
    expect(decoded.pcm[1]).toBeCloseTo(0.5, 3);
    expect(decoded.pcm[3]).toBeCloseTo(1, 3);
  });
  it("base64 round-trips binary", () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 255, 66]);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });
});

function fakePlugin(overrides: Partial<NativePlugin> = {}): NativePlugin {
  const staged: number[] = [];
  return {
    capabilities: async () => ({ available: true, nativeSpleeter: true, nativeMdx: true, nativeScnet: true }),
    stageBegin: async () => ({}),
    stageChunk: async ({ base64 }) => { staged.push(base64ToBytes(base64).length); return {}; },
    separateSpleeter: async () => ({
      stems: [
        { name: "vocals", path: "/v.wav", sizeBytes: 0 },
        { name: "accompaniment", path: "/a.wav", sizeBytes: 0 },
      ],
      provider: "xnnpack", threads: 4, segmentMsMedian: 900,
    }),
    separateMdx: async () => ({
      stems: [
        { name: "vocals", path: "/v.wav", sizeBytes: 0 },
        { name: "accompaniment", path: "/a.wav", sizeBytes: 0 },
      ],
      provider: "xnnpack", threads: 6, segmentMsMedian: 500,
    }),
    separateScnet: async () => ({
      stems: [
        { name: "drums", path: "/d.wav", sizeBytes: 0 },
        { name: "bass", path: "/b.wav", sizeBytes: 0 },
        { name: "other", path: "/o.wav", sizeBytes: 0 },
        { name: "vocals", path: "/v.wav", sizeBytes: 0 },
      ],
      provider: "xnnpack", threads: 4, segmentMsMedian: 4000,
    }),
    cancel: async () => ({}),
    readChunk: async () => ({ base64: "", bytesRead: 0 }),
    cleanup: async () => ({}),
    addListener: async () => ({ remove: async () => undefined }),
    ...overrides,
  } as NativePlugin;
}

describe("native engine + fallback", () => {
  it("stages, separates, reads stems back, reports meta", async () => {
    const stemWav = new Uint8Array(
      await encodeWav(new Float32Array(4410 * 2).fill(0.1), 44100).arrayBuffer());
    const plugin = fakePlugin({
      separateSpleeter: async () => ({
        stems: [{ name: "vocals", path: "/v.wav", sizeBytes: stemWav.length }],
        provider: "xnnpack", threads: 4, segmentMsMedian: 900,
      }),
      readChunk: async ({ offset, length }) => {
        const slice = stemWav.subarray(offset, offset + length);
        return { base64: bytesToBase64(slice), bytesRead: slice.length };
      },
    });
    const engine = new NativeSpleeterEngine(model, plugin);
    const progress: number[] = [];
    const stems = await engine.separate(new Float32Array(4410 * 2), 44100,
      (f) => progress.push(f));
    expect(stems).toHaveLength(1);
    expect(stems[0].pcm.length).toBe(4410 * 2);
    expect(engine.lastMeta).toEqual({ provider: "xnnpack", threads: 4, segmentMsMedian: 900 });
    expect(progress[progress.length - 1]).toBe(1);
  });

  it("falls back to worker engine with reason on native failure", async () => {
    const reasons: string[] = [];
    const native = new NativeSpleeterEngine(model, fakePlugin({
      separateSpleeter: async () => { throw new Error("ORT session failed"); },
    }));
    const fallback: SeparationEngine = {
      modelId: model.id,
      separate: async () => [{ name: "vocals", pcm: new Float32Array(2), sampleRate: 44100 }],
      dispose: async () => undefined,
    };
    const engine = new NativeOrFallbackEngine(native, async () => fallback,
      (r) => reasons.push(r));
    const stems = await engine.separate(new Float32Array(4), 44100, () => undefined);
    expect(stems[0].name).toBe("vocals");
    expect(reasons).toEqual(["ORT session failed"]);
  });

  it("mdx descriptor carries catalog params per model", () => {
    const mdxModel = (id: string) => ({
      id, name: id, engine: "mdx", stems: ["vocals", "accompaniment"],
      files: [{ name: "m.onnx", url: "https://x/m", sizeBytes: 9, sha256: "bb" }],
    }) as unknown as AudioModel;
    expect(mdxDescriptor(mdxModel("voc-ft-4x")).params).toMatchObject(
      { nFft: 7680, dimF: 2048, dimT: 512, primaryStem: "vocals" });
    expect(mdxDescriptor(mdxModel("uvr-mdx-net-voc-ft")).params).toMatchObject(
      { nFft: 7680, dimF: 3072, dimT: 256, compensate: 1.021 });
    expect(mdxDescriptor(mdxModel("uvr-mdx-net-inst-hq-3")).params).toMatchObject(
      { nFft: 6144, primaryStem: "accompaniment", residualStem: "vocals" });
    expect(mdxDescriptor(mdxModel("uvr-mdxnet-kara-2")).params).toMatchObject(
      { nFft: 5120, dimF: 2048, primaryStem: "backing-vocals",
        residualStem: "lead-vocals" });
    expect(mdxDescriptor(mdxModel("kim-vocal-2")).model).toMatchObject(
      { modelId: "kim-vocal-2", file: "m.onnx", sha256: "bb" });
  });

  it("native MDX engine routes to separateMdx with params, caps threads at 6", async () => {
    const stemWav = new Uint8Array(
      await encodeWav(new Float32Array(4410 * 2).fill(0.1), 44100).arrayBuffer());
    let seen: { threads: number; dimT: number } | null = null;
    const plugin = fakePlugin({
      separateMdx: async (opts) => {
        seen = { threads: opts.threads, dimT: opts.params.dimT };
        return {
          stems: [{ name: "vocals", path: "/v.wav", sizeBytes: stemWav.length }],
          provider: "xnnpack", threads: opts.threads, segmentMsMedian: 500,
        };
      },
      readChunk: async ({ offset, length }) => {
        const slice = stemWav.subarray(offset, offset + length);
        return { base64: bytesToBase64(slice), bytesRead: slice.length };
      },
    });
    const mdxModel = {
      id: "voc-ft-4x", name: "Voc_FT 4x", engine: "mdx",
      stems: ["vocals", "accompaniment"],
      files: [{ name: "Voc_FT_4x_fp16.onnx", url: "https://x/m", sizeBytes: 9 }],
    } as unknown as AudioModel;
    const engine = new NativeSpleeterEngine(mdxModel, plugin);
    const stems = await engine.separate(new Float32Array(4410 * 2), 44100,
      () => undefined, undefined,
      { perf: { overlapFraction: 1, stepFraction: 0.25, dutyCycleMs: 0, threads: 8 } });
    expect(stems[0].name).toBe("vocals");
    expect(seen).toEqual({ threads: 6, dimT: 512 });
  });

  it("scnet descriptor carries catalog file/sha and rejects wrong stem order", () => {
    const scnet = {
      id: "scnet-int8", name: "SCNet", engine: "scnet",
      stems: ["drums", "bass", "other", "vocals"],
      files: [{ name: "scnet.int8.onnx", url: "https://x/s", sizeBytes: 12900277,
        sha256: "98228931494151762a1c4ab1ec7899a894b1f81fd4a509921a9d2f9bacc50845" }],
    } as unknown as AudioModel;
    expect(scnetDescriptor(scnet)).toMatchObject({
      modelId: "scnet-int8", file: "scnet.int8.onnx", sizeBytes: 12900277 });
    const wrong = { ...scnet, stems: ["vocals", "drums", "bass", "other"] } as unknown as AudioModel;
    expect(() => scnetDescriptor(wrong)).toThrow("graph order");
  });

  it("native SCNet engine routes to separateScnet with perf stepFraction", async () => {
    const stemWav = new Uint8Array(
      await encodeWav(new Float32Array(4410 * 2).fill(0.1), 44100).arrayBuffer());
    let seen: { threads: number; stepFraction: number; file: string } | null = null;
    const plugin = fakePlugin({
      separateScnet: async (opts) => {
        seen = { threads: opts.threads, stepFraction: opts.stepFraction,
          file: opts.model.file };
        return {
          stems: [{ name: "vocals", path: "/v.wav", sizeBytes: stemWav.length }],
          provider: "xnnpack", threads: opts.threads, segmentMsMedian: 4000,
        };
      },
      readChunk: async ({ offset, length }) => {
        const slice = stemWav.subarray(offset, offset + length);
        return { base64: bytesToBase64(slice), bytesRead: slice.length };
      },
    });
    const scnet = {
      id: "scnet-large-int8", name: "SCNet-large", engine: "scnet",
      stems: ["drums", "bass", "other", "vocals"],
      files: [{ name: "scnet-large.int8.onnx", url: "https://x/s", sizeBytes: 45082486 }],
    } as unknown as AudioModel;
    const engine = new NativeSpleeterEngine(scnet, plugin);
    const stems = await engine.separate(new Float32Array(4410 * 2), 44100,
      () => undefined, undefined,
      { perf: { overlapFraction: 0.5, stepFraction: 0.5, dutyCycleMs: 30, threads: 1 } });
    expect(stems[0].name).toBe("vocals");
    expect(seen).toEqual({ threads: 1, stepFraction: 0.5, file: "scnet-large.int8.onnx" });
  });

  it("cancel does not fall back", async () => {
    const native = new NativeSpleeterEngine(model, fakePlugin({
      separateSpleeter: async () => { throw new Error("Separation cancelled."); },
    }));
    let fallbackMade = false;
    const engine = new NativeOrFallbackEngine(native, async () => {
      fallbackMade = true;
      throw new Error("should not be made");
    });
    await expect(engine.separate(new Float32Array(4), 44100, () => undefined))
      .rejects.toThrow("cancelled");
    expect(fallbackMade).toBe(false);
  });
});
