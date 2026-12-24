import { floatToPcm16 } from "../src/audio/pcm16";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioModel } from "../src/types";
import type { ModelStore } from "../src/storage/modelStore";
import type { SegmentCheckpoint } from "../src/storage/checkpoint";

/** Roadmap #1: worker-thread separation transport, fake-worker tested. */
vi.mock("../src/engines/registry", () => ({
  ENGINE_FACTORIES: {
    spleeter: async () => ({
      modelId: "m1",
      separate: async (pcm: Float32Array) => [{ name: "vocals", pcm16: floatToPcm16(pcm), sampleRate: 44100 }],
      dispose: async () => undefined,
    }),
  },
  isRunnable: (k?: string) => k === "spleeter",
}));

import {
  createSeparationEngine, resetWorkerHostForTests, type WorkerLike,
} from "../src/engines/worker-client";
import { segmentToWire, wireToSegment, type WorkerEvent, type WorkerRequest } from "../src/engines/worker-protocol";

const model: AudioModel = {
  id: "m1", name: "Spleeter", task: "separation", description: "",
  runtime: "browser", license: "MIT", homepage: "", engine: "spleeter",
  stems: ["vocals"],
  files: [{ name: "vocals.fp16.onnx", url: "u", sizeBytes: 4 }],
};

const persistentStore = {
  persistent: true,
  readFile: async () => new ArrayBuffer(4),
} as unknown as ModelStore;

const caps = {
  webgpu: true, wasmThreads: 1, crossOriginIsolated: false, opfs: true,
  cores: 8, providers: ["webgpu", "wasm"], summary: "fake",
};

class FakeWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  sent: { msg: WorkerRequest; transfer?: Transferable[] }[] = [];
  terminated = false;
  onSeparate: ((w: FakeWorker, req: Extract<WorkerRequest, { type: "separate" }>) => void) | null = null;
  onCancel: ((w: FakeWorker, jobId: number) => void) | null = null;

  constructor(autoReady = true) {
    if (autoReady) queueMicrotask(() => this.emit({ type: "ready", capabilities: caps }));
  }
  emit(event: WorkerEvent): void {
    this.onmessage?.({ data: event });
  }
  postMessage(msg: WorkerRequest, transfer?: Transferable[]): void {
    this.sent.push({ msg, transfer });
    if (msg.type === "separate") this.onSeparate?.(this, msg);
    if (msg.type === "cancel") this.onCancel?.(this, msg.jobId);
  }
  terminate(): void {
    this.terminated = true;
  }
}

afterEach(() => resetWorkerHostForTests());

function pcm(values: number[]): Float32Array {
  return new Float32Array(values);
}

describe("worker segment wire format", () => {
  it("round-trips a checkpoint segment byte-identically", () => {
    const seg: SegmentCheckpoint = {
      segmentIndex: 2, segmentCount: 5, startFrame: -100,
      weights: pcm([0.5, 1, 0.25]),
      stems: [{ name: "vocals", pcm: pcm([0.1, -0.2, 0.3, -0.4]) }],
    };
    const { wire, transfer } = segmentToWire(seg);
    expect(transfer).toHaveLength(2);
    const back = wireToSegment(wire);
    expect(back.segmentIndex).toBe(2);
    expect(back.startFrame).toBe(-100);
    expect([...back.weights]).toEqual([0.5, 1, 0.25]);
    expect([...back.stems[0].pcm]).toEqual([...pcm([0.1, -0.2, 0.3, -0.4])]);
  });
});

