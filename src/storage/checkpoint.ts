import type { PerfMode, PerfModeConfig } from "../runtime/perfConfig";

/**
 * Auto-resume checkpoints (Jon 2026-12-23): after every finished segment
 * the engine hands its raw segment stems here; they are stored one file
 * per segment in OPFS (int16-quantized, so a checkpoint write is a few MB,
 * not the whole song's stems), with metadata in localStorage. On reload
 * the UI offers Resume: the engine replays stored segments into its
 * accumulator without inference and continues at segmentIndex. Cleared on
 * success/cancel; kept on failure/crash/reload.
 */
export interface CheckpointMeta {
  songId: string;
  songTitle: string;
  modelId: string;
  modelName: string;
  heaviness: PerfMode;
  perf: PerfModeConfig;
  /** Next segment to run (= segments stored). */
  segmentIndex: number;
  segmentCount: number;
  sampleRate: number;
  frames: number;
  updatedAt: number;
}

export interface SegmentCheckpoint {
  segmentIndex: number;
  segmentCount: number;
  /** Frame offset of this segment in the song (may be negative: SCNet pad). */
  startFrame: number;
  /** Per-frame crossfade weight the engine applied, segment length. */
  weights: Float32Array;
  stems: { name: string; pcm: Float32Array }[];
}

const META_KEY = "out-of-pitch:separation-checkpoint";
const memorySegments = new Map<string, ArrayBuffer>();

export function loadCheckpointMeta(): CheckpointMeta | null {
  try {
    const raw = localStorage.getItem(META_KEY);
    if (!raw) return null;
    const meta = JSON.parse(raw) as CheckpointMeta;
    return meta && typeof meta.songId === "string" && meta.segmentIndex > 0 ? meta : null;
  } catch { return null; }
}

export function saveCheckpointMeta(meta: CheckpointMeta): void {
  try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch { /* quota: resume just won't offer */ }
}

async function checkpointDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  try {
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle("checkpoints", { create });
  } catch { return null; }
}

export async function saveSegmentCheckpoint(seg: SegmentCheckpoint): Promise<void> {
  const data = serializeSegment(seg);
  const dir = await checkpointDir(true);
  if (!dir) { memorySegments.set(`seg-${seg.segmentIndex}`, data); return; }
  const handle = await dir.getFileHandle(`seg-${seg.segmentIndex}.bin`, { create: true });
  const writable = await handle.createWritable();
  await writable.write(data);
  await writable.close();
}

export async function loadSegmentCheckpoints(count: number): Promise<SegmentCheckpoint[]> {
  const dir = await checkpointDir(false);
  const segments: SegmentCheckpoint[] = [];
  for (let i = 0; i < count; i++) {
    let data = memorySegments.get(`seg-${i}`) ?? null;
    if (!data && dir) {
      try { data = await (await (await dir.getFileHandle(`seg-${i}.bin`)).getFile()).arrayBuffer(); }
      catch { data = null; }
    }
    if (!data) throw new Error(`Checkpoint segment ${i} is missing — cannot resume, start again.`);
    segments.push(deserializeSegment(data));
  }
  return segments;
}

export async function clearCheckpoint(): Promise<void> {
  try { localStorage.removeItem(META_KEY); } catch { /* ignore */ }
  memorySegments.clear();
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry("checkpoints", { recursive: true });
  } catch { /* already gone / no OPFS */ }
}

/** Binary: [u32 headerLen][JSON header][int16 stem data…][u16 weights]. */
export function serializeSegment(seg: SegmentCheckpoint): ArrayBuffer {
  const scales = seg.stems.map(({ pcm }) => {
    let max = 0;
    for (const v of pcm) max = Math.max(max, Math.abs(v));
    return max > 0 ? max : 1;
  });
  const header = new TextEncoder().encode(JSON.stringify({
    segmentIndex: seg.segmentIndex, segmentCount: seg.segmentCount,
    startFrame: seg.startFrame, weights: seg.weights.length,
    stems: seg.stems.map((s, i) => ({ name: s.name, length: s.pcm.length, scale: scales[i] })),
  }));
  const stemSamples = seg.stems.reduce((n, s) => n + s.pcm.length, 0);
  const buffer = new ArrayBuffer(4 + header.length + stemSamples * 2 + seg.weights.length * 2);
  const view = new DataView(buffer);
  view.setUint32(0, header.length);
  new Uint8Array(buffer, 4, header.length).set(header);
  let offset = 4 + header.length;
  seg.stems.forEach(({ pcm }, s) => {
    for (const v of pcm) { view.setInt16(offset, Math.round((v / scales[s]) * 32767)); offset += 2; }
  });
  for (const w of seg.weights) { view.setUint16(offset, Math.round(Math.min(6.5535, Math.max(0, w)) * 10000)); offset += 2; }
  return buffer;
}

export function deserializeSegment(buffer: ArrayBuffer): SegmentCheckpoint {
  const view = new DataView(buffer);
  const headerLength = view.getUint32(0);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength)));
  let offset = 4 + headerLength;
  const stems = (header.stems as { name: string; length: number; scale: number }[]).map((s) => {
    const pcm = new Float32Array(s.length);
    for (let i = 0; i < s.length; i++) { pcm[i] = (view.getInt16(offset) / 32767) * s.scale; offset += 2; }
    return { name: s.name, pcm };
  });
  const weights = new Float32Array(header.weights);
  for (let i = 0; i < weights.length; i++) { weights[i] = view.getUint16(offset) / 10000; offset += 2; }
  return {
    segmentIndex: header.segmentIndex, segmentCount: header.segmentCount,
    startFrame: header.startFrame, weights, stems,
  };
}
