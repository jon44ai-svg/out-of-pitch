import { pitchShiftStereo, timeStretchStereo } from "./pitch";
import type { PitchRenderEvent, PitchRenderRequest } from "./pitch-worker";

/**
 * Main-thread client for the pitch render worker. Falls back to a
 * deferred main-thread render when Workers are unavailable (the fast
 * OLA preview covers playback either way; fallback is logged by the
 * caller via `transport`). Requests are keyed by stem: a newer request
 * for the same stem makes the older result stale and it is dropped.
 */

export interface PitchWorkerLike {
  postMessage(message: PitchRenderRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: { data: PitchRenderEvent }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
}

export class PitchRenderClient {
  readonly transport: "worker" | "main";
  private worker: PitchWorkerLike | null = null;
  private nextId = 1;
  private latestByStem = new Map<string, number>();
  private pending = new Map<number, {
    stemName: string;
    resolve: (pcm: Float32Array | null) => void;
  }>();

  constructor(factory?: () => PitchWorkerLike) {
    try {
      this.worker = factory ? factory() : defaultFactory();
      this.worker.onmessage = (event) => this.onEvent(event.data);
      this.worker.onerror = () => this.failAll();
      this.transport = "worker";
    } catch {
      this.worker = null;
      this.transport = "main";
    }
  }

  /**
   * Render a full stem. Resolves null when superseded by a newer
   * request for the same stem (stale pitch) or on worker failure —
   * caller keeps the fast preview and says so.
   */
  render(stemName: string, pcm: Float32Array, semitones: number, tempo: number): Promise<Float32Array | null> {
    const id = this.nextId++;
    this.latestByStem.set(stemName, id);
    if (!this.worker) {
      return new Promise((resolve) => {
        setTimeout(() => {
          if (this.latestByStem.get(stemName) !== id) { resolve(null); return; }
          let rendered = semitones === 0 ? pcm.slice() : pitchShiftStereo(pcm, semitones);
          if (tempo !== 1) rendered = timeStretchStereo(rendered, tempo);
          resolve(rendered);
        }, 0);
      });
    }
    return new Promise((resolve) => {
      this.pending.set(id, { stemName, resolve });
      // Copy: the caller keeps its stem PCM; transfer the copy.
      const copy = pcm.slice();
      this.worker!.postMessage(
        { type: "render", id, pcm: copy.buffer as ArrayBuffer, semitones, tempo },
        [copy.buffer as ArrayBuffer],
      );
    });
  }

  private onEvent(event: PitchRenderEvent): void {
    const entry = this.pending.get(event.id);
    if (!entry) return;
    this.pending.delete(event.id);
    if (event.type === "error" || this.latestByStem.get(entry.stemName) !== event.id) {
      entry.resolve(null);
      return;
    }
    entry.resolve(new Float32Array(event.pcm));
  }

  private failAll(): void {
    for (const entry of this.pending.values()) entry.resolve(null);
    this.pending.clear();
    this.worker = null;
  }
}

function defaultFactory(): PitchWorkerLike {
  if (typeof Worker === "undefined") throw new Error("Web Workers unavailable");
  return new Worker(
    new URL("./pitch-worker.ts", import.meta.url),
    { type: "module" },
  ) as unknown as PitchWorkerLike;
}
