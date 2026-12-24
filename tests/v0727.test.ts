import { floatToPcm16, makeStem } from "../src/audio/pcm16";
import { describe, expect, it } from "vitest";
import { alignmentGain, ensembleStems, rms } from "../src/audio/ensemble";
import {
  categoryForPath, summarizeStorage,
} from "../src/storage/storageManager";
import {
  MemoryProjectBackend, ProjectStore, type IndexStorage,
} from "../src/storage/projects";
import type { Stem } from "../src/types";
// @ts-expect-error companion server is plain ESM without types
import * as server from "../companion/server.mjs";

const stem = (name: string, pcm: number[]): Stem => makeStem(name, new Float32Array(pcm), 44100);

describe("A/B ensemble (#13)", () => {
  it("averages matching stems gain-aligned to A", () => {
    const a = [stem("vocals", [0.4, -0.4, 0.4, -0.4])];
    const b = [stem("vocals", [0.2, -0.2, 0.2, -0.2])]; // half level
    const result = ensembleStems(a, b);
    expect(result.averaged).toEqual(["vocals"]);
    // B scaled x2 to match A RMS, then mean = A itself.
    for (const v of result.stems[0].pcm16) expect(Math.abs(v / 32768)).toBeCloseTo(0.4, 3);
  });

  it("clamps alignment gain so near-silent B is not amplified to noise", () => {
    const loud = new Float32Array([1, -1, 1, -1]);
    const quiet = new Float32Array([0.001, -0.001, 0.001, -0.001]);
    expect(alignmentGain(loud, quiet)).toBe(4);
    expect(alignmentGain(quiet, loud)).toBe(0.25);
    expect(alignmentGain(loud, new Float32Array(4))).toBe(1);
    expect(rms(new Float32Array(0))).toBe(0);
  });

  it("passes A-only stems through and reports B-only stems", () => {
    const a = [stem("vocals", [0.1, 0.1]), stem("drums", [0.2, 0.2])];
    const b = [stem("vocals", [0.1, 0.1]), stem("guitar", [0.3, 0.3])];
    const result = ensembleStems(a, b);
    expect(result.stems.map((s) => s.name)).toEqual(["vocals", "drums"]);
    expect(result.onlyA).toEqual(["drums"]);
    expect(result.onlyB).toEqual(["guitar"]);
    expect(result.stems[1]).toBe(a[1]);
  });

  it("keeps A's tail when B is shorter (different padding)", () => {
    const a = [stem("vocals", [0.4, 0.4, 0.8, 0.8])];
    const b = [stem("vocals", [0.4, 0.4])];
    const result = ensembleStems(a, b);
    expect(result.stems[0].pcm16.length).toBe(4);
    expect(result.stems[0].pcm16[2] / 32768).toBeCloseTo(0.8, 3);
    expect(result.stems[0].pcm16[3] / 32768).toBeCloseTo(0.8, 3);
  });

  it("project round-trips the B set alongside A", async () => {
    let index = "";
    const storage: IndexStorage = {
      get: () => index || null,
      set: (v) => { index = v; },
    };
    const store = new ProjectStore(new MemoryProjectBackend(), storage);
    const input = {
      name: "AB song", songId: null, songTitle: "Song",
      modelId: "a-model", modelName: "A Model", sampleRate: 44100,
      durationSec: 1, loopRegion: null, appVersion: "0.7.27",
      stems: [{
        name: "vocals", pcm16: floatToPcm16(new Float32Array([0.1, -0.1, 0.2, -0.2])),
        semitones: 0, gain: 1, muted: false, detached: false,
      }],
      bStems: [{
        name: "vocals", pcm16: floatToPcm16(new Float32Array([0.3, -0.3, 0.1, -0.1])),
        semitones: 2, gain: 0.5, muted: false, detached: false,
      }],
      bModelId: "b-model", bModelName: "B Model",
    };
    const meta = await store.save(input);
    expect(meta.bStems).toHaveLength(1);
    expect(meta.bModelName).toBe("B Model");
    const loaded = await store.load(meta.id);
    expect(loaded.stems).toHaveLength(1);
    expect(loaded.bStems).toHaveLength(1);
    expect(loaded.bStems[0].semitones).toBe(2);
    expect(loaded.bStems[0].stem.pcm16[0] / 32768).toBeCloseTo(0.3, 3);
    // Saving again without B drops it from the index.
    const meta2 = await store.save({ ...input, id: meta.id, bStems: null });
    expect(meta2.bStems).toBeUndefined();
    const loaded2 = await store.load(meta.id);
    expect(loaded2.bStems).toEqual([]);
  });
});

