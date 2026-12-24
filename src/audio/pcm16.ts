import type { Stem } from "../types";

/**
 * Int16 stem storage (v0.7.34 hardening): long-lived stems (A + B +
 * ensemble sets) are held as interleaved stereo Int16 — half the RAM
 * of Float32 (~42 MB vs ~85 MB per 4-min stem; a 4-stem A+B pair drops
 * ~680 MB -> ~340 MB). 16-bit is also the on-disk/project/export
 * precision, so nothing audible is lost. Float32 exists only
 * transiently at boundaries: engine output, playback render, pitch /
 * tempo / EQ DSP, analysis. Convert explicitly at those boundaries —
 * never keep a materialized float copy beside the Int16 stem.
 */

/** Float [-1,1] -> Int16, clipping (never wrapping) out-of-range. */
export function floatToPcm16(pcm: Float32Array): Int16Array {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i];
    out[i] = v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32767);
  }
  return out;
}

/** Int16 -> Float [-1,1]. Transient: caller owns the copy's lifetime. */
export function pcm16ToFloat(pcm16: Int16Array): Float32Array {
  const out = new Float32Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i++) out[i] = pcm16[i] / 32768;
  return out;
}

/** Canonical stem from engine/companion float output. */
export function makeStem(name: string, pcm: Float32Array, sampleRate: number): Stem {
  return { name, pcm16: floatToPcm16(pcm), sampleRate };
}

/** Canonical stem from already-16-bit data (native WAV, project WAV). */
export function makeStem16(name: string, pcm16: Int16Array, sampleRate: number): Stem {
  return { name, pcm16, sampleRate };
}

/** Materialize float PCM for playback/DSP/export. Transient copy. */
export function stemFloat(stem: Stem): Float32Array {
  return pcm16ToFloat(stem.pcm16);
}

export function stemFrames(stem: Stem): number {
  return Math.floor(stem.pcm16.length / 2);
}

export function stemDurationSec(stem: Stem): number {
  return stem.sampleRate > 0 ? stemFrames(stem) / stem.sampleRate : 0;
}
