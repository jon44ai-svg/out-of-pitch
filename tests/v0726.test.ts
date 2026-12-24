import { describe, expect, it, vi } from "vitest";
import {
  batchSummary, cancelAllBatch, cancelBatchItem, clearFinishedBatch, enqueueBatch,
  loadBatchQueue, markBatchDone, markBatchFailed, markBatchProgress, markBatchRunning,
  newBatchItem, nextQueuedBatch, parseBatchQueue, saveBatchQueue, serializeBatchQueue,
  type BatchItem,
} from "../src/storage/batchQueue";
import { crc32, createZipBlob, createZipBytes, parseZip, safeFileName } from "../src/audio/zip";
import { decideShare, shareOrDownload } from "../src/ui/shareExport";

function item(songId: string, extra: Partial<BatchItem> = {}): BatchItem {
  return {
    ...newBatchItem({
      songId, songTitle: `Song ${songId}`, modelId: "spleeter-4",
      modelName: "Spleeter 4-stem", route: "auto", now: 1000, id: `id-${songId}`,
    }),
    ...extra,
  };
}

describe("batch queue state machine (#11)", () => {
  it("enqueues in order and skips identical pending duplicates", () => {
    let items = enqueueBatch([], item("a"));
    items = enqueueBatch(items, item("b"));
    items = enqueueBatch(items, item("a")); // duplicate pending
    expect(items.map((x) => x.songId)).toEqual(["a", "b"]);
    // Same song with a different route is a different job.
    items = enqueueBatch(items, item("a", { id: "id-a2", route: "companion" }));
    expect(items).toHaveLength(3);
    // A done item does not block re-queueing.
    items = markBatchDone(items, "id-a", "project-1", 2000);
    items = enqueueBatch(items, item("a", { id: "id-a3" }));
    expect(items).toHaveLength(4);
  });

  it("runs sequentially: next queued, progress clamps, done/failed recorded", () => {
    let items = [item("a"), item("b"), item("c")];
    expect(nextQueuedBatch(items)?.songId).toBe("a");
    items = markBatchRunning(items, "id-a");
    items = markBatchProgress(items, "id-a", 1.7);
    expect(items[0].fraction).toBe(1);
    items = markBatchProgress(items, "id-b", 0.5); // not running: ignored
    expect(items[1].fraction).toBeNull();
    items = markBatchDone(items, "id-a", "project-9", 3000);
    expect(items[0]).toMatchObject({ status: "done", projectId: "project-9", finishedAt: 3000 });
    items = markBatchFailed(items, "id-b", "companion unreachable", 4000);
    expect(items[1]).toMatchObject({ status: "failed", note: "companion unreachable" });
    expect(nextQueuedBatch(items)?.songId).toBe("c");
    expect(batchSummary(items)).toEqual(
      { queued: 1, running: 0, done: 1, failed: 1, cancelled: 0 });
  });

  it("done without a project says so instead of pretending", () => {
    const items = markBatchDone([item("a")], "id-a", null);
    expect(items[0].note).toContain("could not be auto-saved");
  });

  it("cancel item/all only touches pending work; clear keeps pending", () => {
    let items = [item("a"), item("b"), item("c", { status: "done" })];
    items = cancelBatchItem(items, "id-a", 5000);
    expect(items[0].status).toBe("cancelled");
    items = cancelAllBatch(items, 6000);
    expect(items.map((x) => x.status)).toEqual(["cancelled", "cancelled", "done"]);
    expect(clearFinishedBatch(items)).toEqual([]);
    const pending = [item("x"), item("y", { status: "failed" })];
    expect(clearFinishedBatch(pending).map((x) => x.songId)).toEqual(["x"]);
  });

  it("persists and restores; a running item restarts honestly as queued", () => {
    const items = [
      item("a", { status: "running", fraction: 0.4 }),
      item("b", { status: "done", projectId: "p1" }),
      item("c"),
    ];
    const restored = parseBatchQueue(serializeBatchQueue(items));
    expect(restored[0].status).toBe("queued");
    expect(restored[0].fraction).toBeNull();
    expect(restored[0].note).toContain("restarted after reload");
    expect(restored[1]).toMatchObject({ status: "done", projectId: "p1" });
    expect(restored[2].status).toBe("queued");
    expect(parseBatchQueue("not json")).toEqual([]);
    expect(parseBatchQueue(null)).toEqual([]);
    expect(parseBatchQueue('{"items":[{"bogus":1}]}')).toEqual([]);
  });

  it("load/save round-trip through injected storage", () => {
    let raw: string | null = null;
    const storage = { get: () => raw, set: (v: string) => { raw = v; } };
    saveBatchQueue([item("a")], storage);
    expect(loadBatchQueue(storage).map((x) => x.songId)).toEqual(["a"]);
  });
});

