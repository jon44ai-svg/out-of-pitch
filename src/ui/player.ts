// Real music player engine (Jon 2026-12-24): play/pause/stop, seek,
// original-vs-stems preview, loop, and Media Session wiring so the
// phone's own music player / lock-screen controls stay in sync.
//
// Web Audio buffer sources cannot pause or seek, so the player owns the
// clock explicitly: `offsetSec` is where playback (re)started in the
// song, `startedAtCtx` is the AudioContext time it started. Pause/seek/
// mode-switch stop the current sources and (re)start new ones at the
// wanted offset. All state transitions go through this class; the UI
// only renders `state`/`positionSec()` and forwards taps.

export type PlayerState = "stopped" | "playing" | "paused";

/** Loop region (roadmap #4): playback wraps endSec -> startSec. */
export interface LoopRegion { startSec: number; endSec: number; }
export type PreviewMode = "original" | "stems";

/** One playable layer: interleaved stereo PCM + gain. */
export interface PlayerTrack {
  pcm: Float32Array;
  sampleRate: number;
  gain: number;
  /**
   * Buffer seconds per song second (roadmap #7 tempo). 1 = normal PCM
   * (tempo then varispeeds via playbackRate); 1/rate = PCM already
   * time-stretched to the tempo, so pitch is preserved and the source
   * plays at rate 1. The player clock always speaks song seconds.
   */
  bufferScale?: number;
}

// Structural subsets of Web Audio so unit tests can inject a fake context.
export interface BufferSourceLike {
  buffer: unknown;
  playbackRate?: { value: number };
  onended: (() => void) | null;
  connect(node: unknown): unknown;
  start(when?: number, offset?: number, duration?: number): void;
  stop(): void;
}
export interface GainLike {
  gain: { value: number };
  connect(node: unknown): unknown;
}
export interface AudioContextLike {
  currentTime: number;
  destination: unknown;
  resume(): Promise<void>;
  createBuffer(channels: number, frames: number, sampleRate: number): {
    getChannelData(channel: number): Float32Array;
  };
  createBufferSource(): BufferSourceLike;
  createGain(): GainLike;
}

