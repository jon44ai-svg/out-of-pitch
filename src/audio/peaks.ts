// Waveform peaks (roadmap #4): min/max per bucket over a mono mixdown,
// interleaved [min0, max0, min1, max1, …]. 2000 buckets = 16 KB/stem,
// ~5 buckets per CSS px at phone width. Computation is chunked with
// yields so a 4-minute song (~10.6M frames) never janks the UI.
// Original-song peaks cache in OPFS peaks/<songId>.bin (song bytes are
// immutable per id, so the cache never invalidates); stem peaks stay
// in memory (WeakMap in the UI) until project save/load persists stems.

export const PEAK_BUCKETS = 2000;

const yieldToUi = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof setTimeout !== "undefined") setTimeout(resolve, 0);
    else resolve();
  });

/**
 * Peaks for interleaved stereo PCM. Async + chunked: yields to the UI
 * every `yieldEveryBuckets` buckets. Empty input -> all zeros.
 */
export async function computePeaks(
  pcm: Float32Array | Int16Array,
  buckets: number = PEAK_BUCKETS,
  yieldEveryBuckets = 128,
): Promise<Float32Array> {
  const peaks = new Float32Array(buckets * 2);
  const frames = Math.floor(pcm.length / 2);
  if (!frames || buckets <= 0) return peaks;
  for (let bucket = 0; bucket < buckets; bucket++) {
    const start = Math.floor((bucket * frames) / buckets);
    const end = Math.max(start + 1, Math.floor(((bucket + 1) * frames) / buckets));
    let min = Infinity;
    let max = -Infinity;
    for (let frame = start; frame < end && frame < frames; frame++) {
      const mono = (pcm[frame * 2] + pcm[frame * 2 + 1]) / (pcm instanceof Int16Array ? 65536 : 2);
      if (mono < min) min = mono;
      if (mono > max) max = mono;
    }
    peaks[bucket * 2] = min === Infinity ? 0 : min;
    peaks[bucket * 2 + 1] = max === -Infinity ? 0 : max;
    if (yieldEveryBuckets > 0 && bucket > 0 && bucket % yieldEveryBuckets === 0) {
      await yieldToUi();
    }
  }
  return peaks;
}

async function peaksDir(): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle("peaks", { create: true });
  } catch {
    return null; // no OPFS (session-only): peaks just recompute
  }
}

/** Cached original-song peaks, or null when absent/wrong shape/no OPFS. */
export async function loadCachedPeaks(
  songId: string,
  buckets: number = PEAK_BUCKETS,
): Promise<Float32Array | null> {
  try {
    const dir = await peaksDir();
    if (!dir) return null;
    const handle = await dir.getFileHandle(`${songId}.bin`);
    const buffer = await (await handle.getFile()).arrayBuffer();
    if (buffer.byteLength !== buckets * 2 * 4) return null;
    return new Float32Array(buffer);
  } catch {
    return null;
  }
}

/** Best-effort cache write; failure only costs a recompute next time. */
export async function saveCachedPeaks(songId: string, peaks: Float32Array): Promise<void> {
  try {
    const dir = await peaksDir();
    if (!dir) return;
    const handle = await dir.getFileHandle(`${songId}.bin`, { create: true });
    const writable = await handle.createWritable();
    await writable.write(peaks.buffer as ArrayBuffer);
    await writable.close();
  } catch { /* cache is optional */ }
}
