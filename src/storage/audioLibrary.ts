/**
 * Saved-songs library: every uploaded / YouTube-fetched audio file is kept
 * (original bytes in OPFS, metadata index in localStorage) so it stays
 * selectable in the Studio's own song selector — independent of the
 * separation-model selector, view switches, and page reloads.
 * Falls back to in-memory blobs when OPFS is unavailable (session-only,
 * surfaced via `persistent`).
 */

export interface SavedSong {
  id: string;
  title: string;
  /** Provenance shown to the user (upload / YouTube codec+bitrate / …). */
  origin: string;
  sizeBytes: number;
  durationSec: number;
  mimeType: string;
  addedAt: number;
  /**
   * Stable identity of the source (e.g. "youtube:<videoUrl>:<formatId>").
   * Re-downloading the same source replaces the entry even if the byte
   * size differs slightly, instead of piling up near-duplicates (bug #5).
   */
  sourceKey?: string;
}

const INDEX_KEY = "out-of-pitch:saved-songs";
const SELECTED_KEY = "out-of-pitch:selected-song";

export function parseSongIndex(raw: string | null): SavedSong[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is SavedSong =>
        !!s && typeof s === "object" &&
        typeof (s as SavedSong).id === "string" &&
        typeof (s as SavedSong).title === "string",
    );
  } catch {
    return [];
  }
}

/**
 * Insert or replace (same id, same sourceKey = same source re-fetched, or
 * same title+size = same file re-uploaded). Newest first.
 */
export function upsertSong(songs: SavedSong[], song: SavedSong): SavedSong[] {
  const rest = songs.filter(
    (s) => s.id !== song.id &&
      !(song.sourceKey && s.sourceKey === song.sourceKey) &&
      !(s.title === song.title && s.sizeBytes === song.sizeBytes),
  );
  return [song, ...rest];
}

export function removeSong(songs: SavedSong[], id: string): SavedSong[] {
  return songs.filter((s) => s.id !== id);
}

export function loadSelectedSongId(): string | null {
  try { return localStorage.getItem(SELECTED_KEY); } catch { return null; }
}

export function saveSelectedSongId(id: string | null): void {
  try {
    if (id) localStorage.setItem(SELECTED_KEY, id);
    else localStorage.removeItem(SELECTED_KEY);
  } catch { /* storage full/blocked: selection just won't survive reload */ }
}

const memoryBlobs = new Map<string, Blob>();

async function opfsAudioDir(): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle("audio", { create: true });
  } catch {
    return null;
  }
}

export class AudioLibrary {
  readonly persistent: boolean;

  constructor() {
    this.persistent = typeof navigator !== "undefined" && !!navigator.storage?.getDirectory;
  }

  list(): SavedSong[] {
    try { return parseSongIndex(localStorage.getItem(INDEX_KEY)); } catch { return []; }
  }

  private saveIndex(songs: SavedSong[]): void {
    localStorage.setItem(INDEX_KEY, JSON.stringify(songs));
  }

  /** Store the original bytes + index entry. Returns the saved record. */
  async add(blob: Blob, title: string, origin: string, durationSec: number, sourceKey?: string): Promise<SavedSong> {
    const existing = this.list().find(
      (s) => (sourceKey && s.sourceKey === sourceKey) || (s.title === title && s.sizeBytes === blob.size),
    );
    const song: SavedSong = {
      id: existing?.id ?? `song-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      origin,
      sizeBytes: blob.size,
      durationSec,
      mimeType: blob.type || "audio/*",
      addedAt: existing?.addedAt ?? Date.now(),
      sourceKey: sourceKey ?? existing?.sourceKey,
    };
    const dir = await opfsAudioDir();
    if (dir) {
      const handle = await dir.getFileHandle(song.id, { create: true });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
    } else {
      memoryBlobs.set(song.id, blob);
    }
    this.saveIndex(upsertSong(this.list(), song));
    return song;
  }

  async load(id: string): Promise<Blob | null> {
    const mem = memoryBlobs.get(id);
    if (mem) return mem;
    const dir = await opfsAudioDir();
    if (!dir) return null;
    try {
      const handle = await dir.getFileHandle(id);
      return await handle.getFile();
    } catch {
      return null;
    }
  }

  async delete(id: string): Promise<void> {
    memoryBlobs.delete(id);
    const dir = await opfsAudioDir();
    if (dir) await dir.removeEntry(id).catch(() => undefined);
    this.saveIndex(removeSong(this.list(), id));
    if (loadSelectedSongId() === id) saveSelectedSongId(null);
  }
}