export interface PlayerDeps {
  createContext: () => AudioContextLike;
  /** Tracks for a preview mode, resolved fresh on every (re)start so
   *  pitch/gain/mute/detach edits are picked up live. */
  getTracks: (mode: PreviewMode) => PlayerTrack[];
  /** Fired on every state/mode/position-relevant change (not per tick). */
  onChange?: () => void;
  /** Fired ~4x/s while playing so the UI can move the seek slider. */
  onTick?: () => void;
  /** Fired when a seek outside the loop region clears it (UI status). */
  onLoopRegionCleared?: () => void;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class PlayerEngine {
  state: PlayerState = "stopped";
  mode: PreviewMode = "original";
  loop = false;
  /** Active loop region (null = none). Region loop beats whole-song. */
  loopRegion: LoopRegion | null = null;
  loopRegionOn = false;
  /** Tempo multiplier 0.5-1.5 (roadmap #7); clock stays in song seconds. */
  rate = 1;
  title = "";
  durationSec = 0;

  private deps: PlayerDeps;
  private ctx: AudioContextLike | null = null;
  private sources: BufferSourceLike[] = [];
  private offsetSec = 0;
  private startedAtCtx = 0;
  // Bumped on every (re)start/stop so a stale source's onended (fired by
  // our own stop() during seek/pause) cannot end the new playback.
  private generation = 0;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private bufferCache = new WeakMap<Float32Array, unknown>();

  constructor(deps: PlayerDeps) {
    this.deps = deps;
  }

  /** New song loaded: stop, rewind, back to original preview. */
  load(title: string, durationSec: number): void {
    this.stopSources();
    this.state = "stopped";
    this.mode = "original";
    this.title = title;
    this.durationSec = Math.max(0, durationSec);
    this.loopRegion = null;
    this.loopRegionOn = false;
    this.offsetSec = 0;
    this.stopTick();
    this.deps.onChange?.();
  }

  positionSec(): number {
    if (this.state === "playing" && this.ctx) {
      // max(0, ...): sources start 50 ms ahead; position must not dip
      // below the seek target during that gap.
      return clamp(this.offsetSec + Math.max(0, this.ctx.currentTime - this.startedAtCtx) * this.rate, 0, this.durationSec);
    }
    return clamp(this.offsetSec, 0, this.durationSec);
  }

  async play(): Promise<void> {
    if (!this.durationSec || this.state === "playing") return;
    if (this.offsetSec >= this.durationSec) this.offsetSec = 0;
    // Play from outside an active region starts at the region start.
    const region = this.activeRegion();
    if (region && (this.offsetSec < region.startSec || this.offsetSec >= region.endSec)) {
      this.offsetSec = region.startSec;
    }
    await this.startAt(this.offsetSec);
  }

  pause(): void {
    if (this.state !== "playing") return;
    this.offsetSec = this.positionSec();
    this.stopSources();
    this.state = "paused";
    this.stopTick();
    this.deps.onChange?.();
  }

  async toggle(): Promise<void> {
    if (this.state === "playing") this.pause();
    else await this.play();
  }

  stop(): void {
    this.stopSources();
    this.state = "stopped";
    this.offsetSec = 0;
    this.stopTick();
    this.deps.onChange?.();
  }

  async seek(sec: number): Promise<void> {
    const target = clamp(sec, 0, this.durationSec);
    // Seek outside the region clears it (seek inside keeps it). The UI
    // is told so the clear is never silent state.
    const region = this.activeRegion();
    if (region && (target < region.startSec || target >= region.endSec)) {
      this.loopRegion = null;
      this.loopRegionOn = false;
      this.deps.onLoopRegionCleared?.();
    }
    if (this.state === "playing") await this.startAt(target);
    else {
      this.offsetSec = target;
      if (this.state === "stopped" && target > 0) this.state = "paused";
      this.deps.onChange?.();
    }
  }

  async seekBy(deltaSec: number): Promise<void> {
    await this.seek(this.positionSec() + deltaSec);
  }

  /** Switch original/stems keeping the position (mid-play included). */
  async setMode(mode: PreviewMode): Promise<void> {
    if (mode === this.mode) return;
    this.mode = mode;
    if (this.state === "playing") await this.startAt(this.positionSec());
    else this.deps.onChange?.();
  }

  /** Tempo change; mid-play restarts at the same song position. */
  async setRate(rate: number): Promise<void> {
    const next = clamp(rate, 0.5, 1.5);
    if (next === this.rate) return;
    const pos = this.positionSec();
    this.rate = next;
    if (this.state === "playing") await this.startAt(pos);
    else this.deps.onChange?.();
  }

  setLoop(loop: boolean): void {
    this.loop = loop;
    this.deps.onChange?.();
  }

  private activeRegion(): LoopRegion | null {
    return this.loopRegionOn ? this.loopRegion : null;
  }

  /**
   * Set/clear the loop region. Setting turns it on; playback outside
   * the region jumps to its start, inside it restarts so the new end
   * cap applies immediately.
   */
  async setLoopRegion(region: LoopRegion | null): Promise<void> {
    if (!region || region.endSec - region.startSec < 0.1) {
      this.loopRegion = null;
      this.loopRegionOn = false;
      if (this.state === "playing") await this.startAt(this.positionSec());
      else this.deps.onChange?.();
      return;
    }
    this.loopRegion = {
      startSec: clamp(region.startSec, 0, this.durationSec),
      endSec: clamp(region.endSec, 0, this.durationSec),
    };
    this.loopRegionOn = true;
    const pos = this.positionSec();
    const target = pos >= this.loopRegion.startSec && pos < this.loopRegion.endSec
      ? pos : this.loopRegion.startSec;
    if (this.state === "playing") await this.startAt(target);
    else { this.offsetSec = target; this.deps.onChange?.(); }
  }

  /** Toggle region looping without losing the region. */
  async setLoopRegionOn(on: boolean): Promise<void> {
    this.loopRegionOn = on && !!this.loopRegion;
    if (this.state === "playing") {
      const region = this.activeRegion();
      const pos = this.positionSec();
      const target = region && (pos < region.startSec || pos >= region.endSec)
        ? region.startSec : pos;
      await this.startAt(target);
    } else this.deps.onChange?.();
  }

  /** Live-apply mixer edits: restart current mode at the same position. */
  async refresh(): Promise<void> {
    if (this.state === "playing") await this.startAt(this.positionSec());
  }

  private async startAt(offsetSec: number): Promise<void> {
    this.ctx ??= this.deps.createContext();
    await this.ctx.resume();
    const tracks = this.deps.getTracks(this.mode);
    this.stopSources();
    const generation = ++this.generation;
    const startAt = this.ctx.currentTime + 0.05;
    let longest: BufferSourceLike | null = null;
    let longestFrames = -1;
    for (const track of tracks) {
      const frames = Math.floor(track.pcm.length / 2);
      if (!frames) continue;
      const bufferScale = track.bufferScale ?? 1;
      const node = this.ctx.createBufferSource();
      node.buffer = this.bufferFor(track, frames);
      if (node.playbackRate) node.playbackRate.value = this.rate * bufferScale;
      const gainNode = this.ctx.createGain();
      gainNode.gain.value = track.gain;
      node.connect(gainNode);
      gainNode.connect(this.ctx.destination);
      // Region loop: cap every source at the region end so onended
      // fires sample-accurately there and restarts at the start.
      const region = this.activeRegion();
      const offset = clamp(offsetSec * bufferScale, 0, frames / track.sampleRate);
      if (region && offsetSec < region.endSec) {
        node.start(startAt, offset, (region.endSec - offsetSec) * bufferScale);
      } else {
        node.start(startAt, offset);
      }
      this.sources.push(node);
      const songFrames = frames / bufferScale;
      if (songFrames > longestFrames) { longestFrames = songFrames; longest = node; }
    }
    if (longest) {
      longest.onended = () => {
        if (generation !== this.generation || this.state !== "playing") return;
        const region = this.activeRegion();
        if (region) void this.startAt(region.startSec);
        else if (this.loop) void this.startAt(0);
        else this.stop();
      };
    }
    this.offsetSec = offsetSec;
    this.startedAtCtx = startAt;
    this.state = "playing";
    this.startTick();
    this.deps.onChange?.();
  }

  private bufferFor(track: PlayerTrack, frames: number): unknown {
    let buffer = this.bufferCache.get(track.pcm);
    if (!buffer && this.ctx) {
      const created = this.ctx.createBuffer(2, frames, track.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const data = created.getChannelData(ch);
        for (let i = 0; i < frames; i++) data[i] = track.pcm[i * 2 + ch];
      }
      buffer = created;
      this.bufferCache.set(track.pcm, buffer);
    }
    return buffer;
  }

  private stopSources(): void {
    this.generation++;
    for (const node of this.sources) {
      node.onended = null;
      try { node.stop(); } catch { /* already stopped */ }
    }
    this.sources = [];
  }

  private startTick(): void {
    this.stopTick();
    this.tickTimer = setInterval(() => this.deps.onTick?.(), 250);
  }

  private stopTick(): void {
    if (this.tickTimer !== null) clearInterval(this.tickTimer);
    this.tickTimer = null;
  }
}

// ---------- Media Session: the phone's music player ----------

export interface MediaSessionLike {
  metadata: unknown;
  playbackState: string;
  setActionHandler(action: string, handler: ((details: { seekTime?: number; seekOffset?: number }) => void) | null): void;
  setPositionState?(state: { duration: number; position: number; playbackRate: number }): void;
}

/**
 * Wire the player to navigator.mediaSession (injectable for tests).
 * Returns a sync() to call on every player change; no-op when the
 * browser has no Media Session (e.g. Firefox desktop).
 */
export function wireMediaSession(
  player: PlayerEngine,
  session: MediaSessionLike | null | undefined,
  artworkUrl?: string,
): () => void {
  if (!session) return () => undefined;
  const handlers: Record<string, (d: { seekTime?: number; seekOffset?: number }) => void> = {
    play: () => void player.play(),
    pause: () => player.pause(),
    stop: () => player.stop(),
    seekto: (d) => { if (d.seekTime !== undefined) void player.seek(d.seekTime); },
    seekbackward: (d) => void player.seekBy(-(d.seekOffset ?? 10)),
    seekforward: (d) => void player.seekBy(d.seekOffset ?? 10),
  };
  for (const [action, handler] of Object.entries(handlers)) {
    try { session.setActionHandler(action, handler); } catch { /* unsupported action */ }
  }
  return () => {
    const meta = {
      title: player.title || "out-of-pitch",
      artist: player.mode === "stems" ? "stems preview" : "original",
      album: "out-of-pitch",
      artwork: artworkUrl ? [{ src: artworkUrl, sizes: "512x512", type: "image/png" }] : [],
    };
    try {
      session.metadata = typeof MediaMetadata !== "undefined" ? new MediaMetadata(meta) : meta;
    } catch { /* metadata rejected; controls still work */ }
    session.playbackState =
      player.state === "playing" ? "playing" : player.state === "paused" ? "paused" : "none";
    try {
      if (player.durationSec > 0) {
        session.setPositionState?.({
          duration: player.durationSec,
          position: clamp(player.positionSec(), 0, player.durationSec),
          playbackRate: player.rate,
        });
      }
    } catch { /* position state is best-effort */ }
  };
}

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
