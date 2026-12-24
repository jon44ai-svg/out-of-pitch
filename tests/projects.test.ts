import { floatToPcm16 } from "../src/audio/pcm16";
import { describe, expect, it } from "vitest";
import {
  MemoryProjectBackend, ProjectStore, decodeWavPcm, parseProjectIndex,
  removeProject, restoreStemStates, upsertProject,
  type IndexStorage, type ProjectMeta, type ProjectSaveInput,
} from "../src/storage/projects";
import { encodeWav } from "../src/audio/audio";

const pcm = (values: number[]) => new Float32Array(values);
const pcm16 = (values: number[]) => floatToPcm16(pcm(values));

function saveInput(over: Partial<ProjectSaveInput> = {}): ProjectSaveInput {
  return {
    name: "My song",
    songId: "song-1",
    songTitle: "My song.mp3",
    modelId: "spleeter-2s",
    modelName: "Spleeter 2-stem (fp16)",
    sampleRate: 44100,
    durationSec: 2,
    stems: [
      { name: "vocals", pcm16: pcm16([0.5, -0.5, 0.25, -0.25]), semitones: 2, gain: 1.5, muted: false, detached: false },
      { name: "accompaniment", pcm16: pcm16([0.1, 0.2, -0.1, -0.2]), semitones: 0, gain: 0.8, muted: true, detached: true },
    ],
    loopRegion: { startSec: 0.5, endSec: 1.5, on: true },
    appVersion: "0.7.18",
    now: 1_700_000_000_000,
    ...over,
  };
}

function memoryIndex(): IndexStorage & { value: string | null } {
  return {
    value: null,
    get() { return this.value; },
    set(v: string) { this.value = v; },
  };
}

describe("project WAV stem encoding", () => {
  it("round-trips 16-bit WAV within quantization error", () => {
    const original = pcm([0, 1, -1, 0.123456, -0.987, 0.5]);
    const wav = encodeWav(original, 44100);
    return wav.arrayBuffer().then((bytes) => {
      const { pcm16: decoded, sampleRate } = decodeWavPcm(bytes);
      expect(sampleRate).toBe(44100);
      expect(decoded.length).toBe(original.length);
      decoded.forEach((v, i) => expect(Math.abs(v / 32768 - original[i])).toBeLessThan(2 / 32767));
    });
  });

  it("rejects non-WAV bytes instead of returning garbage", () => {
    expect(() => decodeWavPcm(new ArrayBuffer(64))).toThrow(/not a WAV/);
  });
});

describe("project index", () => {
  const meta = (id: string, updatedAt: number): ProjectMeta => ({
    schema: 1, id, name: id, songId: null, songTitle: id, modelId: "m", modelName: "M",
    sampleRate: 44100, durationSec: 1, stems: [], loopRegion: null,
    createdAt: updatedAt, updatedAt, appVersion: "0.7.18", sizeBytes: 10,
  });

  it("upserts by id, newest-updated first; removes by id", () => {
    let list = upsertProject([], meta("a", 1));
    list = upsertProject(list, meta("b", 2));
    list = upsertProject(list, meta("a", 3));
    expect(list.map((p) => p.id)).toEqual(["a", "b"]);
    expect(removeProject(list, "a").map((p) => p.id)).toEqual(["b"]);
  });

  it("tolerates a corrupt index", () => {
    expect(parseProjectIndex(null)).toEqual([]);
    expect(parseProjectIndex("not json")).toEqual([]);
    expect(parseProjectIndex('[{"id":"x","name":"n","stems":[]},42]')).toHaveLength(1);
  });
});

