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
  /** Stable id (stem name) so a track can be swapped live (roadmap #9). */
  id?: string;
  /** Float render, or Int16 stem storage (scaled on buffer fill). */
  pcm: Float32Array | Int16Array;
  sampleRate: number;
  gain: number;
  /** Roadmap #12: stereo pan -1..1 and 3-band EQ dB (native nodes). */
  pan?: number;
  eq?: { low: number; mid: number; high: number };
  /**
   * Song-second where this PCM starts (preview windows, roadmap #9).
   * 0/undefined = full-song buffer. A window track that ends before the
   * song does fires onTrackWindowEnd so the app can chain the next one.
   */
  startOffsetSec?: number;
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
export interface AudioParamLike {
  value: number;
  setValueAtTime?(value: number, time: number): void;
  linearRampToValueAtTime?(value: number, time: number): void;
  setTargetAtTime?(value: number, time: number, timeConstant: number): void;
  cancelScheduledValues?(time: number): void;
}
export interface GainLike {
  gain: AudioParamLike;
  connect(node: unknown): unknown;
}
export interface PannerLike {
  pan: AudioParamLike;
  connect(node: unknown): unknown;
}
export interface BiquadLike {
  type: string;
  frequency: AudioParamLike;
  Q: AudioParamLike;
  gain: AudioParamLike;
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
  createStereoPanner?(): PannerLike;
  createBiquadFilter?(): BiquadLike;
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
  /** A preview-window track ran out before the song ended (roadmap #9):
   *  app chains the next window / full render via replaceTrack. */
  onTrackWindowEnd?: (id: string) => void;
}

interface TrackNodes {
  source: BufferSourceLike;
  gainNode: GainLike;
  panNode: PannerLike | null;
  eqNodes: BiquadLike[];
  track: PlayerTrack;
}

