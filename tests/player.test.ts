// Music player engine + Media Session wiring (Jon 2026-12-24):
// seek, pause/resume math, original/stems preview switching keeping
// position, loop/end handling, phone music-player sync. Fake
// AudioContext: currentTime is advanced by hand, sources record starts.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  PlayerEngine, formatTime, wireMediaSession,
  type AudioContextLike, type BufferSourceLike, type MediaSessionLike, type PlayerTrack,
} from "../src/ui/player";

class FakeSource implements BufferSourceLike {
  buffer: unknown = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  starts: { when: number; offset: number; duration?: number }[] = [];
  stopped = false;
  connect(node: unknown): unknown { return node; }
  start(when = 0, offset = 0, duration?: number): void { this.starts.push({ when, offset, duration }); }
  stop(): void { this.stopped = true; this.onended?.(); }
}

class FakeContext implements AudioContextLike {
  currentTime = 100;
  destination = {};
  sources: FakeSource[] = [];
  async resume(): Promise<void> { /* already running */ }
  createBuffer(_ch: number, frames: number) {
    const data = [new Float32Array(frames), new Float32Array(frames)];
    return { getChannelData: (c: number) => data[c] };
  }
  createBufferSource(): FakeSource {
    const source = new FakeSource();
    this.sources.push(source);
    return source;
  }
  createGain() {
    return { gain: { value: 1 }, connect: (node: unknown) => node };
  }
}

const track = (seconds: number, gain = 1): PlayerTrack => ({
  pcm: new Float32Array(seconds * 44100 * 2), sampleRate: 44100, gain,
});

function makePlayer() {
  const ctx = new FakeContext();
  const changes = vi.fn();
  const regionCleared = vi.fn();
  const player = new PlayerEngine({
    createContext: () => ctx,
    getTracks: (mode) => (mode === "original" ? [track(60)] : [track(60, 0.5), track(60, 0.8)]),
    onChange: changes,
    onLoopRegionCleared: regionCleared,
  });
  player.load("Song A", 60);
  return { ctx, player, changes, regionCleared };
}

describe("PlayerEngine", () => {
  it("play/pause/resume keeps position from the explicit clock", async () => {
    const { ctx, player } = makePlayer();
    expect(player.state).toBe("stopped");
    await player.play();
    expect(player.state).toBe("playing");
    expect(ctx.sources[0].starts[0].offset).toBe(0);
    ctx.currentTime += 12.5;
    expect(player.positionSec()).toBeCloseTo(12.5, 1);
    player.pause();
    expect(player.state).toBe("paused");
    expect(ctx.sources[0].stopped).toBe(true);
    const pausedAt = player.positionSec();
    ctx.currentTime += 30; // time passes while paused: position frozen
    expect(player.positionSec()).toBeCloseTo(pausedAt, 5);
    await player.play();
    expect(ctx.sources[1].starts[0].offset).toBeCloseTo(pausedAt, 5);
  });

  it("seek while playing restarts sources at the target; seek while paused just moves", async () => {
    const { ctx, player } = makePlayer();
    await player.play();
    ctx.currentTime += 5;
    await player.seek(40);
    expect(player.state).toBe("playing");
    expect(ctx.sources.at(-1)!.starts[0].offset).toBe(40);
    expect(player.positionSec()).toBeCloseTo(40, 1);
    await player.seekBy(-10);
    expect(player.positionSec()).toBeCloseTo(30, 1);
    await player.seekBy(999); // clamped to duration
    expect(player.positionSec()).toBeLessThanOrEqual(60);
    player.pause();
    const sourceCount = ctx.sources.length;
    await player.seek(7);
    expect(ctx.sources.length).toBe(sourceCount); // no restart while paused
    expect(player.positionSec()).toBe(7);
    await player.play();
    expect(ctx.sources.at(-1)!.starts[0].offset).toBe(7);
  });

  it("stop rewinds; play after end-of-track starts from 0", async () => {
    const { ctx, player } = makePlayer();
    await player.play();
    ctx.currentTime += 20;
    player.stop();
    expect(player.state).toBe("stopped");
    expect(player.positionSec()).toBe(0);
    await player.play();
    expect(ctx.sources.at(-1)!.starts[0].offset).toBe(0);
    // Natural end: longest source onended -> stopped + rewound.
    ctx.sources.at(-1)!.onended?.();
    expect(player.state).toBe("stopped");
    expect(player.positionSec()).toBe(0);
  });

  it("loop restarts at 0 on end instead of stopping", async () => {
    const { ctx, player } = makePlayer();
    player.setLoop(true);
    await player.play();
    const first = ctx.sources.at(-1)!;
    first.onended?.();
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(1));
    expect(player.state).toBe("playing");
    expect(ctx.sources.at(-1)!.starts[0].offset).toBe(0);
    player.stop();
  });

  it("original/stems switch mid-play keeps position and swaps track count", async () => {
    const { ctx, player } = makePlayer();
    await player.play();
    ctx.currentTime += 15;
    const before = player.positionSec();
    await player.setMode("stems");
    expect(player.mode).toBe("stems");
    expect(player.state).toBe("playing");
    expect(player.positionSec()).toBeCloseTo(before, 1);
    // Two stem tracks started at the kept position.
    const stemStarts = ctx.sources.slice(-2).map((s) => s.starts[0].offset);
    expect(stemStarts[0]).toBeCloseTo(before, 1);
    expect(stemStarts[1]).toBeCloseTo(before, 1);
    await player.setMode("original");
    expect(ctx.sources.at(-1)!.starts[0].offset).toBeCloseTo(before, 1);
    player.stop();
  });

  it("stale onended from a seek-stopped source does not end playback", async () => {
    const { ctx, player } = makePlayer();
    await player.play();
    const stale = ctx.sources[0];
    await player.seek(30); // stop() fires stale onended synchronously
    expect(stale.stopped).toBe(true);
    expect(player.state).toBe("playing");
    expect(player.positionSec()).toBeCloseTo(30, 1);
    player.stop();
  });

  it("load() resets to original, stopped, rewound", async () => {
    const { player } = makePlayer();
    await player.play();
    await player.setMode("stems");
    player.load("Song B", 30);
    expect(player.state).toBe("stopped");
    expect(player.mode).toBe("original");
    expect(player.positionSec()).toBe(0);
    expect(player.durationSec).toBe(30);
  });
});

