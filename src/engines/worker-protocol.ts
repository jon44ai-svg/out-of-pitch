import type { AudioModel } from "../types";
import type { PerfMode, PerfModeConfig } from "../runtime/perfConfig";
import type { Capabilities } from "../runtime/capabilities";
import type { SegmentCheckpoint } from "../storage/checkpoint";
import type { ProviderInfo } from "./ort";

/**
 * Wire protocol between the main thread and the separation worker
 * (roadmap #1, docs/research/worker-plan.md). Types only + segment
 * (de)serialization, imported by both sides so the contract can't drift.
 * Big buffers always move as transferables (zero-copy ownership move):
 * source PCM copy in, stems + checkpoints out, resume segments in.
 * The main thread keeps its own source PCM so the player/UI stay usable
 * while separation runs.
 */

export interface WireSegment {
  segmentIndex: number;
  segmentCount: number;
  startFrame: number;
  weights: ArrayBuffer;
  stems: { name: string; pcm: ArrayBuffer }[];
}

export function segmentToWire(seg: SegmentCheckpoint): { wire: WireSegment; transfer: ArrayBuffer[] } {
  const transfer: ArrayBuffer[] = [];
  const take = (pcm: Float32Array): ArrayBuffer => {
    // Transfer requires owning the whole buffer; slice-copy views.
    const buf = pcm.byteOffset === 0 && pcm.byteLength === pcm.buffer.byteLength
      ? (pcm.buffer as ArrayBuffer)
      : (pcm.slice().buffer as ArrayBuffer);
    transfer.push(buf);
    return buf;
  };
  const wire: WireSegment = {
    segmentIndex: seg.segmentIndex,
    segmentCount: seg.segmentCount,
    startFrame: seg.startFrame,
    weights: take(seg.weights),
    stems: seg.stems.map((s) => ({ name: s.name, pcm: take(s.pcm) })),
  };
  return { wire, transfer };
}

export function wireToSegment(wire: WireSegment): SegmentCheckpoint {
  return {
    segmentIndex: wire.segmentIndex,
    segmentCount: wire.segmentCount,
    startFrame: wire.startFrame,
    weights: new Float32Array(wire.weights),
    stems: wire.stems.map((s) => ({ name: s.name, pcm: new Float32Array(s.pcm) })),
  };
}

export type WorkerRequest =
  | {
      type: "separate";
      jobId: number;
      model: AudioModel;
      sampleRate: number;
      /** Copy of the source PCM, transferred (main keeps the original). */
      pcm: ArrayBuffer;
      heaviness?: PerfMode;
      perf?: PerfModeConfig;
      resumeSegments?: WireSegment[];
      /** Only when OPFS is unavailable and model files live in main-thread
       *  memory; otherwise the worker reads OPFS itself. */
      modelBytes?: Record<string, ArrayBuffer>;
    }
  | { type: "cancel"; jobId: number }
  | { type: "checkpoint-ack"; jobId: number; segmentIndex: number; error?: string }
  | { type: "dispose" };

export type WorkerPhase = "loading" | "separating";

export type WorkerEvent =
  | { type: "ready"; capabilities: Capabilities }
  | { type: "phase"; jobId: number; phase: WorkerPhase }
  | { type: "provider"; jobId: number; info: ProviderInfo }
  | {
      type: "progress"; jobId: number; fraction: number;
      segmentIndex?: number; segmentCount?: number;
    }
  | { type: "checkpoint"; jobId: number; segment: WireSegment }
  | {
      type: "done"; jobId: number;
      stems: { name: string; pcm: ArrayBuffer; sampleRate: number }[];
    }
  | { type: "cancelled"; jobId: number }
  | { type: "error"; jobId: number; message: string };
