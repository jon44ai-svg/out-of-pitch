import { describe, expect, it } from "vitest";
import {
  loadPersistedLog, logSessionHeader, persistLog, trimLog,
  LOG_MAX_ENTRIES, type LogEntry,
} from "../src/runtime/logStore";
import { downloadLogs, shareLogs, type NativeLogPlugin } from "../src/ui/logExport";

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
  };
}

const entry = (i: number): LogEntry => ({
  at: `2026-12-26T10:00:${String(i % 60).padStart(2, "0")}Z`,
  section: "app", message: `entry ${i}`,
});

describe("persistent logs (v0.7.39)", () => {
  it("survives restart via storage round-trip", () => {
    const storage = fakeStorage();
    expect(persistLog([entry(1), entry(2)], storage)).toBe(true);
    expect(loadPersistedLog(storage).map((e) => e.message))
      .toEqual(["entry 1", "entry 2"]);
  });

  it("caps entries and tolerates corrupt storage", () => {
    const many = Array.from({ length: LOG_MAX_ENTRIES + 50 }, (_, i) => entry(i));
    expect(trimLog(many)).toHaveLength(LOG_MAX_ENTRIES);
    const storage = fakeStorage();
    storage.setItem("oop-logs-v1", "{corrupt");
    expect(loadPersistedLog(storage)).toEqual([]);
    expect(persistLog([entry(1)], null)).toBe(false);
  });

  it("session header carries version/runtime/memory", () => {
    const header = logSessionHeader({
      version: "0.7.39", nativeApp: true, hardwareConcurrency: 8,
      deviceMemoryGb: 12, crossOriginIsolated: false, userAgent: "Android",
    });
    expect(header).toContain("version=v0.7.39");
    expect(header).toContain("runtime=apk");
    expect(header).toContain("deviceMemoryGb=12");
  });

  it("native share/save used in APK, failures reported honestly", async () => {
    const calls: string[] = [];
    const native: NativeLogPlugin = {
      shareLogs: async () => { calls.push("share"); },
      saveLogs: async () => { calls.push("save"); return { path: "Downloads/out-of-pitch-logs.txt" }; },
    };
    expect(await shareLogs("logs", {}, native)).toContain("share sheet opened");
    expect(await downloadLogs("logs", native)).toContain("Downloads/out-of-pitch-logs.txt");
    expect(calls).toEqual(["share", "save"]);
    const broken: NativeLogPlugin = {
      shareLogs: async () => { throw new Error("no activity"); },
      saveLogs: async () => { throw new Error("disk full"); },
    };
    expect(await shareLogs("logs", {}, broken)).toContain("Share failed (no activity)");
    expect(await downloadLogs("logs", broken)).toContain("Export failed (disk full)");
  });
});
