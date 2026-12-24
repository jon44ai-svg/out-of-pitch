import { ENGINE_FACTORIES } from "./registry";
import { configureOrtThreads, onProviderInfo } from "./ort";
import { currentCapabilities } from "../runtime/capabilities";
import { readModelFileOpfs } from "../storage/modelStore";
import { perfFor, type SeparationEngine } from "./engine";
import {
  segmentToWire, wireToSegment,
  type WorkerEvent, type WorkerRequest,
} from "./worker-protocol";

/**
 * Separation worker (roadmap #1): runs the unchanged Spleeter/MDX/SCNet
 * engines + ONNX Runtime off the main thread so the UI/player stay
 * responsive during separation. One job at a time (matches the App
 * re-entry guard and the ORT serialized queue). The worker stays alive
 * across jobs (ORT module/shaders warm); sessions are created and
 * released per job, same as the main-thread path.
 */

interface WorkerScope {
  postMessage(message: WorkerEvent, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
}
const ctx = self as unknown as WorkerScope;

let activeJobId: number | null = null;
let abort: AbortController | null = null;
let engine: SeparationEngine | null = null;
let checkpointWaiter: {
  jobId: number;
  segmentIndex: number;
  resolve: () => void;
  reject: (err: Error) => void;
} | null = null;

function post(event: WorkerEvent, transfer?: ArrayBuffer[]): void {
  ctx.postMessage(event, transfer);
}

async function runJob(req: Extract<WorkerRequest, { type: "separate" }>): Promise<void> {
  const { jobId, model } = req;
  abort = new AbortController();
  const signal = abort.signal;
  try {
    const factory = model.engine ? ENGINE_FACTORIES[model.engine] : undefined;
    if (!factory) throw new Error(`${model.name}: no engine for "${model.engine ?? ""}".`);
    configureOrtThreads(perfFor({ heaviness: req.heaviness, perf: req.perf }).threads);
    const store = req.modelBytes
      ? { readFile: async (_id: string, name: string) => req.modelBytes?.[name] ?? null }
      : { readFile: readModelFileOpfs };
    onProviderInfo((info) => post({ type: "provider", jobId, info }));
    post({ type: "phase", jobId, phase: "loading" });
    engine = await factory(model, store);
    post({ type: "phase", jobId, phase: "separating" });
    const stems = await engine.separate(
      new Float32Array(req.pcm),
      req.sampleRate,
      (fraction, detail) => post({
        type: "progress", jobId, fraction,
        segmentIndex: detail?.segmentIndex, segmentCount: detail?.segmentCount,
      }),
      signal,
      {
        heaviness: req.heaviness,
        perf: req.perf,
        resumeSegments: req.resumeSegments?.map(wireToSegment),
        // Checkpoint backpressure: the engine awaits this, and we await the
        // main thread's OPFS save ack — same semantics as the main-thread
        // path, and the worker can't race ahead piling up segment buffers.
        onCheckpoint: async (segment) => {
          const { wire, transfer } = segmentToWire(segment);
          const acked = new Promise<void>((resolve, reject) => {
            checkpointWaiter = { jobId, segmentIndex: segment.segmentIndex, resolve, reject };
          });
          post({ type: "checkpoint", jobId, segment: wire }, transfer);
          await acked;
        },
      },
    );
    const transfer: ArrayBuffer[] = [];
    const wireStems = stems.map((stem) => {
      const buf = stem.pcm16.byteOffset === 0 && stem.pcm16.byteLength === stem.pcm16.buffer.byteLength
        ? (stem.pcm16.buffer as ArrayBuffer)
        : (stem.pcm16.slice().buffer as ArrayBuffer);
      transfer.push(buf);
      return { name: stem.name, pcm: buf, sampleRate: stem.sampleRate };
    });
    post({ type: "done", jobId, stems: wireStems }, transfer);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (signal.aborted || message.includes("cancelled")) {
      post({ type: "cancelled", jobId });
    } else {
      post({ type: "error", jobId, message });
    }
  } finally {
    onProviderInfo(null);
    checkpointWaiter = null;
    await engine?.dispose().catch(() => undefined);
    engine = null;
    abort = null;
    activeJobId = null;
  }
}

ctx.onmessage = (event) => {
  const req = event.data;
  switch (req.type) {
    case "separate":
      if (activeJobId !== null) {
        post({ type: "error", jobId: req.jobId, message: "Separation worker is already running a job." });
        return;
      }
      activeJobId = req.jobId;
      void runJob(req);
      break;
    case "cancel":
      if (req.jobId === activeJobId) {
        abort?.abort();
        // Unblock a checkpoint-ack wait so the engine sees the abort now,
        // not after the save finishes.
        checkpointWaiter?.reject(new Error("Separation cancelled."));
        checkpointWaiter = null;
      }
      break;
    case "checkpoint-ack":
      if (checkpointWaiter && req.jobId === checkpointWaiter.jobId &&
          req.segmentIndex === checkpointWaiter.segmentIndex) {
        const waiter = checkpointWaiter;
        checkpointWaiter = null;
        if (req.error) waiter.reject(new Error(req.error));
        else waiter.resolve();
      }
      break;
    case "dispose":
      // Sessions are released per job; the worker itself stays warm.
      break;
  }
};

post({ type: "ready", capabilities: currentCapabilities() });
