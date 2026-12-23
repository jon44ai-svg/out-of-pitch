/**
 * STFT/iSTFT + radix-2 FFT, ported from the Grayjay fork's SeparationEngine
 * (periodic Hann, no centering, weighted overlap-add iSTFT that round-trips).
 */

export function hann(size: number): Float32Array {
  const w = new Float32Array(size);
  for (let i = 0; i < size; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  return w;
}

/** FFT for any size: radix-2 for powers of two, Bluestein otherwise (MDX n_fft=7680). */
export function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  if ((n & (n - 1)) !== 0) {
    bluestein(re, im, inverse);
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
    return;
  }
  radix2(re, im, inverse);
}

const bluesteinCache = new Map<string, { bRe: Float64Array; bIm: Float64Array; m: number }>();

function bluestein(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  let m = 1;
  while (m < 2 * n - 1) m <<= 1;
  const sign = inverse ? 1 : -1;
  const key = `${n}:${sign}`;
  let cached = bluesteinCache.get(key);
  if (!cached) {
    const bRe = new Float64Array(m);
    const bIm = new Float64Array(m);
    for (let i = 0; i < n; i++) {
      const angle = (sign * Math.PI * ((i * i) % (2 * n))) / n;
      bRe[i] = Math.cos(-angle);
      bIm[i] = Math.sin(-angle);
      if (i > 0) { bRe[m - i] = bRe[i]; bIm[m - i] = bIm[i]; }
    }
    radix2(bRe, bIm, false);
    cached = { bRe, bIm, m };
    bluesteinCache.set(key, cached);
  }
  const aRe = new Float64Array(m);
  const aIm = new Float64Array(m);
  for (let i = 0; i < n; i++) {
    const angle = (sign * Math.PI * ((i * i) % (2 * n))) / n;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    aRe[i] = re[i] * c - im[i] * s;
    aIm[i] = re[i] * s + im[i] * c;
  }
  radix2(aRe, aIm, false);
  for (let i = 0; i < m; i++) {
    const r = aRe[i] * cached.bRe[i] - aIm[i] * cached.bIm[i];
    const s = aRe[i] * cached.bIm[i] + aIm[i] * cached.bRe[i];
    aRe[i] = r;
    aIm[i] = s;
  }
  radix2(aRe, aIm, true);
  for (let i = 0; i < n; i++) {
    const angle = (sign * Math.PI * ((i * i) % (2 * n))) / n;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const r = aRe[i] * c - aIm[i] * s;
    const si = aRe[i] * s + aIm[i] * c;
    re[i] = r;
    im[i] = si;
  }
}

function radix2(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1;
      let cwi = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k];
        const ui = im[i + k];
        const vr = re[i + k + len / 2] * cwr - im[i + k + len / 2] * cwi;
        const vi = re[i + k + len / 2] * cwi + im[i + k + len / 2] * cwr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const nextWr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr;
        cwr = nextWr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

/** Returns [frame][(nFft/2+1)*2] interleaved re/im. */
export function stft(signal: Float32Array, nFft: number, hop: number): Float32Array[] {
  const window = hann(nFft);
  const frameCount = signal.length <= nFft ? 1 : 1 + Math.ceil((signal.length - nFft) / hop);
  const bins = nFft / 2 + 1;
  const frames: Float32Array[] = [];
  for (let frame = 0; frame < frameCount; frame++) {
    const re = new Float64Array(nFft);
    const im = new Float64Array(nFft);
    const start = frame * hop;
    for (let i = 0; i < nFft; i++) {
      const idx = start + i;
      if (idx < signal.length) re[i] = signal[idx] * window[i];
    }
    fft(re, im, false);
    const out = new Float32Array(bins * 2);
    for (let bin = 0; bin < bins; bin++) {
      out[bin * 2] = re[bin];
      out[bin * 2 + 1] = im[bin];
    }
    frames.push(out);
  }
  return frames;
}

export function istft(spec: Float32Array[], nFft: number, hop: number, length: number): Float32Array {
  const window = hann(nFft);
  const out = new Float64Array(length + nFft);
  const envelope = new Float64Array(length + nFft);
  const bins = nFft / 2 + 1;
  spec.forEach((frame, frameIndex) => {
    const re = new Float64Array(nFft);
    const im = new Float64Array(nFft);
    for (let bin = 0; bin < bins; bin++) {
      re[bin] = frame[bin * 2];
      im[bin] = frame[bin * 2 + 1];
    }
    for (let bin = 1; bin < nFft / 2; bin++) {
      re[nFft - bin] = re[bin];
      im[nFft - bin] = -im[bin];
    }
    fft(re, im, true);
    const start = frameIndex * hop;
    for (let i = 0; i < nFft; i++) {
      const idx = start + i;
      if (idx < out.length) {
        out[idx] += re[i] * window[i];
        envelope[idx] += window[i] * window[i];
      }
    }
  });
  const result = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = envelope[i] > 1e-8 ? out[i] / envelope[i] : 0;
  }
  return result;
}

/** Deinterleave stereo PCM into [L, R], zero-padded to `paddedLength` per channel. */
export function deinterleave(pcm: Float32Array, paddedLength: number): [Float32Array, Float32Array] {
  const frames = pcm.length / 2;
  const left = new Float32Array(paddedLength);
  const right = new Float32Array(paddedLength);
  for (let i = 0; i < frames; i++) {
    left[i] = pcm[i * 2];
    right[i] = pcm[i * 2 + 1];
  }
  return [left, right];
}

export function interleave(left: Float32Array, right: Float32Array, frames: number): Float32Array {
  const out = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    out[i * 2] = Math.max(-1, Math.min(1, left[i]));
    out[i * 2 + 1] = Math.max(-1, Math.min(1, right[i]));
  }
  return out;
}
