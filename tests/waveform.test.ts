// @vitest-environment jsdom
// Roadmap #4 waveform peaks/geometry + native-app wording (Jon: UI
// must realize it is a mobile app in the APK, browser wording in PWA).
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { computePeaks, loadCachedPeaks } from "../src/audio/peaks";
import { fractionToSec, regionFromDrag } from "../src/ui/waveform";
import { isNativeApp, platformWords } from "../src/ui/platform";
import { App } from "../src/ui/app";

describe("computePeaks", () => {
  it("min/max per bucket over mono mixdown", async () => {
    // 4 frames stereo -> mono [0.5, -0.5, 1, 0]; 2 buckets.
    const pcm = new Float32Array([1, 0, -1, 0, 1, 1, 0, 0]);
    const peaks = await computePeaks(pcm, 2, 0);
    expect([...peaks]).toEqual([-0.5, 0.5, 0, 1]);
  });

  it("empty input and default bucket count", async () => {
    expect([...await computePeaks(new Float32Array(0), 4, 0)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    const peaks = await computePeaks(new Float32Array(44100 * 2).fill(0.25));
    expect(peaks.length).toBe(4000);
    expect(peaks[1]).toBeCloseTo(0.25);
  });

  it("OPFS cache miss is null without OPFS (jsdom)", async () => {
    expect(await loadCachedPeaks("song-x")).toBeNull();
  });
});

describe("waveform geometry", () => {
  it("fractionToSec clamps", () => {
    expect(fractionToSec(0.5, 60)).toBe(30);
    expect(fractionToSec(-1, 60)).toBe(0);
    expect(fractionToSec(2, 60)).toBe(60);
  });

  it("regionFromDrag orders, clamps, rejects tiny", () => {
    expect(regionFromDrag(50, 10, 60)).toEqual({ startSec: 10, endSec: 50 });
    expect(regionFromDrag(-5, 99, 60)).toEqual({ startSec: 0, endSec: 60 });
    expect(regionFromDrag(10, 10.1, 60)).toBeNull();
  });
});

describe("platform wording", () => {
  it("detects Capacitor native shell, defaults to web", () => {
    expect(isNativeApp({})).toBe(false);
    expect(isNativeApp({ Capacitor: { isNativePlatform: () => true } })).toBe(true);
    expect(isNativeApp({ Capacitor: { isNativePlatform: () => false } })).toBe(false);
    expect(isNativeApp({ Capacitor: { isNativePlatform: () => { throw new Error("x"); } } })).toBe(false);
  });

  it("native words say app, web words say browser", () => {
    const native = platformWords(true);
    expect(native.tagline).toContain("local in the app");
    expect(native.deviceLabel).toBe("This device (app)");
    expect(native.worksGroup).toBe("Works in this app");
    expect(native.youtubeIntro).toContain("Termux");
    expect(JSON.stringify(native)).not.toMatch(/browser|PWA|OPFS/);
    const web = platformWords(false);
    expect(web.tagline).toContain("local in your browser");
    expect(web.deviceLabel).toBe("This device (browser)");
    expect(web.worksGroup).toBe("Works in this browser");
  });

  it("APK shell renders app wording end-to-end", async () => {
    const catalogCsv = readFileSync("public/models.csv", "utf8");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(catalogCsv)));
    vi.stubGlobal("Capacitor", { isNativePlatform: () => true });
    const root = document.createElement("div");
    document.body.append(root);
    await new App(root).init();
    expect(root.querySelector(".tagline")?.textContent).toContain("local in the app");
    expect(root.textContent).not.toContain("local in your browser");
    const modelButton = root.querySelector('button[aria-label="Separation model"]') as HTMLButtonElement;
    modelButton.click();
    expect(root.textContent).toContain("Works in this app");
    const settingsTab = [...root.querySelectorAll(".tab")]
      .find((t) => t.textContent === "Settings") as HTMLButtonElement;
    settingsTab.click();
    expect(root.textContent).toContain("This device (app)");
    expect(root.textContent).toContain("app proxies");
    vi.unstubAllGlobals();
  });
});
