import { pitchShiftStereo, timeStretchStereo } from "./pitch";

/**
 * Full-quality pitch/tempo render worker (roadmap #9): the phase
 * vocoder render for a whole stem runs here so the UI and the fast
 * OLA preview stay responsive while it cooks; the result crossfades
 * into playback when ready. One render at a time per worker; a newer
 * request for the same stem supersedes (the client drops stale ids).
 */

export interface PitchRenderRequest {
  type: "render";
  id: number;
  pcm: ArrayBuffer;
  semitones: number;
  tempo: number;
}

export type PitchRenderEvent =
  | { type: "done"; id: number; pcm: ArrayBuffer }
  | { type: "error"; id: number; message: string };

interface WorkerScope {
  postMessage(message: PitchRenderEvent, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<PitchRenderRequest>) => void) | null;
}

const ctx = self as unknown as WorkerScope;

ctx.onmessage = (event) => {
  const req = event.data;
  if (req.type !== "render") return;
  try {
    const pcm = new Float32Array(req.pcm);
    let rendered = req.semitones === 0 ? pcm : pitchShiftStereo(pcm, req.semitones);
    if (req.tempo !== 1) rendered = timeStretchStereo(rendered, req.tempo);
    const buffer = rendered.buffer as ArrayBuffer;
    ctx.postMessage({ type: "done", id: req.id, pcm: buffer }, [buffer]);
  } catch (err) {
    ctx.postMessage({
      type: "error", id: req.id,
      message: err instanceof Error ? err.message : String(err),
    });
  }
};