describe("ProjectStore save/list/load/delete (in-memory backend)", () => {
  it("saves meta + stems and loads them back with mixer state", async () => {
    const backend = new MemoryProjectBackend();
    const store = new ProjectStore(backend, memoryIndex());
    expect(store.persistent).toBe(false); // memory backend = session-only, UI disables

    const saved = await store.save(saveInput());
    expect(saved.id).toMatch(/^project-/);
    expect(saved.sizeBytes).toBeGreaterThan(0);
    expect(saved.createdAt).toBe(1_700_000_000_000);
    expect(store.list().map((p) => p.id)).toEqual([saved.id]);
    expect([...backend.files.keys()].sort()).toEqual([
      `${saved.id}/stem-0.wav`, `${saved.id}/stem-1.wav`,
    ]);

    const { meta, stems } = await store.load(saved.id);
    expect(meta.songId).toBe("song-1");
    expect(meta.modelName).toBe("Spleeter 2-stem (fp16)");
    expect(meta.loopRegion).toEqual({ startSec: 0.5, endSec: 1.5, on: true });
    expect(stems.map((s) => s.stem.name)).toEqual(["vocals", "accompaniment"]);
    expect(stems[0]).toMatchObject({ semitones: 2, gain: 1.5, muted: false, detached: false, rendered: null });
    expect(stems[1]).toMatchObject({ semitones: 0, gain: 0.8, muted: true, detached: true });
    expect(Math.abs(stems[0].stem.pcm16[0] / 32768 - 0.5)).toBeLessThan(2 / 32767);
  });

  it("saving again with the same id updates in place, keeping createdAt", async () => {
    const store = new ProjectStore(new MemoryProjectBackend(), memoryIndex());
    const first = await store.save(saveInput());
    const second = await store.save(saveInput({
      id: first.id, name: "Renamed", now: 1_700_000_100_000,
      stems: [{ name: "vocals", pcm16: pcm16([0.9, 0.9]), semitones: -3, gain: 1, muted: false, detached: false }],
    }));
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.updatedAt).toBe(1_700_000_100_000);
    expect(store.list()).toHaveLength(1);
    const { stems } = await store.load(first.id);
    expect(stems).toHaveLength(1);
    expect(stems[0].semitones).toBe(-3);
  });

  it("delete removes files and index entry", async () => {
    const backend = new MemoryProjectBackend();
    const store = new ProjectStore(backend, memoryIndex());
    const saved = await store.save(saveInput());
    await store.delete(saved.id);
    expect(store.list()).toEqual([]);
    expect(backend.files.size).toBe(0);
    await expect(store.load(saved.id)).rejects.toThrow(/no longer in the list/);
  });

  it("load fails loudly naming the missing stem, never partial", async () => {
    const backend = new MemoryProjectBackend();
    const store = new ProjectStore(backend, memoryIndex());
    const saved = await store.save(saveInput());
    backend.files.delete(`${saved.id}/stem-1.wav`);
    await expect(store.load(saved.id)).rejects.toThrow(/"accompaniment" is missing/);
  });

  it("quota/write failure propagates and leaves no listed project", async () => {
    const backend = new MemoryProjectBackend();
    backend.write = async () => { throw new Error("QuotaExceededError"); };
    const store = new ProjectStore(backend, memoryIndex());
    await expect(store.save(saveInput())).rejects.toThrow(/QuotaExceededError/);
    expect(store.list()).toEqual([]);
  });

  it("refuses to save with no stems", async () => {
    const store = new ProjectStore(new MemoryProjectBackend(), memoryIndex());
    await expect(store.save(saveInput({ stems: [] }))).rejects.toThrow(/Nothing to save/);
  });
});

describe("restoreStemStates", () => {
  it("pairs PCM with saved mixer settings and throws on a gap", () => {
    const meta = {
      stems: [
        { name: "vocals", file: "stem-0.wav", frames: 1, semitones: 4, gain: 2, muted: false, detached: false },
      ],
    } as ProjectMeta;
    const restored = restoreStemStates(meta, [{ name: "vocals", pcm16: pcm16([0.1, 0.2]), sampleRate: 44100 }]);
    expect(restored[0]).toMatchObject({ semitones: 4, gain: 2, rendered: null });
    expect(restored[0].stem.pcm16).toEqual(pcm16([0.1, 0.2]));
    expect(() => restoreStemStates(meta, [])).toThrow(/"vocals" is missing/);
  });
});
