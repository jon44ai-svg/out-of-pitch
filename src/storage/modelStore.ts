import type { AudioModel, ModelFile } from "../types";
import { totalSizeBytes } from "../types";
import type { PerfOverrides } from "../runtime/perfConfig";

/**
 * Model file storage in OPFS (Origin Private File System): survives reloads,
 * works offline, no server. Falls back to in-memory when OPFS is unavailable
 * (older browsers) — downloads then last only for the session, and the UI
 * says so via `persistent`.
 */

export type DownloadPolicy = "ask" | "always" | "never";

export type Heaviness = "eco" | "balanced" | "max";
/** local: separate in browser. companion: PWA is only a client, a faster
 *  native companion server does separation (and YouTube). */
export type ComputeMode = "local" | "companion" | "native";
export type ExportFormat = "wav" | "mp3" | "m4a" | "opus";

export interface Settings {
  downloadPolicy: DownloadPolicy;
  companionUrl: string;
  /** How hard separation may push the phone: eco yields + smaller overlap. */
  heaviness: Heaviness;
  /** Per-mode numeric overrides over public/perf.json defaults. */
  perfOverrides?: PerfOverrides;
  computeMode: ComputeMode;
  /**
   * True once the user picks a compute mode themselves. Until then a
   * reachable companion auto-switches computeMode to "companion" on
   * start (fresh APK storage defaults to local and Jon never found the
   * picker -- 2026-12-24). A stored pre-flag "companion" counts as
   * explicit; stored "local" without the flag does not.
   */
  computeModeExplicit?: boolean;
  exportFormat: ExportFormat;
  accent: string;
  animations: boolean;
  visualizer: boolean;
  showResourceMonitor: boolean;
  /** APK: check GitHub Releases on launch and offer updates. */
  autoUpdateCheck: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  downloadPolicy: "ask",
  companionUrl: "http://localhost:8787",
  heaviness: "balanced",
  computeMode: "local",
  exportFormat: "wav",
  accent: "#b18cff",
  animations: true,
  visualizer: true,
  showResourceMonitor: true,
  autoUpdateCheck: true,
};

const SETTINGS_KEY = "out-of-pitch:settings";
const ACTIVE_KEY = "out-of-pitch:active-models";
const IMPORTED_KEY = "out-of-pitch:imported-csv";

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const stored = JSON.parse(raw) as Partial<Settings>;
      const settings = { ...DEFAULT_SETTINGS, ...stored };
      if (stored.computeMode === "companion" && stored.computeModeExplicit === undefined) {
        settings.computeModeExplicit = true;
      }
      return settings;
    }
  } catch { /* corrupted settings fall back to defaults */ }
  return { ...DEFAULT_SETTINGS };
}

export function saveSettings(settings: Settings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

/** Active model id per task — "choose which model for each part". */
export function loadActiveModels(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(ACTIVE_KEY) ?? "{}"); } catch { return {}; }
}

export function setActiveModel(task: string, modelId: string): void {
  const active = loadActiveModels();
  active[task] = modelId;
  localStorage.setItem(ACTIVE_KEY, JSON.stringify(active));
}

export function loadImportedCsv(): string | null {
  return localStorage.getItem(IMPORTED_KEY);
}

export function saveImportedCsv(csv: string): void {
  localStorage.setItem(IMPORTED_KEY, csv);
}

const memoryFiles = new Map<string, ArrayBuffer>();

async function opfsDir(modelId: string): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    const models = await root.getDirectoryHandle("models", { create: true });
    return await models.getDirectoryHandle(modelId, { create: true });
  } catch {
    return null;
  }
}

/**
 * OPFS-only model read, usable from the separation worker (roadmap #1):
 * `navigator.storage.getDirectory()` works in dedicated workers, so model
 * bytes normally never cross postMessage. The in-memory fallback map above
 * is main-thread-only; when OPFS is unavailable the client posts the bytes.
 */
export async function readModelFileOpfs(
  modelId: string, fileName: string,
): Promise<ArrayBuffer | null> {
  const dir = await opfsDir(modelId);
  if (!dir) return null;
  try {
    const handle = await dir.getFileHandle(fileName);
    return await (await handle.getFile()).arrayBuffer();
  } catch {
    return null;
  }
}

export class ModelStore {
  readonly persistent: boolean;

  constructor() {
    this.persistent = typeof navigator !== "undefined" && !!navigator.storage?.getDirectory;
  }

  private key(modelId: string, fileName: string): string {
    return `${modelId}/${fileName}`;
  }

  async hasFile(modelId: string, file: ModelFile): Promise<boolean> {
    const data = await this.readFile(modelId, file.name);
    if (!data) return false;
    return file.sizeBytes === 0 || data.byteLength === file.sizeBytes;
  }

  async isReady(model: AudioModel): Promise<boolean> {
    if (model.files.length === 0) return false;
    for (const file of model.files) if (!(await this.hasFile(model.id, file))) return false;
    return true;
  }

  async readFile(modelId: string, fileName: string): Promise<ArrayBuffer | null> {
    const mem = memoryFiles.get(this.key(modelId, fileName));
    if (mem) return mem;
    return readModelFileOpfs(modelId, fileName);
  }

  private async writeFile(modelId: string, fileName: string, data: ArrayBuffer): Promise<void> {
    const dir = await opfsDir(modelId);
    if (!dir) { memoryFiles.set(this.key(modelId, fileName), data); return; }
    const handle = await dir.getFileHandle(fileName, { create: true });
    const writable = await handle.createWritable();
    await writable.write(data);
    await writable.close();
  }

  async deleteModel(model: AudioModel): Promise<void> {
    for (const file of model.files) memoryFiles.delete(this.key(model.id, file.name));
    try {
      const root = await navigator.storage.getDirectory();
      const models = await root.getDirectoryHandle("models");
      await models.removeEntry(model.id, { recursive: true });
    } catch { /* already gone */ }
  }

  async storageEstimate(): Promise<{ usage: number; quota: number } | null> {
    try {
      const est = await navigator.storage.estimate();
      return { usage: est.usage ?? 0, quota: est.quota ?? 0 };
    } catch {
      return null;
    }
  }

  /**
   * Download every file of a model with progress + sha256 verification.
   * Caller is responsible for the ask/always/never policy decision and for
   * showing the total size first (see totalSizeBytes).
   */
  async download(
    model: AudioModel,
    onProgress: (doneBytes: number, totalBytes: number, fileName: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const total = totalSizeBytes(model);
    let doneBase = 0;
    for (const file of model.files) {
      if (await this.hasFile(model.id, file)) {
        doneBase += file.sizeBytes;
        onProgress(doneBase, total, file.name);
        continue;
      }
      const response = await fetch(file.url, { signal });
      if (!response.ok || !response.body) throw new Error(`Download failed: ${file.name} (HTTP ${response.status})`);
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        onProgress(doneBase + received, total, file.name);
      }
      const data = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
      if (file.sizeBytes > 0 && received !== file.sizeBytes) {
        throw new Error(`${file.name}: got ${received} bytes, expected ${file.sizeBytes}. Not saved.`);
      }
      if (file.sha256) {
        const digest = await crypto.subtle.digest("SHA-256", data);
        const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
        if (hex !== file.sha256.toLowerCase()) throw new Error(`${file.name}: sha256 mismatch. Not saved.`);
      }
      await this.writeFile(model.id, file.name, data.buffer);
      doneBase += received;
    }
  }
}
