import { describe, expect, it, vi } from "vitest";
import {
  compareVersions, decideUpdate, fetchLatestRelease, loadDismissedUpdateVersion,
  parseLatestRelease, saveDismissedUpdateVersion,
} from "../src/runtime/selfUpdate";

/** Jon 2026-12-24: "Also offer to self update" (APK, GitHub Releases). */
const releaseJson = {
  tag_name: "v0.7.20",
  html_url: "https://github.com/jon44ai-svg/out-of-pitch/releases/tag/v0.7.20",
  assets: [
    { name: "notes.txt", browser_download_url: "https://example.test/notes.txt" },
    {
      name: "out-of-pitch-v0.7.20.apk",
      browser_download_url:
        "https://github.com/jon44ai-svg/out-of-pitch/releases/download/v0.7.20/out-of-pitch-v0.7.20.apk",
    },
  ],
};

describe("self-update version compare", () => {
  it("numeric per-part compare, v-prefix optional", () => {
    expect(compareVersions("0.7.20", "0.7.19")).toBe(1);
    expect(compareVersions("0.7.9", "0.7.19")).toBe(-1);
    expect(compareVersions("v0.7.19", "0.7.19")).toBe(0);
    expect(compareVersions("1.0.0", "0.9.9")).toBe(1);
    expect(compareVersions("0.8", "0.7.99")).toBe(1);
  });
});

describe("self-update offer decision", () => {
  const release = parseLatestRelease(releaseJson)!;

  it("newer release offers; same/older does not", () => {
    expect(decideUpdate("0.7.19", release, null).offer).toBe(true);
    expect(decideUpdate("0.7.20", release, null).offer).toBe(false);
    expect(decideUpdate("0.7.21", release, null).offer).toBe(false);
    expect(decideUpdate("0.7.19", null, null).offer).toBe(false);
  });

  it("dismissal is per version: same version hidden, next version offers again", () => {
    expect(decideUpdate("0.7.19", release, "0.7.20").offer).toBe(false);
    const next = parseLatestRelease({ ...releaseJson, tag_name: "v0.7.21" })!;
    expect(decideUpdate("0.7.19", next, "0.7.20").offer).toBe(true);
  });

  it("dismissed version round-trips through storage", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    expect(loadDismissedUpdateVersion(storage)).toBeNull();
    saveDismissedUpdateVersion("0.7.20", storage);
    expect(loadDismissedUpdateVersion(storage)).toBe("0.7.20");
  });
});

describe("latest-release parsing / fetching", () => {
  it("selects the versioned APK asset and release page", () => {
    expect(parseLatestRelease(releaseJson)).toEqual({
      version: "0.7.20",
      tag: "v0.7.20",
      apkUrl: "https://github.com/jon44ai-svg/out-of-pitch/releases/download/v0.7.20/out-of-pitch-v0.7.20.apk",
      pageUrl: "https://github.com/jon44ai-svg/out-of-pitch/releases/tag/v0.7.20",
    });
  });

  it("falls back to any .apk asset; no tag -> null", () => {
    const odd = parseLatestRelease({
      tag_name: "v1.0.0",
      assets: [{ name: "app.apk", browser_download_url: "https://example.test/app.apk" }],
    });
    expect(odd?.apkUrl).toBe("https://example.test/app.apk");
    expect(parseLatestRelease({})).toBeNull();
  });

  it("fetch hits the releases API; HTTP failure throws for the caller to handle", async () => {
    const ok = vi.fn(async () => new Response(JSON.stringify(releaseJson)));
    await expect(fetchLatestRelease(ok as typeof fetch))
      .resolves.toEqual(expect.objectContaining({ version: "0.7.20" }));
    expect(ok).toHaveBeenCalledWith(
      "https://api.github.com/repos/jon44ai-svg/out-of-pitch/releases/latest",
      expect.anything());
    const down = vi.fn(async () => new Response("nope", { status: 503 }));
    await expect(fetchLatestRelease(down as typeof fetch)).rejects.toThrow(/503/);
  });
});
