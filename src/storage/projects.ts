import { encodeWav16 } from "../audio/audio";
import { makeStem16 } from "../audio/pcm16";
import type { Stem } from "../types";
import { clampMix, defaultMix, type StemEq } from "../audio/mixer";

/**
 * Project save/load (roadmap #5): separated stems + mixer state survive
 * reopening the app. Layout in OPFS: projects/<id>/stem-<i>.wav (16-bit
 * WAV via encodeWav — half the bytes of raw f32, and the files stay
 * playable outside the app; a 4-stem 4-min project is ~42 MB). The
 * metadata index (name, song/model identity, per-stem mixer settings,
 * loop region, timestamps, size) lives in localStorage, same pattern as
 * the saved-songs library. Without OPFS the store is session-only
 * (`persistent=false`) and the UI disables saving with a clear status —
 * never a silent pretend-save. Write errors (quota etc.) propagate to
 * the caller, which surfaces them.
 */

export interface ProjectStemMeta {
  name: string;
  /** File name inside projects/<id>/. */
  file: string;
  frames: number;
  semitones: number;
  gain: number;
  muted: boolean;
  detached: boolean;
  /** Roadmap #12 (optional: older projects lack them -> defaults). */
  pan?: number;
  eq?: StemEq;
  solo?: boolean;
}

export interface ProjectMeta {
  schema: 1;
  id: string;
  name: string;
  /** Saved-song id, when the source came from the library. */
  songId: string | null;
  songTitle: string;
  modelId: string;
  modelName: string;
  sampleRate: number;
  durationSec: number;
  stems: ProjectStemMeta[];
  /** Roadmap #13: optional B stem set for A/B compare (bstem-<i>.wav). */
  bStems?: ProjectStemMeta[];
  bModelId?: string;
  bModelName?: string;
  loopRegion: { startSec: number; endSec: number; on: boolean } | null;
  /** Roadmap #7: key/BPM analysis + global transpose + tempo (optional, older projects lack it). */
  musicTools?: {
    bpm: number | null; bpmConfidence: number;
    keyTonic: number | null; keyMode: "major" | "minor" | null; keyConfidence: number;
    transpose: number; tempo: number;
  } | null;
  createdAt: number;
  updatedAt: number;
  appVersion: string;
  /** Total stored bytes (stem WAVs + metadata), shown in the UI. */
  sizeBytes: number;
}

export interface ProjectSaveInput {
  /** Existing project id to update in place; omit for a new project. */
  id?: string;
  name: string;
  songId: string | null;
  songTitle: string;
  modelId: string;
  modelName: string;
  sampleRate: number;
  durationSec: number;
  stems: {
    name: string;
    pcm16: Int16Array;
    semitones: number;
    gain: number;
    muted: boolean;
    detached: boolean;
    pan?: number;
    eq?: StemEq;
    solo?: boolean;
  }[];
  /** Roadmap #13 B set; omit/null = project has no B. */
  bStems?: ProjectSaveInput["stems"] | null;
  bModelId?: string;
  bModelName?: string;
  loopRegion: ProjectMeta["loopRegion"];
  musicTools?: ProjectMeta["musicTools"];
  appVersion: string;
  /** Injectable clock for tests. */
  now?: number;
}

/** Mixer-ready stem state restored from a project (matches App's StemState). */
export interface RestoredStemState {
  stem: Stem;
  semitones: number;
  gain: number;
  muted: boolean;
  detached: boolean;
  pan: number;
  eq: StemEq;
  solo: boolean;
  rendered: Float32Array | null;
}

const INDEX_KEY = "out-of-pitch:projects";

