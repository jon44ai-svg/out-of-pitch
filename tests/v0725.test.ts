import { floatToPcm16 } from "../src/audio/pcm16";
// v0.7.25 roadmap #9 real-time pitch preview + #12 solo/pan/EQ.
import { describe, expect, it, vi } from "vitest";
import {
  applyMixOffline, clampMix, defaultMix, isAudible, mixDown, panGains,
} from "../src/audio/mixer";
import {
  PreviewCache, olaPitchShiftStereo, planPreviewWindow, renderPreviewWindow,
} from "../src/audio/preview";
import { PitchRenderClient, type PitchWorkerLike } from "../src/audio/pitchRenderClient";
import {
  PlayerEngine, type AudioContextLike, type PlayerTrack,
} from "../src/ui/player";
import {
  MemoryProjectBackend, ProjectStore, restoreStemStates, type ProjectMeta,
} from "../src/storage/projects";

const SR = 44100;
function sine(freq: number, seconds: number, amp = 0.5): Float32Array {
  const pcm = new Float32Array(seconds * SR * 2);
  for (let i = 0; i < seconds * SR; i++) {
    const v = Math.sin((2 * Math.PI * freq * i) / SR) * amp;
    pcm[i * 2] = v; pcm[i * 2 + 1] = v;
  }
  return pcm;
}
function rms(pcm: Float32Array, ch: number, fromSec = 0.2, toSec = 0.9): number {
  let sum = 0, n = 0;
  for (let i = Math.floor(fromSec * SR); i < toSec * SR; i++) { sum += pcm[i * 2 + ch] ** 2; n++; }
  return Math.sqrt(sum / n);
}
function dominantFreq(pcm: Float32Array): number {
  let crossings = 0;
  for (let i = SR; i < 2 * SR; i++) if (pcm[i * 2] >= 0 && pcm[(i + 1) * 2] < 0) crossings++;
  return crossings;
}

describe("mixer math (#12)", () => {
  it("pan law: center equal, hard left/right silent opposite", () => {
    const c = panGains(0);
    expect(c.left).toBeCloseTo(c.right, 6);
    expect(panGains(-1).right).toBeCloseTo(0, 6);
    expect(panGains(1).left).toBeCloseTo(0, 6);
    expect(panGains(-1).left).toBeCloseTo(1, 6);
  });

  it("clampMix bounds untrusted values", () => {
    const m = clampMix({ pan: 5, eq: { low: 99, mid: -99, high: Number.NaN }, solo: true });
    expect(m.pan).toBe(1);
    expect(m.eq.low).toBe(12);
    expect(m.eq.mid).toBe(-12);
    expect(m.eq.high).toBe(0);
    expect(m.solo).toBe(true);
    expect(clampMix(undefined)).toEqual(defaultMix());
  });

  it("solo audibility: solo wins, mute/detach always out", () => {
    const base = { muted: false, detached: false, solo: false };
    expect(isAudible(base, false)).toBe(true);
    expect(isAudible(base, true)).toBe(false);
    expect(isAudible({ ...base, solo: true }, true)).toBe(true);
    expect(isAudible({ ...base, solo: true, muted: true }, true)).toBe(false);
    expect(isAudible({ ...base, detached: true }, false)).toBe(false);
  });

  it("offline pan hard-left silences right, center keeps level", () => {
    const pcm = sine(440, 1);
    const left = applyMixOffline(pcm, { pan: -1, eq: { low: 0, mid: 0, high: 0 }, solo: false }, 1, SR);
    expect(rms(left, 1)).toBeLessThan(0.001);
    expect(rms(left, 0)).toBeGreaterThan(0.4);
    const center = applyMixOffline(pcm, defaultMix(), 1, SR);
    expect(rms(center, 0)).toBeCloseTo(rms(pcm, 0), 3);
  });

  it("offline EQ: low shelf boosts bass, cuts treble relatively", () => {
    const bass = sine(60, 1);
    const boosted = applyMixOffline(bass, { pan: 0, eq: { low: 12, mid: 0, high: 0 }, solo: false }, 1, SR);
    expect(rms(boosted, 0)).toBeGreaterThan(rms(bass, 0) * 2);
    const treble = sine(8000, 1);
    const cut = applyMixOffline(treble, { pan: 0, eq: { low: 0, mid: 0, high: -12 }, solo: false }, 1, SR);
    expect(rms(cut, 0)).toBeLessThan(rms(treble, 0) * 0.6);
    const midBoost = applyMixOffline(sine(1000, 1), { pan: 0, eq: { low: 0, mid: 12, high: 0 }, solo: false }, 1, SR);
    expect(rms(midBoost, 0)).toBeGreaterThan(rms(sine(1000, 1), 0) * 2);
  });

  it("mixDown sums with gain/pan/EQ", () => {
    const a = sine(440, 1, 0.25);
    const mix = mixDown([
      { pcm: a, mix: defaultMix(), gain: 1 },
      { pcm: a, mix: { pan: -1, eq: { low: 0, mid: 0, high: 0 }, solo: false }, gain: 1 },
    ], SR);
    expect(rms(mix, 0)).toBeGreaterThan(rms(mix, 1) * 1.5);
  });
});

