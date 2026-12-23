import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSongIndex, removeSong, upsertSong, type SavedSong } from "../src/storage/audioLibrary";
import { parseModelCsv } from "../src/catalog/csv";
import { modelSizeLabel } from "../src/types";

const song = (id: string, title = id, sizeBytes = 100): SavedSong => ({
  id, title, origin: "upload", sizeBytes, durationSec: 10, mimeType: "audio/mpeg", addedAt: 1,
});

describe("saved-songs index (bug #1: uploaded song must stay selectable)", () => {
  it("upserts newest-first and dedupes re-uploads of the same file", () => {
    let songs = upsertSong([], song("a", "track.mp3", 100));
    songs = upsertSong(songs, song("b", "other.mp3", 200));
    expect(songs.map((s) => s.id)).toEqual(["b", "a"]);
    // Same title+size re-uploaded replaces the old entry, no duplicates.
    songs = upsertSong(songs, song("c", "track.mp3", 100));
    expect(songs.map((s) => s.id)).toEqual(["c", "b"]);
  });

  it("dedupes re-downloads of the same source even when size differs (bug #5)", () => {
    const yt = { ...song("a", "Sia - Snowman", 2_900_000), sourceKey: "youtube:https://youtu.be/x:251" };
    let songs = upsertSong([], yt);
    songs = upsertSong(songs, song("b", "other.mp3", 200));
    // Same video+format fetched again, slightly different byte count:
    // replaces the old entry instead of a near-duplicate in Saved songs.
    songs = upsertSong(songs, { ...yt, id: "c", sizeBytes: 2_910_000 });
    expect(songs.map((x) => x.id)).toEqual(["c", "b"]);
    // A different format of the same video is a different entry.
    songs = upsertSong(songs, { ...yt, id: "d", sourceKey: "youtube:https://youtu.be/x:140" });
    expect(songs.map((x) => x.id)).toEqual(["d", "c", "b"]);
  });

  it("removes by id and tolerates a corrupt index", () => {
    expect(removeSong([song("a"), song("b")], "a").map((s) => s.id)).toEqual(["b"]);
    expect(parseSongIndex(null)).toEqual([]);
    expect(parseSongIndex("not json")).toEqual([]);
    expect(parseSongIndex('[{"id":"x","title":"t"},42]')).toHaveLength(1);
  });
});

describe("model size labels (bug #1: UI didn't know model sizes)", () => {
  const bundled = readFileSync(new URL("../public/models.csv", import.meta.url), "utf8");
  const { models, errors } = parseModelCsv(bundled);

  it("every bundled model shows a clean size (no provenance text)", () => {
    expect(errors).toEqual([]);
    for (const model of models) {
      // bs-roformer-anvuew has no verified size anywhere in the catalog;
      // honest "size unknown" beats showing its provenance note.
      if (model.id === "bs-roformer-anvuew") continue;
      expect(modelSizeLabel(model), model.id).not.toBe("size unknown");
      expect(modelSizeLabel(model), model.id)
        .not.toMatch(/unverified|HF listing|exact bytes|docs\/research/i);
    }
  });

  it("HTDemucs entries carry their researched sizes", () => {
    const ft = models.find((m) => m.id === "htdemucs-ft")!;
    expect(ft.sizeBytes).toBe(320800000);
    expect(ft.notes).toContain("browser only if WebGPU memory allows");
    // #3a: size is now the ~80.2 MB companion checkpoint, not the browser ONNX.
    expect(modelSizeLabel(models.find((m) => m.id === "htdemucs-4s")!)).toBe("~76.5 MiB");
    expect(modelSizeLabel(models.find((m) => m.id === "htdemucs-6s")!)).toBe("~108.9 MiB");
  });

  it("exact downloadable sizes stay exact (no ~ prefix)", () => {
    expect(modelSizeLabel(models.find((m) => m.id === "spleeter-2stems-fp16")!)).toBe("37.5 MiB");
    expect(modelSizeLabel(models.find((m) => m.id === "uvr-mdx-net-voc-ft")!)).toBe("63.7 MiB");
  });
});
