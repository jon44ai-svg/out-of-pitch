import { describe, expect, it } from "vitest";
import {
  NativeOrFallbackEngine, NativeSpleeterEngine, base64ToBytes, bytesToBase64,
  nativePlugin, parseWav16, shouldUseNative, stemDescriptors,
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
    expect(shouldUseNative({ ...base, engineKey: "mdx" })).toBe(false);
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
    capabilities: async () => ({ available: true, nativeSpleeter: true }),
    stageBegin: async () => ({}),
    stageChunk: async ({ base64 }) => { staged.push(base64ToBytes(base64).length); return {}; },
    separateSpleeter: async () => ({
      stems: [
        { name: "vocals", path: "/v.wav", sizeBytes: 0 },
        { name: "accompaniment", path: "/a.wav", sizeBytes: 0 },
      ],
      provider: "xnnpack", threads: 4, segmentMsMedian: 900,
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