/** Parse a 16-bit PCM WAV (as written by encodeWav16) to Int16 stem PCM. */
export function decodeWavPcm(bytes: ArrayBuffer): { pcm16: Int16Array; sampleRate: number } {
  const view = new DataView(bytes);
  const ascii = (offset: number, length: number) =>
    String.fromCharCode(...new Uint8Array(bytes, offset, length));
  if (bytes.byteLength < 44 || ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") {
    throw new Error("not a WAV file");
  }
  let sampleRate = 44100;
  let channels = 2;
  let bitsPerSample = 16;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = ascii(offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    if (chunkId === "fmt ") {
      channels = view.getUint16(dataStart + 2, true);
      sampleRate = view.getUint32(dataStart + 4, true);
      bitsPerSample = view.getUint16(dataStart + 14, true);
    } else if (chunkId === "data") {
      if (bitsPerSample !== 16) throw new Error(`unsupported WAV bits per sample: ${bitsPerSample}`);
      const samples = Math.floor(chunkSize / 2);
      const pcm16 = new Int16Array(samples);
      for (let i = 0; i < samples; i++) pcm16[i] = view.getInt16(dataStart + i * 2, true);
      if (channels === 1) {
        // Projects are always stereo; upmix defensively if a file is mono.
        const stereo = new Int16Array(samples * 2);
        for (let i = 0; i < samples; i++) { stereo[i * 2] = pcm16[i]; stereo[i * 2 + 1] = pcm16[i]; }
        return { pcm16: stereo, sampleRate };
      }
      return { pcm16, sampleRate };
    }
    offset = dataStart + chunkSize + (chunkSize % 2);
  }
  throw new Error("WAV file has no data chunk");
}

export function parseProjectIndex(raw: string | null): ProjectMeta[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is ProjectMeta =>
        !!p && typeof p === "object" &&
        typeof (p as ProjectMeta).id === "string" &&
        typeof (p as ProjectMeta).name === "string" &&
        Array.isArray((p as ProjectMeta).stems),
    );
  } catch {
    return [];
  }
}

/** Insert or replace by id, newest-updated first. */
export function upsertProject(projects: ProjectMeta[], project: ProjectMeta): ProjectMeta[] {
  return [project, ...projects.filter((p) => p.id !== project.id)]
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function removeProject(projects: ProjectMeta[], id: string): ProjectMeta[] {
  return projects.filter((p) => p.id !== id);
}

/** Pair loaded stem PCM with the saved mixer settings, in meta order. */
export function restoreStemStates(
  meta: ProjectMeta,
  loaded: { name: string; pcm16: Int16Array; sampleRate: number }[],
): RestoredStemState[] {
  return meta.stems.map((saved, i) => {
    const stem = loaded[i];
    if (!stem) throw new Error(`Project stem "${saved.name}" is missing from storage.`);
    return {
      stem: makeStem16(saved.name, stem.pcm16, stem.sampleRate),
      semitones: saved.semitones,
      gain: saved.gain,
      muted: saved.muted,
      detached: saved.detached,
      ...clampMix({ pan: saved.pan, eq: saved.eq, solo: saved.solo }),
      rendered: null,
    };
  });
}

/** File backend: OPFS in the app, in-memory shim in tests / no-OPFS. */
export interface ProjectBackend {
  readonly persistent: boolean;
  write(path: string, data: Blob): Promise<void>;
  read(path: string): Promise<Blob | null>;
  removeDir(prefix: string): Promise<void>;
}

export interface IndexStorage {
  get(): string | null;
  set(value: string): void;
}

const localIndex: IndexStorage = {
  get: () => { try { return localStorage.getItem(INDEX_KEY); } catch { return null; } },
  set: (value) => { localStorage.setItem(INDEX_KEY, value); },
};

async function opfsProjectsDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle("projects", { create });
  } catch {
    return null;
  }
}

class OpfsBackend implements ProjectBackend {
  readonly persistent = true;

  private async dirFor(path: string, create: boolean): Promise<{ dir: FileSystemDirectoryHandle; file: string } | null> {
    const [projectId, file] = path.split("/");
    const projects = await opfsProjectsDir(create);
    if (!projects || !projectId || !file) return null;
    try {
      return { dir: await projects.getDirectoryHandle(projectId, { create }), file };
    } catch {
      return null;
    }
  }

  async write(path: string, data: Blob): Promise<void> {
    const target = await this.dirFor(path, true);
    if (!target) throw new Error("Project storage is unavailable.");
    const handle = await target.dir.getFileHandle(target.file, { create: true });
    const writable = await handle.createWritable();
    await writable.write(data);
    await writable.close();
  }