const EQ_NODE_BANDS = [
  { key: "low", type: "lowshelf", frequency: 200, q: 0.707 },
  { key: "mid", type: "peaking", frequency: 1000, q: 0.9 },
  { key: "high", type: "highshelf", frequency: 4000, q: 0.707 },
] as const;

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
  private trackNodes = new Map<string, TrackNodes>();
  private offsetSec = 0;
  private startedAtCtx = 0;
  // Bumped on every (re)start/stop so a stale source's onended (fired by
  // our own stop() during seek/pause) cannot end the new playback.
  private generation = 0;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private bufferCache = new WeakMap<Float32Array | Int16Array, unknown>();

  constructor(deps: PlayerDeps) {
    this.deps = deps;
  }

  /** Drop cached AudioBuffers (each is a full PCM copy). Called on
   *  song/project switch; mode toggles keep the cache for instant A/B. */
  releaseBuffers(): void {
    this.bufferCache = new WeakMap();
  }

  /** New song loaded: stop, rewind, back to original preview. */
  load(title: string, durationSec: number): void {
    this.stopSources();
    this.releaseBuffers();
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

  /**
   * Live gain/pan/EQ update for one playing track (roadmap #12): node
   * params move with a short smoothing ramp, no source restart, so
   * dragging those sliders is instant and click-free. No-op when the
   * track is not currently playing (next start picks values up).
   */
  updateMix(id: string, mix: { gain?: number; pan?: number; eq?: { low: number; mid: number; high: number } }): void {
    const nodes = this.trackNodes.get(id);
    if (!nodes || !this.ctx) return;
    const now = this.ctx.currentTime;
    const smooth = (param: AudioParamLike, value: number) => {
      if (param.setTargetAtTime) param.setTargetAtTime(value, now, 0.03);
      else param.value = value;
    };
    if (mix.gain !== undefined) {
      nodes.track.gain = mix.gain;
      smooth(nodes.gainNode.gain, mix.gain * (nodes.panNode ? Math.SQRT2 : 1));
    }
    if (mix.pan !== undefined && nodes.panNode) {
      nodes.track.pan = mix.pan;
      smooth(nodes.panNode.pan, clamp(mix.pan, -1, 1));
    }
    if (mix.eq) {
      nodes.track.eq = mix.eq;
      EQ_NODE_BANDS.forEach((band, i) => {
        const node = nodes.eqNodes[i];
        if (node) smooth(node.gain, clamp(mix.eq![band.key], -12, 12));
      });
    }
  }

  /**
   * Swap one playing track's PCM at the current position with a short
   * crossfade (roadmap #9 fast pitch preview -> full render). Other
   * tracks keep playing untouched; the clock does not move. The new
   * track may be a preview window (startOffsetSec) or a full buffer.
   * Returns false when not playing that track (caller falls back to
   * refresh/next start).
   */
  replaceTrack(track: PlayerTrack, crossfadeMs = 40): boolean {
    if (this.state !== "playing" || !this.ctx || !track.id) return false;
    const old = this.trackNodes.get(track.id);
    if (!old) return false;
    const pos = this.positionSec();
    const generation = this.generation;
    const startAt = this.ctx.currentTime + 0.02;
    const fadeSec = Math.max(0.01, crossfadeMs / 1000);
    // Fade the old source out, then stop it; its onended is detached
    // first so it cannot trigger loop/window-end handling.
    old.source.onended = null;
    const oldGain = old.gainNode.gain;
    if (oldGain.setValueAtTime && oldGain.linearRampToValueAtTime) {
      oldGain.cancelScheduledValues?.(startAt);
      oldGain.setValueAtTime(oldGain.value, startAt);
      oldGain.linearRampToValueAtTime(0, startAt + fadeSec);
    }
    try {
      // stop(when) is not in the structural type; plain stop after the
      // fade via a timer keeps fake contexts honest too.
      setTimeout(() => { try { old.source.stop(); } catch { /* done */ } }, crossfadeMs + 60);
    } catch { /* already stopped */ }
    this.sources = this.sources.filter((s) => s !== old.source);
    const nodes = this.startTrack(track, pos, startAt, generation, fadeSec);
    if (!nodes) return false;
    this.trackNodes.set(track.id, nodes);
    return true;
  }

  /** Build source -> EQ -> pan -> gain -> destination and start it. */
  private startTrack(
    track: PlayerTrack,
    offsetSec: number,
    startAt: number,
    generation: number,
    fadeInSec = 0,
  ): TrackNodes | null {
    if (!this.ctx) return null;
    const frames = Math.floor(track.pcm.length / 2);
    if (!frames) return null;
    const bufferScale = track.bufferScale ?? 1;
    const node = this.ctx.createBufferSource();
    node.buffer = this.bufferFor(track, frames);
    if (node.playbackRate) node.playbackRate.value = this.rate * bufferScale;
    // Chain: source -> EQ bands -> pan -> gain -> destination. Pan/EQ
    // nodes only when the context supports them (fake contexts in
    // tests may not); center pan gets sqrt(2) makeup so it is unity,
    // matching the offline export law.
    let head: { connect(node: unknown): unknown } = node;
    const eqNodes: BiquadLike[] = [];
    if (track.eq && this.ctx.createBiquadFilter) {
      for (const band of EQ_NODE_BANDS) {
        const filter = this.ctx.createBiquadFilter();
        filter.type = band.type;
        filter.frequency.value = band.frequency;
        filter.Q.value = band.q;
        filter.gain.value = clamp(track.eq[band.key], -12, 12);
        head.connect(filter);
        head = filter;
        eqNodes.push(filter);
      }
    }
    let panNode: PannerLike | null = null;
    if (track.pan !== undefined && this.ctx.createStereoPanner) {
      panNode = this.ctx.createStereoPanner();
      panNode.pan.value = clamp(track.pan, -1, 1);
      head.connect(panNode);
      head = panNode;
    }
    const gainNode = this.ctx.createGain();
    const targetGain = track.gain * (panNode ? Math.SQRT2 : 1);
    if (fadeInSec > 0 && gainNode.gain.setValueAtTime && gainNode.gain.linearRampToValueAtTime) {
      gainNode.gain.setValueAtTime(0, startAt);
      gainNode.gain.linearRampToValueAtTime(targetGain, startAt + fadeInSec);
    } else {
      gainNode.gain.value = targetGain;
    }
    head.connect(gainNode);
    gainNode.connect(this.ctx.destination);
    // Region loop caps every source at the region end; a preview
    // window additionally ends at its own end (onended -> chain).
    const region = this.activeRegion();
    const windowStart = track.startOffsetSec ?? 0;
    const offset = clamp((offsetSec - windowStart) * bufferScale, 0, frames / track.sampleRate);
    const windowEndSec = windowStart + frames / track.sampleRate / bufferScale;
    const isWindow = track.startOffsetSec !== undefined;
    const capSec = region && offsetSec < region.endSec
      ? Math.min(region.endSec, windowEndSec)
      : isWindow ? windowEndSec : null;
    if (capSec !== null && capSec > offsetSec) {
      node.start(startAt, offset, (capSec - offsetSec) * bufferScale);
    } else {
      node.start(startAt, offset);
    }
    this.sources.push(node);
    const nodes: TrackNodes = { source: node, gainNode, panNode, eqNodes, track };
    if (track.id) {
      const id = track.id;
      node.onended = () => {
        if (generation !== this.generation || this.state !== "playing") return;
        if (this.trackNodes.get(id)?.source !== node) return; // swapped out
        const activeRegion = this.activeRegion();
        if (activeRegion && this.positionSec() >= activeRegion.endSec - 0.05) {
          void this.startAt(activeRegion.startSec);
        } else if (windowEndSec < this.durationSec - 0.05 && this.positionSec() < this.durationSec - 0.05) {
          this.deps.onTrackWindowEnd?.(id);
        }
      };
    }
    return nodes;
  }

  private async startAt(offsetSec: number): Promise<void> {
    this.ctx ??= this.deps.createContext();
    await this.ctx.resume();
    const tracks = this.deps.getTracks(this.mode);
    this.stopSources();
    const generation = ++this.generation;
    const startAt = this.ctx.currentTime + 0.05;
    let longest: BufferSourceLike | null = null;
    let longestEndSec = -1;
    for (const track of tracks) {
      const nodes = this.startTrack(track, offsetSec, startAt, generation);
      if (!nodes) continue;
      if (track.id) this.trackNodes.set(track.id, nodes);
      const bufferScale = track.bufferScale ?? 1;
      const endSec = (track.startOffsetSec ?? 0) +
        Math.floor(track.pcm.length / 2) / track.sampleRate / bufferScale;
      if (endSec > longestEndSec) { longestEndSec = endSec; longest = nodes.source; }
    }
    if (longest) {
      const previous = longest.onended;
      longest.onended = () => {
        if (generation !== this.generation || this.state !== "playing") return;
        const region = this.activeRegion();
        if (region) void this.startAt(region.startSec);
        else if (longestEndSec >= this.durationSec - 0.05) {
          if (this.loop) void this.startAt(0);
          else this.stop();
        } else previous?.();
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
        const scale = track.pcm instanceof Int16Array ? 1 / 32768 : 1;
        for (let i = 0; i < frames; i++) data[i] = track.pcm[i * 2 + ch] * scale;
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
    this.trackNodes.clear();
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