describe("ZIP writer (#14)", () => {
  it("crc32 matches the standard check value", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("round-trips entries with verified CRCs, incl. UTF-8 names and empty files", () => {
    const entries = [
      { name: "mix.wav", data: new Uint8Array([1, 2, 3, 4, 5]) },
      { name: "stems/ווקאל.wav", data: new Uint8Array(1000).map((_, i) => i % 251) },
      { name: "project.json", data: new TextEncoder().encode('{"app":"out-of-pitch"}') },
      { name: "empty.txt", data: new Uint8Array() },
    ];
    const parsed = parseZip(createZipBytes(entries, new Date(2026, 11, 24, 3, 10, 0)));
    expect(parsed.map((x) => x.name)).toEqual(entries.map((x) => x.name));
    for (let i = 0; i < entries.length; i++) {
      expect(parsed[i].data).toEqual(entries[i].data);
      expect(parsed[i].crcOk).toBe(true);
      expect(parsed[i].crc).toBe(crc32(entries[i].data));
    }
  });

  it("deduplicates names and rejects non-ZIP bytes", () => {
    const parsed = parseZip(createZipBytes([
      { name: "a.wav", data: new Uint8Array([1]) },
      { name: "a.wav", data: new Uint8Array([2]) },
    ]));
    expect(parsed.map((x) => x.name)).toEqual(["a.wav", "a (2).wav"]);
    expect(() => parseZip(new Uint8Array([1, 2, 3]))).toThrow(/not a ZIP/);
  });

  it("createZipBlob accepts Blobs and yields application/zip", async () => {
    const blob = await createZipBlob([
      { name: "mix.wav", data: new Blob([new Uint8Array([9, 9])]) },
    ]);
    expect(blob.type).toBe("application/zip");
    const parsed = parseZip(new Uint8Array(await blob.arrayBuffer()));
    expect(parsed[0].data).toEqual(new Uint8Array([9, 9]));
  });

  it("safeFileName strips separators and never returns empty", () => {
    expect(safeFileName('AC/DC: "Live" <1973>')).toBe("AC DC Live 1973");
    expect(safeFileName("///")).toBe("out-of-pitch");
    expect(safeFileName("  James Blunt - 1973  ")).toBe("James Blunt - 1973");
  });
});

describe("share-or-download (#14)", () => {
  const blob = new Blob(["x"], { type: "application/zip" });
  const file = new File([blob], "a.zip", { type: "application/zip" });

  it("decides share only when share+canShare accept the file", () => {
    expect(decideShare(null, file)).toBe("download");
    expect(decideShare({}, file)).toBe("download");
    expect(decideShare({ share: async () => undefined }, file)).toBe("download");
    expect(decideShare(
      { share: async () => undefined, canShare: () => false }, file)).toBe("download");
    expect(decideShare(
      { share: async () => undefined, canShare: () => true }, file)).toBe("share");
    expect(decideShare(
      { share: async () => undefined, canShare: () => { throw new Error("no"); } },
      file)).toBe("download");
  });

  it("shares when possible, downloads otherwise, reports honestly", async () => {
    const download = vi.fn();
    const shared = await shareOrDownload(blob, "a.zip", {
      nav: { share: async () => undefined, canShare: () => true }, download,
    });
    expect(shared.via).toBe("share");
    expect(download).not.toHaveBeenCalled();

    const downloaded = await shareOrDownload(blob, "a.zip", { nav: {}, download });
    expect(downloaded.via).toBe("download");
    expect(download).toHaveBeenCalledWith(blob, "a.zip");
  });

  it("user-cancelled share does not fall back to download; failure does", async () => {
    const download = vi.fn();
    const abort = new Error("cancelled");
    abort.name = "AbortError";
    const cancelled = await shareOrDownload(blob, "a.zip", {
      nav: { share: async () => { throw abort; }, canShare: () => true }, download,
    });
    expect(cancelled.via).toBe("cancelled");
    expect(download).not.toHaveBeenCalled();

    const failed = await shareOrDownload(blob, "a.zip", {
      nav: { share: async () => { throw new Error("no target"); }, canShare: () => true },
      download,
    });
    expect(failed.via).toBe("download");
    expect(failed.status).toContain("no target");
    expect(download).toHaveBeenCalledTimes(1);
  });
});