  async read(path: string): Promise<Blob | null> {
    const target = await this.dirFor(path, false);
    if (!target) return null;
    try {
      return await (await target.dir.getFileHandle(target.file)).getFile();
    } catch {
      return null;
    }
  }

  async removeDir(prefix: string): Promise<void> {
    const projects = await opfsProjectsDir(false);
    if (projects) await projects.removeEntry(prefix, { recursive: true }).catch(() => undefined);
  }
}

export class MemoryProjectBackend implements ProjectBackend {
  readonly persistent = false;
  readonly files = new Map<string, Blob>();

  async write(path: string, data: Blob): Promise<void> { this.files.set(path, data); }
  async read(path: string): Promise<Blob | null> { return this.files.get(path) ?? null; }
  async removeDir(prefix: string): Promise<void> {
    for (const key of [...this.files.keys()]) {
      if (key.startsWith(`${prefix}/`)) this.files.delete(key);
    }
  }
}

function defaultBackend(): ProjectBackend {
  const hasOpfs = typeof navigator !== "undefined" && !!navigator.storage?.getDirectory;
  return hasOpfs ? new OpfsBackend() : new MemoryProjectBackend();
}

export class ProjectStore {
  readonly persistent: boolean;
  private backend: ProjectBackend;
  private index: IndexStorage;

  constructor(backend: ProjectBackend = defaultBackend(), index: IndexStorage = localIndex) {
    this.backend = backend;
    this.index = index;
    this.persistent = backend.persistent;
  }