describe("fast pitch preview (#9)", () => {
  it("OLA shift preserves duration and moves pitch", () => {
    const pcm = sine(440, 3);
    const up = olaPitchShiftStereo(pcm, 12);
    expect(up.length).toBe(pcm.length);
    expect(dominantFreq(up)).toBeGreaterThan(750);
    expect(dominantFreq(up)).toBeLessThan(1000);
    const down = olaPitchShiftStereo(pcm, -12);
    expect(dominantFreq(down)).toBeGreaterThan(170);
    expect(dominantFreq(down)).toBeLessThan(280);
    expect(olaPitchShiftStereo(pcm, 0)).toEqual(pcm);
  });

  it("window plan: lead-in, slides back at song end", () => {
    expect(planPreviewWindow(30, 240)).toEqual({ startSec: 29, endSec: 41 });
    expect(planPreviewWindow(0.5, 240).startSec).toBe(0);
    expect(planPreviewWindow(239, 240)).toEqual({ startSec: 228, endSec: 240 });
    expect(planPreviewWindow(5, 8)).toEqual({ startSec: 0, endSec: 8 });
  });

  it("renderPreviewWindow slices and shifts only the window", () => {
    const pcm = sine(440, 20);
    const out = renderPreviewWindow(pcm, SR, 12, 1, { startSec: 5, endSec: 17 });
    expect(out.length / 2 / SR).toBeCloseTo(12, 1);
    const tempo = renderPreviewWindow(pcm, SR, 0, 1.25, { startSec: 0, endSec: 10 });
    expect(tempo.length / 2 / SR).toBeCloseTo(8, 1);
  });

  it("preview cache: key invalidation per stem/pitch, LRU cap", () => {
    const cache = new PreviewCache(2);
    const win = { startSec: 0, endSec: 12 };
    const k1 = PreviewCache.key("vocals", 5, 1, 10.2);
    const k1b = PreviewCache.key("vocals", 5, 1, 10.4);
    expect(k1).toBe(k1b); // 0.5 s bucket reuse
    cache.set(k1, { pcm: new Float32Array(4), window: win });
    cache.set(PreviewCache.key("vocals", 7, 1, 10), { pcm: new Float32Array(4), window: win });
    cache.set(PreviewCache.key("drums", 5, 1, 10), { pcm: new Float32Array(4), window: win });
    expect(cache.size).toBe(2);
    expect(cache.get(k1)).toBeNull(); // evicted LRU
    cache.invalidate("drums");
    expect(cache.size).toBe(1);
    cache.invalidate();
    expect(cache.size).toBe(0);
  });

  it("pitch render client: stale request for same stem resolves null", async () => {
    const sent: { id: number }[] = [];
    const fake: PitchWorkerLike = {
      postMessage: (msg) => { sent.push(msg); },
      terminate: () => undefined,
      onmessage: null,
      onerror: null,
    };
    const client = new PitchRenderClient(() => fake);
    expect(client.transport).toBe("worker");
    const pcm = sine(440, 0.1);
    const first = client.render("vocals", pcm, 5, 1);
    const second = client.render("vocals", pcm, 7, 1);
    // Answer in order: first is stale, second wins.
    fake.onmessage?.({ data: { type: "done", id: sent[0].id, pcm: new Float32Array(4).buffer as ArrayBuffer } });
    fake.onmessage?.({ data: { type: "done", id: sent[1].id, pcm: new Float32Array(8).buffer as ArrayBuffer } });
    expect(await first).toBeNull();
    expect((await second)?.length).toBe(8);
  });

  it("pitch render client falls back to main thread without Worker", async () => {
    const client = new PitchRenderClient(() => { throw new Error("no worker"); });
    expect(client.transport).toBe("main");
    const out = await client.render("vocals", sine(440, 0.5), 12, 1);
    expect(out).not.toBeNull();
    expect(out!.length).toBe(sine(440, 0.5).length);
  });
});

