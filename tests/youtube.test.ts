import { describe, expect, it, vi } from "vitest";
import {
  formatDuration, formatViews, rankFormats, searchYoutube,
} from "../src/youtube/companion";
// @ts-expect-error companion is plain .mjs, no types
import { normalizeSearchEntries } from "../companion/server.mjs";

describe("YouTube search client (bug #4)", () => {
  it("queries the companion search endpoint and returns results", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe("http://localhost:8787/youtube/search?q=daft%20punk%20get%20lucky&limit=12");
      return new Response(JSON.stringify({
        query: "daft punk get lucky",
        results: [{
          id: "5NV6Rdv1a3I", title: "Get Lucky", url: "https://www.youtube.com/watch?v=5NV6Rdv1a3I",
          durationSec: 248, channel: "Daft Punk", viewCount: 1_200_000,
        }],
      }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const results = await searchYoutube("http://localhost:8787/", "  daft punk get lucky ");
    expect(results).toHaveLength(1);
    expect(results[0].title).toBe("Get Lucky");
    vi.unstubAllGlobals();
  });

  it("rejects an empty query without hitting the companion", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(searchYoutube("http://localhost:8787", "   ")).rejects.toThrow(/Type something/);
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("tells the user to update an old companion on 404", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"Not found"}', { status: 404 })));
    await expect(searchYoutube("http://localhost:8787", "x")).rejects.toThrow(/UPDATE=1/);
    vi.unstubAllGlobals();
  });

  it("explains an unreachable companion", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    await expect(searchYoutube("http://localhost:8787", "x")).rejects.toThrow(/not reachable/);
    vi.unstubAllGlobals();
  });
});

describe("companion search normalization", () => {
  it("maps flat-playlist entries, drops id/title-less ones, picks a mid thumb", () => {
    const results = normalizeSearchEntries([
      {
        id: "abc", title: "Song", duration: 61, channel: "Chan", view_count: 42,
        thumbnails: [
          { url: "https://i.ytimg.com/small.jpg", width: 120 },
          { url: "https://i.ytimg.com/mid.jpg", width: 320 },
          { url: "https://i.ytimg.com/big.jpg", width: 1280 },
        ],
      },
      { id: "no-title" },
      { title: "no id" },
      null,
    ]);
    expect(results).toEqual([{
      id: "abc", title: "Song", url: "https://www.youtube.com/watch?v=abc",
      durationSec: 61, channel: "Chan", viewCount: 42,
      thumbnailUrl: "https://i.ytimg.com/mid.jpg",
    }]);
  });

  it("handles missing entries", () => {
    expect(normalizeSearchEntries(undefined)).toEqual([]);
  });
});

describe("search result formatting", () => {
  it("formats durations and views", () => {
    expect(formatDuration(248)).toBe("4:08");
    expect(formatDuration(3725)).toBe("1:02:05");
    expect(formatDuration(0)).toBe("");
    expect(formatViews(1_234_567)).toBe("1.2M views");
    expect(formatViews(12_345)).toBe("12.3K views");
    expect(formatViews(undefined)).toBe("");
  });

  it("still ranks original-language formats first", () => {
    const ranked = rankFormats([
      { id: "1", container: "webm", codec: "opus", bitrateKbps: 160, sampleRateHz: 48000, sizeBytes: 0, url: "u1" },
      { id: "2", container: "m4a", codec: "aac", bitrateKbps: 128, sampleRateHz: 44100, sizeBytes: 0, url: "u2", original: true },
    ]);
    expect(ranked[0].id).toBe("2");
  });
});
