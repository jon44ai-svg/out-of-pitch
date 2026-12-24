/**
 * Per-stem mixer math (roadmap #12 solo/pan/EQ): pure functions shared
 * by the live player (native StereoPanner/Biquad nodes), the offline
 * export path (RBJ biquads + equal-power pan in plain DSP, so export
 * does not need an OfflineAudioContext and is unit-testable), project
 * persistence, and presets.
 */

export interface StemEq { low: number; mid: number; high: number; }

export interface StemMix {
  /** -1 (hard left) .. 1 (hard right). */
  pan: number;
  /** Band gains in dB, -12..+12. */
  eq: StemEq;
  solo: boolean;
}

export const EQ_BANDS = [
  { key: "low", type: "lowshelf", frequency: 200, q: 0.707 },
  { key: "mid", type: "peaking", frequency: 1000, q: 0.9 },
  { key: "high", type: "highshelf", frequency: 4000, q: 0.707 },
] as const;

export function defaultMix(): StemMix {
  return { pan: 0, eq: { low: 0, mid: 0, high: 0 }, solo: false };
}

const clamp = (v: number, lo: number, hi: number) =>
  Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0;

/** Clamp/normalize untrusted mix values (project files, presets). */
export function clampMix(input: Partial<StemMix> | null | undefined): StemMix {
  const eq = input?.eq ?? { low: 0, mid: 0, high: 0 };
  return {
    pan: clamp(input?.pan ?? 0, -1, 1),
    eq: {
      low: clamp(eq.low ?? 0, -12, 12),
      mid: clamp(eq.mid ?? 0, -12, 12),
      high: clamp(eq.high ?? 0, -12, 12),
    },
    solo: !!input?.solo,
  };
}

export function eqIsFlat(eq: StemEq): boolean {
  return eq.low === 0 && eq.mid === 0 && eq.high === 0;
}

/**
 * Audibility with solo: detached/muted stems are always out; when any
 * stem is soloed, only soloed (non-muted/detached) stems play/export.
 */
export function isAudible(
  state: { muted: boolean; detached: boolean; solo: boolean },
  anySolo: boolean,
): boolean {
  if (state.muted || state.detached) return false;
  return !anySolo || state.solo;
}

/** Equal-power pan law (matches StereoPannerNode): center = -3 dB/side. */
export function panGains(pan: number): { left: number; right: number } {
  const angle = ((clamp(pan, -1, 1) + 1) * Math.PI) / 4;
  return { left: Math.cos(angle), right: Math.sin(angle) };
}

export interface BiquadCoeffs { b0: number; b1: number; b2: number; a1: number; a2: number; }

/** RBJ audio EQ cookbook coefficients (a0 normalized to 1). */
export function biquadCoeffs(
  type: "lowshelf" | "peaking" | "highshelf",
  frequency: number,
  q: number,
  gainDb: number,
  sampleRate: number,
): BiquadCoeffs {
  const a = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * frequency) / sampleRate;
  const cosW = Math.cos(w0);
  const sinW = Math.sin(w0);
  const alpha = sinW / (2 * q);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  if (type === "peaking") {
    b0 = 1 + alpha * a; b1 = -2 * cosW; b2 = 1 - alpha * a;
    a0 = 1 + alpha / a; a1 = -2 * cosW; a2 = 1 - alpha / a;
  } else if (type === "lowshelf") {
    const t = 2 * Math.sqrt(a) * alpha;
    b0 = a * ((a + 1) - (a - 1) * cosW + t);
    b1 = 2 * a * ((a - 1) - (a + 1) * cosW);
    b2 = a * ((a + 1) - (a - 1) * cosW - t);
    a0 = (a + 1) + (a - 1) * cosW + t;
    a1 = -2 * ((a - 1) + (a + 1) * cosW);
    a2 = (a + 1) + (a - 1) * cosW - t;
  } else {
    const t = 2 * Math.sqrt(a) * alpha;
    b0 = a * ((a + 1) + (a - 1) * cosW + t);
    b1 = -2 * a * ((a - 1) + (a + 1) * cosW);
    b2 = a * ((a + 1) + (a - 1) * cosW - t);
    a0 = (a + 1) - (a - 1) * cosW + t;
    a1 = 2 * ((a - 1) - (a + 1) * cosW);
    a2 = (a + 1) - (a - 1) * cosW - t;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** Run one biquad over a mono channel in place (direct form I). */
export function applyBiquad(channel: Float32Array, c: BiquadCoeffs): void {
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < channel.length; i++) {
    const x = channel[i];
    const y = c.b0 * x + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    channel[i] = y;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
  }
}

/**
 * Offline stem render for export: EQ (3 biquads/channel) + equal-power
 * pan + gain over interleaved stereo PCM. Flat EQ + center pan + gain 1
 * returns a copy unchanged (pan center would otherwise cost -3 dB/side,
 * which must not silently change existing exports).
 */
export function applyMixOffline(
  pcm: Float32Array,
  mix: StemMix,
  gain: number,
  sampleRate: number,
): Float32Array {
  const frames = Math.floor(pcm.length / 2);
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) { left[i] = pcm[i * 2]; right[i] = pcm[i * 2 + 1]; }
  if (!eqIsFlat(mix.eq)) {
    for (const band of EQ_BANDS) {
      const db = mix.eq[band.key];
      if (db === 0) continue;
      const coeffs = biquadCoeffs(band.type, band.frequency, band.q, db, sampleRate);
      applyBiquad(left, coeffs);
      applyBiquad(right, coeffs);
    }
  }
  // StereoPanner equal-power law, normalized so center pan = unity
  // (live playback keeps the native -3 dB center; export preserves the
  // level Jon already had for center stems, relative pan still exact).
  const { left: gl, right: gr } = panGains(mix.pan);
  const norm = Math.SQRT2;
  const out = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    out[i * 2] = left[i] * gl * norm * gain;
    out[i * 2 + 1] = right[i] * gr * norm * gain;
  }
  return out;
}

/** Sum audible stems (already pitch-rendered) with pan/EQ/gain. */
export function mixDown(
  stems: { pcm: Float32Array; mix: StemMix; gain: number }[],
  sampleRate: number,
): Float32Array {
  const frames = stems.length ? Math.floor(stems[0].pcm.length / 2) : 0;
  const mix = new Float32Array(frames * 2);
  for (const stem of stems) {
    const rendered = applyMixOffline(stem.pcm, stem.mix, stem.gain, sampleRate);
    const n = Math.min(mix.length, rendered.length);
    for (let i = 0; i < n; i++) mix[i] += rendered[i];
  }
  return mix;
}
