import { describe, expect, it, vi } from "vitest";
import {
  currentLineIndex, fetchLyrics, guessArtistTitle, mapLrclibRecord,
  parseLrc, pickBestRecord,
} from "../src/audio/lyrics";
import {
  isEditableTarget, midiAvailable, resolveShortcut,
} from "../src/ui/shortcuts";

describe("LRC parse (roadmap #15)", () => {
  it("parses timestamps, metadata, offset, repeats and gaps", () => {
    const lines = parseLrc([
      "[ti:Song]", "[ar:Artist]", "[offset:+500]",
      "[00:01.00]first line",
      "[00:05.50][00:20.00]chorus repeats",
      "[01:02.345]later",
      "[01:10.00]",
      "not a lyric line",
    ].join("\n"));
    expect(lines).toEqual([
      { timeSec: 0.5, text: "first line" },
      { timeSec: 5, text: "chorus repeats" },
      { timeSec: 19.5, text: "chorus repeats" },
      { timeSec: 61.845, text: "later" },
      { timeSec: 69.5, text: "" },
    ]);
  });

  it("selects the current line by position + sync offset", () => {
    const lines = parseLrc("[00:10.00]a\n[00:20.00]b\n[00:30.00]c");
    expect(currentLineIndex(lines, 0)).toBe(-1);
    expect(currentLineIndex(lines, 10)).toBe(0);
    expect(currentLineIndex(lines, 19.9)).toBe(0);
    expect(currentLineIndex(lines, 20)).toBe(1);
    expect(currentLineIndex(lines, 999)).toBe(2);
    expect(currentLineIndex(lines, 19.6, 0.5)).toBe(1);
    expect(currentLineIndex([], 10)).toBe(-1);
  });

  it("guesses artist/title from YouTube-style titles", () => {
    expect(guessArtistTitle("James Blunt - 1973 (Official Music Video)"))
      .toEqual({ artist: "James Blunt", title: "1973" });
    expect(guessArtistTitle("my song.mp3"))
      .toEqual({ artist: "", title: "my song" });
  });
});

describe("LRCLIB mapping (roadmap #15)", () => {
  const synced = {
    trackName: "1973", artistName: "James Blunt", albumName: "All the Lost Souls",
    duration: 233, instrumental: false,
    plainLyrics: "plain text", syncedLyrics: "[00:17.12]line one\n[00:21.00]line two",
  };

  it("maps a record, synced preferred, plain kept", () => {
    const mapped = mapLrclibRecord(synced)!;
    expect(mapped.lines).toHaveLength(2);
    expect(mapped.plain).toBe("plain text");
    expect(mapLrclibRecord({ plainLyrics: null, syncedLyrics: null })).toBeNull();
    expect(mapLrclibRecord({ instrumental: true })!.instrumental).toBe(true);
  });

  it("picks synced + closest duration, rejects other recordings", () => {
    const plainOnly = { ...synced, syncedLyrics: null, duration: 233 };
    const wrongRecording = { ...synced, duration: 300 };
    const close = { ...synced, duration: 235 };
    expect(pickBestRecord([plainOnly, close], 233)!.lines).toHaveLength(2);
    expect(pickBestRecord([wrongRecording], 233)).toBeNull();
    expect(pickBestRecord([], 233)).toBeNull();
  });

  it("fetchLyrics: search fallback, not-found, rate limit", async () => {
    const ok = vi.fn(async (_url: string) => new Response(JSON.stringify([synced]), { status: 200 }));
    const found = await fetchLyrics(
      { title: "1973", artist: "James Blunt", durationSec: 233 },
      ok as unknown as typeof fetch);
    expect(found.kind).toBe("found");
    expect(String(ok.mock.calls[0][0])).toContain("lrclib.net/api/search");

    const empty = vi.fn(async () => new Response("[]", { status: 200 }));
    expect((await fetchLyrics(
      { title: "x", artist: "y", durationSec: 100 },
      empty as unknown as typeof fetch)).kind).toBe("not-found");

    const limited = vi.fn(async () => new Response("{}", { status: 429 }));
    const result = await fetchLyrics(
      { title: "x", artist: "y", durationSec: 100 },
      limited as unknown as typeof fetch);
    expect(result.kind).toBe("error");
  });
});

describe("keyboard shortcuts (roadmap #20)", () => {
  it("dispatches the documented keys", () => {
    expect(resolveShortcut({ key: " " })).toEqual({ kind: "toggle-play" });
    expect(resolveShortcut({ key: "ArrowLeft" })).toEqual({ kind: "seek", deltaSec: -5 });
    expect(resolveShortcut({ key: "ArrowRight", shiftKey: true }))
      .toEqual({ kind: "seek", deltaSec: 15 });
    expect(resolveShortcut({ key: "[" })).toEqual({ kind: "loop-a" });
    expect(resolveShortcut({ key: "]" })).toEqual({ kind: "loop-b" });
    expect(resolveShortcut({ key: "m" })).toEqual({ kind: "mute-selected" });
    expect(resolveShortcut({ key: "3" })).toEqual({ kind: "solo-stem", index: 2 });
    expect(resolveShortcut({ key: "+" })).toEqual({ kind: "pitch-selected", delta: 1 });
    expect(resolveShortcut({ key: "-" })).toEqual({ kind: "pitch-selected", delta: -1 });
    expect(resolveShortcut({ key: "?" })).toEqual({ kind: "help" });
    expect(resolveShortcut({ key: "Escape" })).toEqual({ kind: "close-help" });
    expect(resolveShortcut({ key: "q" })).toBeNull();
  });

  it("ignores typing targets, modifiers, and Space on buttons", () => {
    expect(isEditableTarget({ tagName: "INPUT" })).toBe(true);
    expect(isEditableTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isEditableTarget({ isContentEditable: true })).toBe(true);
    expect(resolveShortcut({ key: " ", target: { tagName: "INPUT" } })).toBeNull();
    expect(resolveShortcut({ key: "m", target: { tagName: "TEXTAREA" } })).toBeNull();
    expect(resolveShortcut({ key: " ", target: { tagName: "BUTTON" } })).toBeNull();
    expect(resolveShortcut({ key: "m", ctrlKey: true })).toBeNull();
    expect(resolveShortcut({ key: "1", metaKey: true })).toBeNull();
  });

  it("MIDI is feature-detected only", () => {
    expect(midiAvailable(undefined)).toBe(false);
    expect(midiAvailable({})).toBe(false);
    expect(midiAvailable({ requestMIDIAccess: () => undefined })).toBe(true);
  });
});