// --- player replaceTrack / updateMix with pan+EQ fake nodes ---
class FakeParam { value = 0; ramps: number[] = [];
  setValueAtTime(v: number) { this.value = v; }
  linearRampToValueAtTime(v: number) { this.ramps.push(v); this.value = v; }
  setTargetAtTime(v: number) { this.value = v; }
  cancelScheduledValues() { /* noop */ }
}
class FakeSource {
  buffer: unknown = null;
  playbackRate = { value: 1 };
  onended: (() => void) | null = null;
  starts: { when: number; offset: number; duration?: number }[] = [];
  stopped = false;
  connect(node: unknown) { return node; }
  start(when = 0, offset = 0, duration?: number) { this.starts.push({ when, offset, duration }); }
  stop() { this.stopped = true; this.onended?.(); }
}
class FakeCtx implements AudioContextLike {
  currentTime = 100;
  destination = {};
  sources: FakeSource[] = [];
  gains: { gain: FakeParam; connect: (n: unknown) => unknown }[] = [];
  panners: { pan: FakeParam; connect: (n: unknown) => unknown }[] = [];
  filters: { type: string; frequency: FakeParam; Q: FakeParam; gain: FakeParam; connect: (n: unknown) => unknown }[] = [];
  async resume() { /* running */ }
  createBuffer(_ch: number, frames: number) {
    const data = [new Float32Array(frames), new Float32Array(frames)];
    return { getChannelData: (c: number) => data[c] };
  }
  createBufferSource() { const s = new FakeSource(); this.sources.push(s); return s as never; }
  createGain() {
    const g = { gain: new FakeParam(), connect: (n: unknown) => n };
    g.gain.value = 1; this.gains.push(g); return g as never;
  }
  createStereoPanner() {
    const p = { pan: new FakeParam(), connect: (n: unknown) => n };
    this.panners.push(p); return p as never;
  }
  createBiquadFilter() {
    const f = {
      type: "", frequency: new FakeParam(), Q: new FakeParam(),
      gain: new FakeParam(), connect: (n: unknown) => n,
    };
    this.filters.push(f); return f as never;
  }
}

const stemTrack = (id: string, seconds = 60, extra: Partial<PlayerTrack> = {}): PlayerTrack => ({
  id, pcm: new Float32Array(seconds * SR * 2), sampleRate: SR, gain: 1,
  pan: 0, eq: { low: 0, mid: 0, high: 0 }, ...extra,
});