describe("cleanup models (#17)", () => {
  it("allowlists VR cleanup models with aggression by heaviness", () => {
    for (const file of [
      "UVR-DeNoise-Lite.pth", "UVR-DeEcho-DeReverb.pth",
      "UVR-De-Echo-Aggressive.pth",
    ]) {
      expect(server.isAudioSeparatorModelFile(file)).toBe(true);
      const spec = server.AUDIO_SEPARATOR_MODELS[file];
      expect(spec.arch).toBe("vr");
      expect(spec.quality).toBe(true);
    }
    const eco = server.audioSeparatorArgs(
      "UVR-DeEcho-DeReverb.pth", "eco", "/m", "/o", "/o/input.wav");
    const max = server.audioSeparatorArgs(
      "UVR-DeEcho-DeReverb.pth", "max", "/m", "/o", "/o/input.wav");
    expect(eco).toContain("--vr_aggression");
    expect(eco[eco.indexOf("--vr_aggression") + 1]).toBe("3");
    expect(max[max.indexOf("--vr_aggression") + 1]).toBe("5");
  });

  it("normalizes cleanup stem names via aliases, unknown passes through", () => {
    const spec = server.AUDIO_SEPARATOR_MODELS["UVR-DeEcho-DeReverb.pth"];
    expect(server.stemNameFromFile(
      "input_(No Reverb).wav", spec.stemAliases)).toBe("no-reverb");
    expect(server.stemNameFromFile(
      "input_(Reverb).wav", spec.stemAliases)).toBe("reverb");
    const denoise = server.AUDIO_SEPARATOR_MODELS["UVR-DeNoise-Lite.pth"];
    expect(server.stemNameFromFile(
      "input_(Noise).wav", denoise.stemAliases)).toBe("noise");
    expect(server.stemNameFromFile(
      "input_(Something Else).wav", denoise.stemAliases)).toBe("something else");
  });
});

describe("storage manager (#18)", () => {
  it("categorizes OPFS paths", () => {
    expect(categoryForPath("models/spleeter-2stems-fp16")).toBe("models");
    expect(categoryForPath("audio/song-1")).toBe("songs");
    expect(categoryForPath("projects/project-1")).toBe("projects");
    expect(categoryForPath("peaks/song-1.bin")).toBe("peaks");
    expect(categoryForPath("checkpoints/seg-0.bin")).toBe("checkpoints");
    expect(categoryForPath("whatever/x")).toBe("other");
  });

  it("summarizes biggest-first with entries sorted", () => {
    const cats = summarizeStorage([
      { path: "models/small", bytes: 10, files: 1 },
      { path: "models/big", bytes: 100, files: 2 },
      { path: "audio/song-1", bytes: 50, files: 1 },
      { path: "peaks/song-1.bin", bytes: 16, files: 1 },
    ]);
    expect(cats.map((c) => c.id)).toEqual(["models", "songs", "peaks"]);
    expect(cats[0].bytes).toBe(110);
    expect(cats[0].entries.map((e) => e.path)).toEqual(
      ["models/big", "models/small"]);
    expect(cats[0].label).toBe("Downloaded models");
  });
});
