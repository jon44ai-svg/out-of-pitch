import type { Stem } from "../types";
import { makeStem16 } from "./pcm16";

/**
 * Roadmap #13 A/B ensemble: average matching stems from two separations
 * of the same song. Gain-aligned mean: B is scaled so its RMS matches
 * A's (models disagree on level; a raw mean would just be the louder
 * one), then (A + scaled B) / 2. Unmatched stems pass through from A
 * and are reported, never silently dropped or invented. This is an
 * average of two models' guesses — it can soften artifacts both models
 * make differently, and can also blur; the UI labels it honestly.
 */

export function rms(pcm: Float32Array): number {
  if (!pcm.length) return 0;
  let sum = 0;
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / pcm.length);
}

/** Scale factor aligning b's RMS to a's; 1 when either is silent. */
export function alignmentGain(a: Float32Array, b: Float32Array): number {
  const ra = rms(a);
  const rb = rms(b);
  if (ra === 0 || rb === 0) return 1;
  // Clamp: a near-silent B (e.g. no drums in the song) must not be
  // amplified into noise to match A.
  return Math.min(4, Math.max(0.25, ra / rb));
}

/** Int16-domain alignment gain (scale cancels; same clamp). */
export function alignmentGain16(a: Int16Array, b: Int16Array): number {
  const rms16 = (pcm: Int16Array): number => {
    if (!pcm.length) return 0;
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
    return Math.sqrt(sum / pcm.length);
  };
  const ra = rms16(a);
  const rb = rms16(b);
  if (ra === 0 || rb === 0) return 1;
  return Math.min(4, Math.max(0.25, ra / rb));
}

export interface EnsembleResult {
  stems: Stem[];
  /** Stem names averaged from both models. */
  averaged: string[];
  /** Stem names only in A, passed through unchanged. */
  onlyA: string[];
  /** Stem names only in B, not included (A is the base set). */
  onlyB: string[];
}

export function ensembleStems(a: Stem[], b: Stem[]): EnsembleResult {
  const byName = new Map(b.map((s) => [s.name, s]));
  const averaged: string[] = [];
  const onlyA: string[] = [];
  const stems = a.map((stemA) => {
    const stemB = byName.get(stemA.name);
    if (!stemB) {
      onlyA.push(stemA.name);
      return stemA;
    }
    averaged.push(stemA.name);
    const gain = alignmentGain16(stemA.pcm16, stemB.pcm16);
    const length = Math.min(stemA.pcm16.length, stemB.pcm16.length);
    const pcm16 = new Int16Array(stemA.pcm16.length);
    for (let i = 0; i < length; i++) {
      const v = Math.round((stemA.pcm16[i] + stemB.pcm16[i] * gain) / 2);
      pcm16[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
    }
    // Tail beyond B's length (models pad differently): keep A as-is.
    for (let i = length; i < pcm16.length; i++) pcm16[i] = stemA.pcm16[i];
    return makeStem16(stemA.name, pcm16, stemA.sampleRate);
  });
  const aNames = new Set(a.map((s) => s.name));
  const onlyB = b.filter((s) => !aNames.has(s.name)).map((s) => s.name);
  return { stems, averaged, onlyA, onlyB };
}
