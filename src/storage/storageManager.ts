/**
 * Roadmap #18 storage manager: honest accounting of what the app keeps
 * on this device. OPFS layout by top-level directory:
 *   models/<modelId>/…   downloaded model files
 *   audio/<songId>       saved songs (original bytes)
 *   projects/<id>/…      project stem WAVs (+ B set, roadmap #13)
 *   peaks/<songId>.bin   waveform peaks cache (safe to clear)
 *   checkpoints/…        separation resume segments (clearing loses Resume)
 * Cache Storage holds the app shell + ONNX Runtime (clearing forces a
 * re-download on next use; offline separation needs it back).
 * Sizes are measured by walking the handles, never estimated from
 * catalog numbers; quota comes from navigator.storage.estimate().
 */

export type StorageCategoryId =
  | "models" | "songs" | "projects" | "peaks" | "checkpoints" | "other";

export interface StorageEntry {
  /** Path relative to OPFS root, e.g. "models/spleeter-2stems-fp16". */
  path: string;
  bytes: number;
  files: number;
}

export interface StorageCategory {
  id: StorageCategoryId;
  label: string;
  bytes: number;
  entries: StorageEntry[];
}

export interface StorageReport {
  persistent: boolean;
  categories: StorageCategory[];
  totalBytes: number;
  usageBytes: number | null;
  quotaBytes: number | null;
  caches: { name: string; entries: number }[];
}

const CATEGORY_LABELS: Record<StorageCategoryId, string> = {
  models: "Downloaded models",
  songs: "Saved songs",
  projects: "Projects",
  peaks: "Waveform cache",
  checkpoints: "Separation checkpoints",
  other: "Other app data",
};

export function categoryForPath(path: string): StorageCategoryId {
  const top = path.split("/")[0];
  switch (top) {
    case "models": return "models";
    case "audio": return "songs";
    case "projects": return "projects";
    case "peaks": return "peaks";
    case "checkpoints": return "checkpoints";
    default: return "other";
  }
}

/** Group measured entries into labelled categories, biggest first. */
export function summarizeStorage(entries: StorageEntry[]): StorageCategory[] {
  const byId = new Map<StorageCategoryId, StorageCategory>();
  for (const entry of entries) {
    const id = categoryForPath(entry.path);
    const cat = byId.get(id) ?? { id, label: CATEGORY_LABELS[id], bytes: 0, entries: [] };
    cat.bytes += entry.bytes;
    cat.entries.push(entry);
    byId.set(id, cat);
  }
  for (const cat of byId.values()) {
    cat.entries.sort((a, b) => b.bytes - a.bytes);
  }
  return [...byId.values()].sort((a, b) => b.bytes - a.bytes);
}

interface DirHandleLike {
  kind: "directory";
  name: string;
  values(): AsyncIterable<DirHandleLike | FileHandleLike>;
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>;
}
interface FileHandleLike {
  kind: "file";
  name: string;
  getFile(): Promise<{ size: number }>;
}

async function measureDir(
  dir: DirHandleLike, path: string,
): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  for await (const handle of dir.values()) {
    if (handle.kind === "file") {
      files++;
      try { bytes += (await handle.getFile()).size; } catch { /* vanished mid-walk */ }
    } else {
      const sub = await measureDir(handle, `${path}/${handle.name}`);
      bytes += sub.bytes;
      files += sub.files;
    }
  }
  return { bytes, files };
}

/**
 * Walk OPFS two levels deep: entries are models/<id>, projects/<id>,
 * audio/<songId>, peaks/<file>, … so the UI can offer per-item delete
 * where an index exists (models/songs/projects) and category clears
 * for caches.
 */
export async function measureStorage(): Promise<StorageReport> {
  const persistent = typeof navigator !== "undefined" && !!navigator.storage?.getDirectory;
  const entries: StorageEntry[] = [];
  if (persistent) {
    try {
      const root = await navigator.storage.getDirectory() as unknown as DirHandleLike;
      for await (const handle of root.values()) {
        if (handle.kind === "file") {
          let bytes = 0;
          try { bytes = (await handle.getFile()).size; } catch { /* ignore */ }
          entries.push({ path: handle.name, bytes, files: 1 });
        } else {
          let any = false;
          for await (const child of handle.values()) {
            any = true;
            if (child.kind === "file") {
              let bytes = 0;
              try { bytes = (await child.getFile()).size; } catch { /* ignore */ }
              entries.push({ path: `${handle.name}/${child.name}`, bytes, files: 1 });
            } else {
              const sub = await measureDir(child, `${handle.name}/${child.name}`);
              entries.push({ path: `${handle.name}/${child.name}`, ...sub });
            }
          }
          if (!any) entries.push({ path: handle.name, bytes: 0, files: 0 });
        }
      }
    } catch { /* OPFS unavailable: report says session-only */ }
  }
  let usageBytes: number | null = null;
  let quotaBytes: number | null = null;
  try {
    const est = await navigator.storage.estimate();
    usageBytes = est.usage ?? null;
    quotaBytes = est.quota ?? null;
  } catch { /* estimate unsupported */ }
  const caches: { name: string; entries: number }[] = [];
  try {
    for (const name of await globalThis.caches.keys()) {
      const cache = await globalThis.caches.open(name);
      caches.push({ name, entries: (await cache.keys()).length });
    }
  } catch { /* Cache Storage unavailable */ }
  const categories = summarizeStorage(entries);
  return {
    persistent,
    categories,
    totalBytes: categories.reduce((sum, c) => sum + c.bytes, 0),
    usageBytes, quotaBytes, caches,
  };
}

/** Remove one OPFS top-level directory (peaks/checkpoints clears). */
export async function clearOpfsDir(name: "peaks" | "checkpoints"): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(name, { recursive: true }).catch(() => undefined);
}

/** Delete every Cache Storage cache (app shell + ORT re-download next use). */
export async function clearAppCaches(): Promise<number> {
  let deleted = 0;
  for (const name of await globalThis.caches.keys()) {
    if (await globalThis.caches.delete(name)) deleted++;
  }
  return deleted;
}