describe("loop region (roadmap #4)", () => {
  it("sources are capped at region end; onended restarts at region start", async () => {
    const { ctx, player } = makePlayer();
    await player.setLoopRegion({ startSec: 10, endSec: 20 });
    expect(player.loopRegionOn).toBe(true);
    await player.play(); // outside region -> starts at 10
    expect(ctx.sources.at(-1)!.starts[0]).toMatchObject({ offset: 10, duration: 10 });
    ctx.sources.at(-1)!.onended?.();
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(1));
    expect(player.state).toBe("playing");
    expect(ctx.sources.at(-1)!.starts[0]).toMatchObject({ offset: 10, duration: 10 });
    player.stop();
  });

  it("region beats whole-song loop; toggle off keeps region, uncaps sources", async () => {
    const { ctx, player } = makePlayer();
    player.setLoop(true);
    await player.setLoopRegion({ startSec: 5, endSec: 15 });
    await player.play();
    ctx.sources.at(-1)!.onended?.();
    await vi.waitFor(() => expect(ctx.sources.at(-1)!.starts[0].offset).toBe(5));
    await player.setLoopRegionOn(false);
    expect(player.loopRegion).toEqual({ startSec: 5, endSec: 15 });
    expect(ctx.sources.at(-1)!.starts[0].duration).toBeUndefined();
    player.stop();
  });

  it("seek inside keeps region, seek outside clears + notifies", async () => {
    const { player, regionCleared } = makePlayer();
    await player.setLoopRegion({ startSec: 10, endSec: 20 });
    await player.play();
    await player.seek(12);
    expect(player.loopRegion).toEqual({ startSec: 10, endSec: 20 });
    expect(regionCleared).not.toHaveBeenCalled();
    await player.seek(30);
    expect(player.loopRegion).toBeNull();
    expect(player.loopRegionOn).toBe(false);
    expect(regionCleared).toHaveBeenCalledTimes(1);
    player.stop();
  });

  it("load() clears region; tiny region rejected", async () => {
    const { player } = makePlayer();
    await player.setLoopRegion({ startSec: 10, endSec: 10.05 });
    expect(player.loopRegion).toBeNull();
    await player.setLoopRegion({ startSec: 10, endSec: 20 });
    player.load("Song B", 30);
    expect(player.loopRegion).toBeNull();
    expect(player.loopRegionOn).toBe(false);
  });
});

