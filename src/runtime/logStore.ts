/**
 * Persistent log ring buffer (Jon 2026-12-26: logs weren't persistent,
 * export/share didn't work). Entries survive restart/crash in
 * localStorage, capped by count and bytes; each app launch appends a
 * session header with version/device/memory so an exported log is
 * self-describing. Storage failures (quota/private mode) degrade to
 * in-memory only and are reported, never thrown into the app.
 */
export interface LogEntry {
  at: string;
  section: string;
  message: string;
}

export const LOG_STORAGE_KEY = "oop-logs-v1";
export const LOG_MAX_ENTRIES = 1000;
export const LOG_MAX_BYTES = 256 * 1024;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function trimLog(entries: LogEntry[]): LogEntry[] {
  let out = entries.slice(-LOG_MAX_ENTRIES);
  let bytes = 0;
  for (const e of out) bytes += e.at.length + e.section.length + e.message.length + 8;
  while (bytes > LOG_MAX_BYTES && out.length > 1) {
    const dropped = out.shift()!;
    bytes -= dropped.at.length + dropped.section.length + dropped.message.length + 8;
  }
  return out;
}

export function loadPersistedLog(storage: StorageLike | null = defaultStorage()): LogEntry[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(LOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return trimLog(parsed.filter((e): e is LogEntry =>
      !!e && typeof e === "object" &&
      typeof (e as LogEntry).at === "string" &&
      typeof (e as LogEntry).section === "string" &&
      typeof (e as LogEntry).message === "string"));
  } catch {
    return [];
  }
}

/** Returns false when persistence is unavailable (quota/private mode). */
export function persistLog(
  entries: LogEntry[],
  storage: StorageLike | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(LOG_STORAGE_KEY, JSON.stringify(trimLog(entries)));
    return true;
  } catch {
    return false;
  }
}

export function logSessionHeader(info: {
  version: string;
  nativeApp: boolean;
  userAgent?: string;
  deviceMemoryGb?: number;
  hardwareConcurrency?: number;
  crossOriginIsolated?: boolean;
}): string {
  const parts = [
    `session start version=v${info.version}`,
    `runtime=${info.nativeApp ? "apk" : "pwa"}`,
    `cores=${info.hardwareConcurrency ?? "?"}`,
    `deviceMemoryGb=${info.deviceMemoryGb ?? "?"}`,
    `crossOriginIsolated=${info.crossOriginIsolated ?? false}`,
  ];
  if (info.userAgent) parts.push(`ua="${info.userAgent.slice(0, 160)}"`);
  return parts.join(" ");
}