describe("player live mix + preview swap (#9/#12)", () => {
  function makePlayer(onWindowEnd = vi.fn()) {
    const ctx = new FakeCtx();
    const player = new PlayerEngine({
      createContext: () => ctx,
      getTracks: () => [stemTrack("vocals"), stemTrack("drums")],
      onTrackWindowEnd: onWindowEnd,
    });
    player.load("Song", 60);
    return { ctx, player, onWindowEnd };
  }

  it("builds EQ+pan chain and updateMix moves params without restart", async () => {
    const { ctx, player } = makePlayer();
    await player.play();
    expect(ctx.filters.length).toBe(6); // 3 bands x 2 stems
    expect(ctx.panners.length).toBe(2);
    const sourcesBefore = ctx.sources.length;
    player.updateMix("vocals", { gain: 0.5, pan: -0.5, eq: { low: 6, mid: 0, high: -3 } });
    expect(ctx.sources.length).toBe(sourcesBefore); // no restart
    expect(ctx.panners[0].pan.value).toBe(-0.5);
    expect(ctx.filters[0].gain.value).toBe(6);
    expect(ctx.filters[2].gain.value).toBe(-3);
    expect(ctx.gains[0].gain.value).toBeCloseTo(0.5 * Math.SQRT2, 6);
  });

  it("replaceTrack swaps one stem at position with crossfade", async () => {
    const { ctx, player } = makePlayer();
    await player.play();
    ctx.currentTime += 10;
    const ok = player.replaceTrack(stemTrack("vocals", 12, { startOffsetSec: 9 }));
    expect(ok).toBe(true);
    const swapped = ctx.sources[ctx.sources.length - 1];
    expect(swapped.starts[0].offset).toBeCloseTo(1, 1); // pos 10 - window 9
    expect(player.positionSec()).toBeCloseTo(10, 1); // clock unmoved
    expect(player.replaceTrack(stemTrack("bass"))).toBe(false);
  });

  it("window end fires onTrackWindowEnd for chaining", async () => {
    const { ctx, player, onWindowEnd } = makePlayer();
    await player.play();
    ctx.currentTime += 10;
    player.replaceTrack(stemTrack("vocals", 12, { startOffsetSec: 9 }));
    const windowSource = ctx.sources[ctx.sources.length - 1];
    ctx.currentTime += 11; // pos 21 = window end
    windowSource.onended?.();
    expect(onWindowEnd).toHaveBeenCalledWith("vocals");
  });
});

describe("project persistence (#12)", () => {
  it("pan/EQ/solo round-trip; old projects get defaults", async () => {
    const backend = new MemoryProjectBackend();
    let index = "";
    const store = new ProjectStore(backend, {
      get: () => index || null,
      set: (v) => { index = v; },
    });
    const meta = await store.save({
      name: "P", songId: null, songTitle: "S", modelId: "m", modelName: "M",
      sampleRate: SR, durationSec: 1, loopRegion: null, appVersion: "0.7.25",
      stems: [{
        name: "vocals", pcm16: floatToPcm16(sine(440, 1)), semitones: 2, gain: 0.8,
        muted: false, detached: false, pan: -0.5,
        eq: { low: 3, mid: -2, high: 6 }, solo: true,
      }],
    });
    const { stems } = await store.load(meta.id);
    expect(stems[0].pan).toBe(-0.5);
    expect(stems[0].eq).toEqual({ low: 3, mid: -2, high: 6 });
    expect(stems[0].solo).toBe(true);

    const oldMeta = {
      ...meta,
      stems: meta.stems.map(({ pan: _p, eq: _e, solo: _s, ...rest }) => rest),
    } as ProjectMeta;
    const restored = restoreStemStates(oldMeta, [{ name: "vocals", pcm16: floatToPcm16(sine(440, 1)), sampleRate: SR }]);
    expect(restored[0].pan).toBe(0);
    expect(restored[0].eq).toEqual({ low: 0, mid: 0, high: 0 });
    expect(restored[0].solo).toBe(false);
  });
});
