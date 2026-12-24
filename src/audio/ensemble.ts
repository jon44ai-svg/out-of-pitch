import type { Stem } from "../types";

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
    const gain = alignmentGain(stemA.pcm, stemB.pcm);
    const length = Math.min(stemA.pcm.length, stemB.pcm.length);
    const pcm = new Float32Array(stemA.pcm.length);
    for (let i = 0; i < length; i++) {
      pcm[i] = (stemA.pcm[i] + stemB.pcm[i] * gain) / 2;
    }
    // Tail beyond B's length (models pad differently): keep A as-is.
    for (let i = length; i < pcm.length; i++) pcm[i] = stemA.pcm[i];
    return { name: stemA.name, pcm, sampleRate: stemA.sampleRate };
  });
  const aNames = new Set(a.map((s) => s.name));
  const onlyB = b.filter((s) => !aNames.has(s.name)).map((s) => s.name);
  return { stems, averaged, onlyA, onlyB };
}
