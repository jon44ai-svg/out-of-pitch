/**
 * Batch separation queue (roadmap #11): pure state machine + persisted
 * metadata. Items reference saved songs by id (audio stays in the song
 * library / OPFS), so the queue survives reload: queued items stay
 * queued, a running item is honestly restored as queued with a
 * "restarted" note (its in-flight separation did not survive), done /
 * failed items keep their outcome. Processing itself lives in App
 * (sequential, one separation at a time, results auto-saved as
 * projects).
 */

export type BatchItemStatus = "queued" | "running" | "done" | "failed" | "cancelled";
export type BatchRoute = "auto" | "companion" | "local";

export interface BatchItem {
  id: string;
  songId: string;
  songTitle: string;
  modelId: string;
  modelName: string;
  route: BatchRoute;
  status: BatchItemStatus;
  /** 0..1 while running, null when unknown. */
  fraction: number | null;
  /** Failure / cancel / restart reason, shown in the UI. */
  note: string | null;
  /** Auto-saved project id when done. */
  projectId: string | null;
  queuedAt: number;
  finishedAt: number | null;
}

const STORAGE_KEY = "out-of-pitch:batch-queue";

export function newBatchItem(input: {
  songId: string; songTitle: string; modelId: string; modelName: string;
  route: BatchRoute; now?: number; id?: string;
}): BatchItem {
  const now = input.now ?? Date.now();
  return {
    id: input.id ?? `batch-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    songId: input.songId,
    songTitle: input.songTitle,
    modelId: input.modelId,
    modelName: input.modelName,
    route: input.route,
    status: "queued",
    fraction: null,
    note: null,
    projectId: null,
    queuedAt: now,
    finishedAt: null,
  };
}

/** Append, skipping an identical queued/running item (same song+model+route). */
export function enqueueBatch(items: BatchItem[], item: BatchItem): BatchItem[] {
  const duplicate = items.some((x) =>
    (x.status === "queued" || x.status === "running") &&
    x.songId === item.songId && x.modelId === item.modelId && x.route === item.route);
  return duplicate ? items : [...items, item];
}

function patch(items: BatchItem[], id: string, change: Partial<BatchItem>): BatchItem[] {
  return items.map((x) => (x.id === id ? { ...x, ...change } : x));
}

export function markBatchRunning(items: BatchItem[], id: string): BatchItem[] {
  return patch(items, id, { status: "running", fraction: null, note: null });
}

export function markBatchProgress(items: BatchItem[], id: string, fraction: number | null): BatchItem[] {
  const clamped = fraction === null ? null : Math.min(1, Math.max(0, fraction));
  return items.map((x) => (x.id === id && x.status === "running" ? { ...x, fraction: clamped } : x));
}

export function markBatchDone(items: BatchItem[], id: string, projectId: string | null, now = Date.now()): BatchItem[] {
  return patch(items, id, {
    status: "done", fraction: 1, projectId, finishedAt: now,
    note: projectId ? null : "separated, but the project could not be auto-saved",
  });
}

export function markBatchFailed(items: BatchItem[], id: string, reason: string, now = Date.now()): BatchItem[] {
  return patch(items, id, { status: "failed", note: reason, finishedAt: now });
}

export function cancelBatchItem(items: BatchItem[], id: string, now = Date.now()): BatchItem[] {
  return items.map((x) => (x.id === id && (x.status === "queued" || x.status === "running")
    ? { ...x, status: "cancelled" as const, note: "cancelled", finishedAt: now }
    : x));
}

/** Cancel everything not finished; done/failed history is kept. */
export function cancelAllBatch(items: BatchItem[], now = Date.now()): BatchItem[] {
  return items.map((x) => (x.status === "queued" || x.status === "running"
    ? { ...x, status: "cancelled" as const, note: "cancelled", finishedAt: now }
    : x));
}

/** Drop finished history (done/failed/cancelled), keep pending work. */
export function clearFinishedBatch(items: BatchItem[]): BatchItem[] {
  return items.filter((x) => x.status === "queued" || x.status === "running");
}

export function nextQueuedBatch(items: BatchItem[]): BatchItem | null {
  return items.find((x) => x.status === "queued") ?? null;
}

export function batchSummary(items: BatchItem[]): {
  queued: number; running: number; done: number; failed: number; cancelled: number;
} {
  const summary = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
  for (const item of items) summary[item.status]++;
  return summary;
}

export function serializeBatchQueue(items: BatchItem[]): string {
  return JSON.stringify({ schema: 1, items });
}

/**
 * Parse persisted queue. A persisted "running" item means the app died
 * or reloaded mid-separation: restore it as queued with an honest note
 * so it runs again from the start (companion jobs / local segments do
 * not resume across reloads here).
 */
export function parseBatchQueue(raw: string | null): BatchItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { items?: unknown };
    if (!Array.isArray(parsed.items)) return [];
    const items: BatchItem[] = [];
    for (const rawItem of parsed.items) {
      const x = rawItem as Partial<BatchItem>;
      if (!x || typeof x.id !== "string" || typeof x.songId !== "string" ||
          typeof x.modelId !== "string") continue;
      const status = (["queued", "running", "done", "failed", "cancelled"] as const)
        .includes(x.status as BatchItemStatus) ? x.status as BatchItemStatus : "queued";
      items.push({
        id: x.id,
        songId: x.songId,
        songTitle: typeof x.songTitle === "string" ? x.songTitle : "Untitled",
        modelId: x.modelId,
        modelName: typeof x.modelName === "string" ? x.modelName : x.modelId,
        route: x.route === "companion" || x.route === "local" ? x.route : "auto",
        status: status === "running" ? "queued" : status,
        fraction: null,
        note: status === "running"
          ? "restarted after reload — the interrupted run did not finish"
          : typeof x.note === "string" ? x.note : null,
        projectId: typeof x.projectId === "string" ? x.projectId : null,
        queuedAt: typeof x.queuedAt === "number" ? x.queuedAt : 0,
        finishedAt: typeof x.finishedAt === "number" ? x.finishedAt : null,
      });
    }
    return items;
  } catch {
    return [];
  }
}

export interface BatchStorage {
  get(): string | null;
  set(value: string): void;
}

const localBatchStorage: BatchStorage = {
  get: () => { try { return localStorage.getItem(STORAGE_KEY); } catch { return null; } },
  set: (value) => { try { localStorage.setItem(STORAGE_KEY, value); } catch { /* best-effort */ } },
};

export function loadBatchQueue(storage: BatchStorage = localBatchStorage): BatchItem[] {
  return parseBatchQueue(storage.get());
}

export function saveBatchQueue(items: BatchItem[], storage: BatchStorage = localBatchStorage): void {
  storage.set(serializeBatchQueue(items));
}
