import { stemFloat } from "../src/audio/pcm16";
import { describe, expect, it, vi } from "vitest";
import { SegmentedEngine } from "../src/engines/engine";
import { ModelStore } from "../src/storage/modelStore";
import { detectCapabilities } from "../src/runtime/capabilities";
import type { AudioModel } from "../src/types";

/** Fake engine: vocals = left-ish half, accompaniment = residual. */
class FakeEngine extends SegmentedEngine {
  readonly modelId = "fake";
  protected readonly segmentSamples = 88200; // 2 s segments, 1 s overlap => step 1 s
  protected async separateSegment(segment: Float32Array): Promise<Map<string, Float32Array>> {
    const vocals = new Float32Array(segment.length);
    const accomp = new Float32Array(segment.length);
    for (let i = 0; i < segment.length; i++) {
      vocals[i] = segment[i] * 0.5;
      accomp[i] = segment[i] * 0.5;
    }
    return new Map([["vocals", vocals], ["accompaniment", accomp]]);
  }
  async dispose(): Promise<void> { /* nothing */ }
}

describe("segmented separation driver (integration)", () => {
  it("crossfades segments back to the original level and reports progress", async () => {
    const frames = 44100 * 3;
    const pcm = new Float32Array(frames * 2).fill(0.8);
    const progress: number[] = [];
    const stems = await new FakeEngine().separate(pcm, 44100, (f) => progress.push(f));
    expect(stems.map((s) => s.name)).toEqual(["vocals", "accompaniment"]);
    for (const stem of stems) {
      expect(stem.pcm16.length).toBe(pcm.length);
      // Interior samples: 0.5 * 0.8 = 0.4 after overlap normalization.
      expect(stem.pcm16[44100 * 2] / 32768).toBeCloseTo(0.4, 3);
    }
    expect(progress[progress.length - 1]).toBe(1);
  });

  it("honors cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      new FakeEngine().separate(new Float32Array(44100 * 2), 44100, () => undefined, controller.signal),
    ).rejects.toThrow("cancelled");
  });
});

describe("model store download (integration, mocked fetch)", () => {
  const model: AudioModel = {
    id: "test-model", name: "Test", task: "separation", description: "",
    runtime: "browser", license: "MIT", homepage: "",
    files: [{ name: "a.onnx", url: "https://example.com/a.onnx", sizeBytes: 4 }],
  };

  it("downloads, verifies size, and reports ready", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]))));
    const store = new ModelStore();
    const seen: number[] = [];
    await store.download(model, (done) => seen.push(done));
    expect(seen[seen.length - 1]).toBe(4);
    expect(await store.isReady(model)).toBe(true);
    const bytes = await store.readFile("test-model", "a.onnx");
    expect(new Uint8Array(bytes!)).toEqual(new Uint8Array([1, 2, 3, 4]));
    vi.unstubAllGlobals();
  });

  it("rejects size mismatch and sha256 mismatch", async () => {
    const store = new ModelStore();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2]))));
    await expect(store.download({ ...model, id: "bad-size" }, () => undefined)).rejects.toThrow("expected 4");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]))));
    const badSha: AudioModel = {
      ...model, id: "bad-sha",
      files: [{ ...model.files[0], sha256: "0".repeat(64) }],
    };
    await expect(store.download(badSha, () => undefined)).rejects.toThrow("sha256 mismatch");
    vi.unstubAllGlobals();
  });
});

describe("capability detection", () => {
  it("prefers WebGPU, WASM threads need cross-origin isolation", () => {
    const gpu = detectCapabilities({ gpu: {}, hardwareConcurrency: 8, storage: { getDirectory: () => undefined } }, false);
    expect(gpu.providers).toEqual(["webgpu", "wasm"]);
    expect(gpu.wasmThreads).toBe(1); // GitHub Pages: no COOP/COEP
    expect(gpu.opfs).toBe(true);
    const cpu = detectCapabilities({ hardwareConcurrency: 8 }, true);
    expect(cpu.providers).toEqual(["wasm"]);
    expect(cpu.wasmThreads).toBe(4);
  });
});