describe("worker separation client", () => {
  it("runs a job: phase/progress/checkpoint-ack/done, source PCM untouched", async () => {
    const fake = new FakeWorker();
    const phases: string[] = [];
    const progress: [number, number | undefined][] = [];
    const checkpoints: number[] = [];
    fake.onSeparate = (w, req) => {
      // A stale-job event must be ignored.
      w.emit({ type: "progress", jobId: req.jobId + 99, fraction: 0.99 });
      w.emit({ type: "phase", jobId: req.jobId, phase: "loading" });
      w.emit({ type: "phase", jobId: req.jobId, phase: "separating" });
      const seg: SegmentCheckpoint = {
        segmentIndex: 0, segmentCount: 2, startFrame: 0,
        weights: pcm([1, 1]), stems: [{ name: "vocals", pcm: pcm([0.5, 0.5]) }],
      };
      const { wire } = segmentToWire(seg);
      w.emit({ type: "checkpoint", jobId: req.jobId, segment: wire });
      w.emit({ type: "progress", jobId: req.jobId, fraction: 0.5, segmentIndex: 1, segmentCount: 2 });
      setTimeout(() => {
        w.emit({
          type: "done", jobId: req.jobId,
          stems: [{ name: "vocals", pcm: floatToPcm16(pcm([0.25, -0.25])).buffer as ArrayBuffer, sampleRate: 44100 }],
        });
      });
    };
    const engine = await createSeparationEngine(model, persistentStore, {
      workerFactory: () => fake,
    });
    expect(engine.transport).toBe("worker");
    expect(engine.workerCapabilities?.providers).toEqual(["webgpu", "wasm"]);
    const source = pcm([0.1, 0.2, 0.3, 0.4]);
    const stems = await engine.separate(source, 44100,
      (fraction, detail) => progress.push([fraction, detail?.segmentIndex]),
      undefined,
      {
        heaviness: "eco",
        onPhase: (p) => phases.push(p),
        onCheckpoint: async (seg) => { checkpoints.push(seg.segmentIndex); },
      });
    expect(phases).toEqual(["loading", "separating"]);
    expect(progress).toEqual([[0.5, 1]]);
    expect(checkpoints).toEqual([0]);
    expect(fake.sent.some((s) => s.msg.type === "checkpoint-ack")).toBe(true);
    expect(stems[0].name).toBe("vocals");
    expect([...stems[0].pcm16]).toEqual([...floatToPcm16(pcm([0.25, -0.25]))]);
    // Main-thread source copy is intact (player keeps working) and the
    // transferred buffer was a copy, not the original.
    expect([...source]).toEqual([...pcm([0.1, 0.2, 0.3, 0.4])]);
    const req = fake.sent.find((s) => s.msg.type === "separate")!;
    expect(req.transfer).toContain((req.msg as Extract<WorkerRequest, { type: "separate" }>).pcm);
    expect((req.msg as Extract<WorkerRequest, { type: "separate" }>).pcm).not.toBe(source.buffer);
    // OPFS-persistent store: no model bytes posted.
    expect((req.msg as Extract<WorkerRequest, { type: "separate" }>).modelBytes).toBeUndefined();
  });

  it("posts model bytes only when OPFS is unavailable", async () => {
    const fake = new FakeWorker();
    fake.onSeparate = (w, req) => w.emit({ type: "done", jobId: req.jobId, stems: [] });
    const memoryStore = {
      persistent: false,
      readFile: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    } as unknown as ModelStore;
    const engine = await createSeparationEngine(model, memoryStore, { workerFactory: () => fake });
    await engine.separate(pcm([0, 0]), 44100, () => undefined);
    const req = fake.sent.find((s) => s.msg.type === "separate")!.msg as Extract<WorkerRequest, { type: "separate" }>;
    expect(req.modelBytes?.["vocals.fp16.onnx"]?.byteLength).toBe(4);
  });

  it("soft cancel: abort posts cancel, worker cancelled rejects as cancelled", async () => {
    const fake = new FakeWorker();
    fake.onCancel = (w, jobId) => w.emit({ type: "cancelled", jobId });
    const engine = await createSeparationEngine(model, persistentStore, { workerFactory: () => fake });
    const abort = new AbortController();
    const run = engine.separate(pcm([0, 0]), 44100, () => undefined, abort.signal);
    abort.abort();
    await expect(run).rejects.toThrow("Separation cancelled.");
    expect(fake.sent.some((s) => s.msg.type === "cancel")).toBe(true);
    expect(fake.terminated).toBe(false);
  });

  it("hard cancel: unresponsive worker is terminated and respawned next job", async () => {
    const fakes: FakeWorker[] = [];
    const factory = () => {
      const f = new FakeWorker();
      fakes.push(f);
      return f;
    };
    const engine = await createSeparationEngine(model, persistentStore, {
      workerFactory: factory, cancelGraceMs: 20,
    });
    const abort = new AbortController();
    const run = engine.separate(pcm([0, 0]), 44100, () => undefined, abort.signal);
    abort.abort(); // fake never answers the cancel
    await expect(run).rejects.toThrow("Separation cancelled.");
    expect(fakes[0].terminated).toBe(true);
    // Next engine creation respawns a fresh worker.
    const engine2 = await createSeparationEngine(model, persistentStore, { workerFactory: factory });
    expect(engine2.transport).toBe("worker");
    expect(fakes).toHaveLength(2);
  });

  it("worker error preserves the message (checkpoint/resume copy intact)", async () => {
    const fake = new FakeWorker();
    fake.onSeparate = (w, req) => w.emit({
      type: "error", jobId: req.jobId, message: "Spleeter is not downloaded yet.",
    });
    const engine = await createSeparationEngine(model, persistentStore, { workerFactory: () => fake });
    await expect(engine.separate(pcm([0, 0]), 44100, () => undefined))
      .rejects.toThrow("Spleeter is not downloaded yet.");
  });

  it("checkpoint save failure is acked back as an error", async () => {
    const fake = new FakeWorker();
    fake.onSeparate = (w, req) => {
      const seg: SegmentCheckpoint = {
        segmentIndex: 0, segmentCount: 1, startFrame: 0,
        weights: pcm([1]), stems: [{ name: "vocals", pcm: pcm([0.5]) }],
      };
      w.emit({ type: "checkpoint", jobId: req.jobId, segment: segmentToWire(seg).wire });
      queueMicrotask(() => w.emit({ type: "error", jobId: req.jobId, message: "disk full" }));
    };
    const engine = await createSeparationEngine(model, persistentStore, { workerFactory: () => fake });
    await expect(engine.separate(pcm([0, 0]), 44100, () => undefined, undefined, {
      onCheckpoint: async () => { throw new Error("disk full"); },
    })).rejects.toThrow("disk full");
    const ack = fake.sent.find((s) => s.msg.type === "checkpoint-ack")!.msg as
      Extract<WorkerRequest, { type: "checkpoint-ack" }>;
    expect(ack.error).toBe("disk full");
  });

  it("falls back to main thread when the worker cannot start, with reason", async () => {
    const reasons: string[] = [];
    const engine = await createSeparationEngine(model, persistentStore, {
      workerFactory: () => { throw new Error("Workers blocked"); },
      onFallback: (r) => reasons.push(r),
    });
    expect(engine.transport).toBe("main");
    expect(reasons).toEqual(["Workers blocked"]);
    const stems = await engine.separate(pcm([0.5, 0.5]), 44100, () => undefined);
    expect(stems[0].name).toBe("vocals");
  });

  it("falls back when the ready handshake times out", async () => {
    const reasons: string[] = [];
    const engine = await createSeparationEngine(model, persistentStore, {
      workerFactory: () => new FakeWorker(false),
      readyTimeoutMs: 20,
      onFallback: (r) => reasons.push(r),
    });
    expect(engine.transport).toBe("main");
    expect(reasons[0]).toContain("did not become ready");
  });
});