describe("Media Session wiring (phone music player)", () => {
  it("syncs metadata/playbackState/position and routes phone controls", async () => {
    const { ctx, player } = makePlayer();
    const handlers = new Map<string, (d: { seekTime?: number; seekOffset?: number }) => void>();
    const session: MediaSessionLike & { positions: unknown[] } = {
      metadata: null,
      playbackState: "none",
      positions: [],
      setActionHandler: (action, handler) => { if (handler) handlers.set(action, handler); },
      setPositionState(state) { this.positions.push(state); },
    };
    const sync = wireMediaSession(player, session, "icon-512.png");
    expect([...handlers.keys()].sort()).toEqual(
      ["pause", "play", "seekbackward", "seekforward", "seekto", "stop"]);

    await player.play();
    sync();
    expect(session.playbackState).toBe("playing");
    expect(session.metadata).toMatchObject({ title: "Song A", album: "out-of-pitch" });
    expect(session.positions.at(-1)).toMatchObject({ duration: 60, playbackRate: 1 });

    ctx.currentTime += 10;
    handlers.get("pause")!({});
    expect(player.state).toBe("paused");
    sync();
    expect(session.playbackState).toBe("paused");
    expect((session.positions.at(-1) as { position: number }).position).toBeCloseTo(10, 0);

    handlers.get("seekto")!({ seekTime: 45 });
    expect(player.positionSec()).toBe(45);
    handlers.get("play")!({});
    await vi.waitFor(() => expect(player.state).toBe("playing"));
    handlers.get("seekbackward")!({ seekOffset: 10 });
    await vi.waitFor(() => expect(player.positionSec()).toBeCloseTo(35, 0));
    handlers.get("seekforward")!({});
    await vi.waitFor(() => expect(player.positionSec()).toBeCloseTo(45, 0));
    handlers.get("stop")!({});
    expect(player.state).toBe("stopped");
    sync();
    expect(session.playbackState).toBe("none");
  });

  it("no Media Session -> no-op sync, player still works", async () => {
    const { player } = makePlayer();
    const sync = wireMediaSession(player, null);
    expect(() => sync()).not.toThrow();
    await player.play();
    expect(player.state).toBe("playing");
    player.stop();
  });
});

describe("player UI regression", () => {
  it("custom player bar, no native <audio> element, Songs preview button", () => {
    const app = readFileSync("src/ui/app.ts", "utf8");
    expect(app).not.toMatch(/el\("audio"/);
    expect(app).toContain("player-bar");
    expect(app).toContain('"Preview"');
    expect(app).toContain("wireMediaSession");
    expect(formatTime(0)).toBe("0:00");
    expect(formatTime(65.9)).toBe("1:05");
    expect(formatTime(600)).toBe("10:00");
  });
});

describe("PlayerEngine tempo (roadmap #7)", () => {
  it("position advances at rate; varispeed track gets playbackRate=rate", async () => {
    const { ctx, player } = makePlayer();
    await player.setRate(1.25);
    await player.play();
    expect(ctx.sources[0].playbackRate.value).toBeCloseTo(1.25);
    ctx.currentTime += 8;
    expect(player.positionSec()).toBeCloseTo(9.94, 1); // 50 ms start gap x rate
  });

  it("pre-stretched track plays at rate 1 with scaled offset/region", async () => {
    const ctx = new FakeContext();
    const player = new PlayerEngine({
      createContext: () => ctx,
      getTracks: () => [{ pcm: new Float32Array(48 * 44100 * 2), sampleRate: 44100, gain: 1, bufferScale: 1 / 1.25 }],
    });
    player.load("Song", 60);
    await player.setRate(1.25);
    await player.setLoopRegion({ startSec: 10, endSec: 20 });
    await player.play();
    const start = ctx.sources[ctx.sources.length - 1].starts[0];
    expect(ctx.sources[ctx.sources.length - 1].playbackRate.value).toBeCloseTo(1);
    expect(start.offset).toBeCloseTo(8); // 10 song-sec / 1.25
    expect(start.duration).toBeCloseTo(8); // 10 song-sec region / 1.25 buffer-sec
    ctx.currentTime += 4;
    expect(player.positionSec()).toBeCloseTo(14.94, 1);
  });

  it("setRate clamps 0.5-1.5 and keeps position mid-play", async () => {
    const { ctx, player } = makePlayer();
    await player.play();
    ctx.currentTime += 10;
    await player.setRate(9);
    expect(player.rate).toBe(1.5);
    expect(player.positionSec()).toBeCloseTo(9.94, 1); // 50 ms start gap x rate
    await player.setRate(0.1);
    expect(player.rate).toBe(0.5);
  });
});