  list(): ProjectMeta[] {
    return parseProjectIndex(this.index.get())
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private saveIndex(projects: ProjectMeta[]): void {
    this.index.set(JSON.stringify(projects));
  }

  /**
   * Write stem WAVs, then the index entry last (a failed/quota write
   * never leaves a listed project with missing stems; partial files are
   * cleaned up and the error propagates for the UI to surface).
   */
  async save(input: ProjectSaveInput): Promise<ProjectMeta> {
    if (!input.stems.length) throw new Error("Nothing to save: separate into stems first.");
    const now = input.now ?? Date.now();
    const existing = input.id ? this.list().find((p) => p.id === input.id) : undefined;
    const id = existing?.id ??
      `project-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const stemMetas: ProjectStemMeta[] = input.stems.map((stem, i) => ({
      name: stem.name,
      file: `stem-${i}.wav`,
      frames: stem.pcm16.length / 2,
      semitones: stem.semitones,
      gain: stem.gain,
      muted: stem.muted,
      detached: stem.detached,
      pan: stem.pan ?? defaultMix().pan,
      eq: stem.eq ?? defaultMix().eq,
      solo: !!stem.solo,
    }));
    const bStemMetas: ProjectStemMeta[] = (input.bStems ?? []).map((stem, i) => ({
      name: stem.name,
      file: `bstem-${i}.wav`,
      frames: stem.pcm16.length / 2,
      semitones: stem.semitones,
      gain: stem.gain,
      muted: stem.muted,
      detached: stem.detached,
      pan: stem.pan ?? defaultMix().pan,
      eq: stem.eq ?? defaultMix().eq,
      solo: !!stem.solo,
    }));
    const wavs = input.stems.map((stem) => encodeWav16(stem.pcm16, input.sampleRate));
    const bWavs = (input.bStems ?? []).map((stem) => encodeWav16(stem.pcm16, input.sampleRate));
    const meta: ProjectMeta = {
      schema: 1,
      id,
      name: input.name.trim() || input.songTitle,
      songId: input.songId,
      songTitle: input.songTitle,
      modelId: input.modelId,
      modelName: input.modelName,
      sampleRate: input.sampleRate,
      durationSec: input.durationSec,
      stems: stemMetas,
      ...(bStemMetas.length
        ? { bStems: bStemMetas, bModelId: input.bModelId, bModelName: input.bModelName }
        : {}),
      loopRegion: input.loopRegion,
      musicTools: input.musicTools ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      appVersion: input.appVersion,
      sizeBytes: 0,
    };
    meta.sizeBytes =
      wavs.reduce((sum, wav) => sum + wav.size, 0) +
      bWavs.reduce((sum, wav) => sum + wav.size, 0) +
      new TextEncoder().encode(JSON.stringify(meta)).length;
    try {
      for (let i = 0; i < wavs.length; i++) {
        await this.backend.write(`${id}/${stemMetas[i].file}`, wavs[i]);
      }
      for (let i = 0; i < bWavs.length; i++) {
        await this.backend.write(`${id}/${bStemMetas[i].file}`, bWavs[i]);
      }
      // Updating a project that dropped its B set: remove stale B files
      // so storage accounting stays honest.
      if (existing?.bStems && !bStemMetas.length) {
        for (const old of existing.bStems) {
          await this.backend.write(`${id}/${old.file}`, new Blob([])).catch(() => undefined);
        }
      }
      this.saveIndex(upsertProject(this.list(), meta));
    } catch (err) {
      if (!existing) await this.backend.removeDir(id).catch(() => undefined);
      throw err;
    }
    return meta;
  }

  /** Load meta + stem PCM. Throws with the missing stem named, never partial. */
  async load(id: string): Promise<{
    meta: ProjectMeta; stems: RestoredStemState[]; bStems: RestoredStemState[];
  }> {
    const meta = this.list().find((p) => p.id === id);
    if (!meta) throw new Error("That project is no longer in the list.");
    const loaded: { name: string; pcm16: Int16Array; sampleRate: number }[] = [];
    for (const stem of meta.stems) {
      const blob = await this.backend.read(`${id}/${stem.file}`);
      if (!blob) throw new Error(`Project stem "${stem.name}" is missing from storage — the project cannot be loaded.`);
      const { pcm16, sampleRate } = decodeWavPcm(await blob.arrayBuffer());
      loaded.push({ name: stem.name, pcm16, sampleRate });
    }
    const bLoaded: { name: string; pcm16: Int16Array; sampleRate: number }[] = [];
    for (const stem of meta.bStems ?? []) {
      const blob = await this.backend.read(`${id}/${stem.file}`);
      if (!blob) throw new Error(`Project B stem "${stem.name}" is missing from storage — the project cannot be loaded.`);
      const { pcm16, sampleRate } = decodeWavPcm(await blob.arrayBuffer());
      bLoaded.push({ name: stem.name, pcm16, sampleRate });
    }
    const bMeta = { ...meta, stems: meta.bStems ?? [] };
    return {
      meta,
      stems: restoreStemStates(meta, loaded),
      bStems: restoreStemStates(bMeta, bLoaded),
    };
  }

  /** Roadmap #19 sync: raw stem files of a project (for ZIP upload). */
  async readFiles(id: string): Promise<{ meta: ProjectMeta; files: { name: string; blob: Blob }[] }> {
    const meta = this.list().find((p) => p.id === id);
    if (!meta) throw new Error("That project is no longer in the list.");
    const files: { name: string; blob: Blob }[] = [];
    for (const stem of [...meta.stems, ...(meta.bStems ?? [])]) {
      const blob = await this.backend.read(`${id}/${stem.file}`);
      if (!blob) throw new Error(`Project stem "${stem.name}" is missing from storage.`);
      files.push({ name: stem.file, blob });
    }
    return { meta, files };
  }

  /** Roadmap #19 sync: write downloaded stem files + index entry last. */
  async importProject(
    meta: ProjectMeta, files: { name: string; blob: Blob }[],
  ): Promise<void> {
    for (const file of files) {
      await this.backend.write(`${meta.id}/${file.name}`, file.blob);
    }
    this.saveIndex(upsertProject(this.list(), meta));
  }

  /** Roadmap #19 sync: replace the metadata index with a merged one.
   *  Metadata-only entries (stems not on this device) load with an
   *  honest missing-stem error until their ZIP is pulled. */
  replaceIndex(projects: ProjectMeta[]): void {
    this.saveIndex([...projects].sort((a, b) => b.updatedAt - a.updatedAt));
  }

  async delete(id: string): Promise<void> {
    await this.backend.removeDir(id);
    this.saveIndex(removeProject(this.list(), id));
  }
}
