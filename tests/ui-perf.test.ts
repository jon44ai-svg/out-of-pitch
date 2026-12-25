// @vitest-environment jsdom
// v0.7.28 UI resource fixes: no infinite animations, waveform DPR cap +
// pixel-column bars + observer disposal + transform-only playhead,
// search debounce, heartbeat hidden gate, chunked WAV encode,
// AudioBuffer release.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  cappedDpr, createWaveform, disposeWaveform, peaksBarCount,
  updateWaveformPosition, updateWaveformRegion,
} from "../src/ui/waveform";
import { debounce } from "../src/ui/app";
import { encodeWav } from "../src/audio/audio";
import { startProgressHeartbeat } from "../src/ui/separationStatus";
import { PlayerEngine, type AudioContextLike } from "../src/ui/player";

describe("waveform resource caps", () => {
  it("DPR capped at 2 (player) / 1.5 (stem rows)", () => {
    expect(cappedDpr("select", 2.75)).toBe(2);
    expect(cappedDpr("tap", 2.75)).toBe(1.5);
    expect(cappedDpr("select", 1)).toBe(1);
  });
  it("bars never exceed pixel columns (2000 buckets on 380px phone)", () => {
    expect(peaksBarCount(2000, 380)).toBe(380);
    expect(peaksBarCount(200, 380)).toBe(200);
    expect(peaksBarCount(2000, 0)).toBe(0);
  });
  it("playhead/tint are transform-only on cached refs; observer disposed", () => {
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect = disconnect;
    });
    const root = createWaveform({
      peaks: new Float32Array([-0.5, 0.5]), durationSec: 100,
      mode: "tap", label: "x", onSeek: () => {},
    });
    document.body.append(root);
    Object.defineProperty(root, "clientWidth", { value: 400, configurable: true });
    updateWaveformPosition(root, 25, 100);
    const played = root.querySelector<HTMLElement>("[data-waveform-played]")!;
    const head = root.querySelector<HTMLElement>("[data-waveform-playhead]")!;
    expect(played.style.transform).toBe("scaleX(0.25)");
    expect(played.style.width).toBe("");
    expect(head.style.transform).toBe("translateX(100px)");
    updateWaveformRegion(root, { startSec: 10, endSec: 20 }, 100);
    expect(root.querySelector<HTMLElement>("[data-waveform-region]")!.hidden).toBe(false);
    disposeWaveform(root);
    expect(disconnect).toHaveBeenCalledTimes(1);
    // After dispose, updates are no-ops (no leaked refs kept alive).
    updateWaveformPosition(root, 50, 100);
    expect(head.style.transform).toBe("translateX(100px)");
    vi.unstubAllGlobals();
  });
});

describe("styles: no idle animation cost", () => {
  const css = readFileSync("src/styles.css", "utf8");
  it("no infinite animations anywhere", () => {
    expect(css).not.toMatch(/animation:[^;]*infinite/);
    expect(css).not.toMatch(/@keyframes viz-pulse|animation: viz-pulse/);
  });
  it("card entrance only on view change + reduced-motion honored", () => {
    expect(css).toContain(".view-enter .card");
    expect(css).toMatch(/prefers-reduced-motion/);
  });
  it("no content-visibility (scroll-jump root cause v0.7.38)", () => {
    expect(css).not.toContain("content-visibility: auto");
    expect(css).toContain("overflow-anchor: none");
  });
  it("release build ships no sourcemaps by default", () => {
    const vite = readFileSync("vite.config.ts", "utf8");
    expect(vite).toContain('sourcemap: process.env.SOURCEMAP === "1"');
  });
});

describe("debounce (search inputs)", () => {
  it("coalesces a keystroke burst into one trailing call", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const debounced = debounce(fn, 100);
    debounced(); debounced(); debounced();
    vi.advanceTimersByTime(99);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

describe("heartbeat visibility gate", () => {
  it("skips DOM writes while hidden, renders on return", () => {
    vi.useFakeTimers();
    const render = vi.fn();
    const progress = () => ({
      modelName: "m", segmentIndex: 1, segmentCount: 4,
      startedAt: Date.now(), transport: "worker" as const,
    });
    const stop = startProgressHeartbeat(progress as never, render, 1000);
    expect(render).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    vi.advanceTimersByTime(3000);
    expect(render).toHaveBeenCalledTimes(1); // hidden: no writes
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(render).toHaveBeenCalledTimes(2); // fresh on return
    stop();
    vi.useRealTimers();
  });
});

describe("chunked WAV encode", () => {
  it("bytes identical across chunk boundary", async () => {
    const pcm = new Float32Array((1 << 20) + 5);
    pcm.fill(0.5); pcm[0] = -1; pcm[pcm.length - 1] = 1;
    const blob = encodeWav(pcm, 44100);
    expect(blob.size).toBe(44 + pcm.length * 2);
    const view = new DataView(await blob.arrayBuffer());
    expect(view.getInt16(44, true)).toBe(-32767);
    expect(view.getInt16(44 + (1 << 20) * 2, true)).toBe(Math.round(0.5 * 32767));
    expect(view.getInt16(44 + (pcm.length - 1) * 2, true)).toBe(32767);
  });
});

describe("player AudioBuffer release", () => {
  it("load() drops cached buffers (recreated on next play)", async () => {
    let buffers = 0;
    const ctx = {
      currentTime: 0, destination: {},
      resume: async () => {},
      createBuffer: (_ch: number, frames: number) => {
        buffers++;
        return { getChannelData: () => new Float32Array(frames) };
      },
      createBufferSource: () => ({
        buffer: null, onended: null,
        connect: (n: unknown) => n, start: () => {}, stop: () => {},
      }),
      createGain: () => ({ gain: { value: 1 }, connect: (n: unknown) => n }),
    } as unknown as AudioContextLike;
    const pcm = new Float32Array(44100 * 2);
    const player = new PlayerEngine({
      createContext: () => ctx,
      getTracks: () => [{ pcm, sampleRate: 44100, gain: 1 }],
    });
    player.load("song", 1);
    await player.play();
    player.pause();
    await player.play(); // cached buffer reused
    expect(buffers).toBe(1);
    player.load("other", 1); // releases
    await player.play();
    expect(buffers).toBe(2);
    player.stop();
  });
});
