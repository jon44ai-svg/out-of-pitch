import type { AudioModel } from "../types";
import type { ModelStore } from "../storage/modelStore";
import { deinterleave, interleave, istft, stft } from "../audio/stft";
import { SegmentedEngine } from "./engine";
import { createSession, runModel, type OrtSession } from "./ort";

/**
 * Spleeter fp16 magnitude U-Nets, ported from the Grayjay fork: input
 * [2,1,512,1024], n_fft 4096, hop 1024 @44.1 kHz, one ONNX file per stem.
 * Works for any stem count (2-stem vocals/accompaniment, 4-stem
 * vocals/drums/bass/other — bug #3): soft ratio mask across ALL stems,
 * mask_i = (e_i^2 + 1e-10/N) / (sum e^2 + 1e-10). Bins >= 1024 (~11 kHz)
 * use Spleeter's "average" band extension (per-frame mean mask), so the
 * masks sum to 1 at every bin and the stems reconstruct the mix.
 */
const N_FFT = 4096;
const HOP = 1024;
const FRAMES = 512;
const BINS = 1024;

interface StemSession {
  name: string;
  session: OrtSession;
}

class SpleeterEngine extends SegmentedEngine {
  readonly modelId: string;
  protected readonly segmentSamples = FRAMES * HOP;

  constructor(modelId: string, private readonly stems: StemSession[]) {
    super();
    this.modelId = modelId;
  }

  protected async separateSegment(segment: Float32Array): Promise<Map<string, Float32Array>> {
    const frames = segment.length / 2;
    const paddedLength = (FRAMES - 1) * HOP + N_FFT;
    const channels = deinterleave(segment, paddedLength);
    const specs = channels.map((ch) => stft(ch, N_FFT, HOP));
    const magnitude = new Float32Array(2 * FRAMES * BINS);
    for (let ch = 0; ch < 2; ch++) {
      for (let frame = 0; frame < FRAMES; frame++) {
        const spec = specs[ch][frame];
        for (let bin = 0; bin < BINS; bin++) {
          const re = spec[bin * 2];
          const im = spec[bin * 2 + 1];
          magnitude[(ch * FRAMES + frame) * BINS + bin] = Math.sqrt(re * re + im * im);
        }
      }
    }
    const dims = [2, 1, FRAMES, BINS];
    const estimates: Float32Array[] = [];
    for (const stem of this.stems) {
      const estimate = await runModel(stem.session, magnitude, dims);
      if (estimate.length < magnitude.length) {
        throw new Error(`Spleeter model returned unexpected output size for ${stem.name}.`);
      }
      estimates.push(estimate);
    }
    const stemCount = estimates.length;
    // Per-stem mean mask per (channel, frame) for the >11 kHz extension.
    const meanMask = estimates.map(() => new Float32Array(2 * FRAMES));
    const masks = estimates.map(() => new Float32Array(magnitude.length));
    for (let i = 0; i < magnitude.length; i++) {
      let denom = 1e-10;
      for (const estimate of estimates) denom += estimate[i] * estimate[i];
      for (let s = 0; s < stemCount; s++) {
        const e = estimates[s][i];
        masks[s][i] = (e * e + 1e-10 / stemCount) / denom;
      }
    }
    for (let s = 0; s < stemCount; s++) {
      for (let cf = 0; cf < 2 * FRAMES; cf++) {
        let sum = 0;
        for (let bin = 0; bin < BINS; bin++) sum += masks[s][cf * BINS + bin];
        meanMask[s][cf] = sum / BINS;
      }
    }

    const result = new Map<string, Float32Array>();
    for (let s = 0; s < stemCount; s++) {
      const stemChannels: Float32Array[] = [];
      for (let ch = 0; ch < 2; ch++) {
        const stemSpec: Float32Array[] = [];
        for (let frame = 0; frame < FRAMES; frame++) {
          const spec = specs[ch][frame];
          const outSpec = new Float32Array((N_FFT / 2 + 1) * 2);
          for (let bin = 0; bin <= N_FFT / 2; bin++) {
            const mask = bin < BINS
              ? masks[s][(ch * FRAMES + frame) * BINS + bin]
              : meanMask[s][ch * FRAMES + frame];
            outSpec[bin * 2] = spec[bin * 2] * mask;
            outSpec[bin * 2 + 1] = spec[bin * 2 + 1] * mask;
          }
          stemSpec.push(outSpec);
        }
        stemChannels.push(istft(stemSpec, N_FFT, HOP, this.segmentSamples));
      }
      result.set(this.stems[s].name, interleave(stemChannels[0], stemChannels[1], frames));
    }
    return result;
  }

  async dispose(): Promise<void> {
    for (const stem of this.stems) await stem.session.release().catch(() => undefined);
  }
}

export async function createSpleeterEngine(model: AudioModel, store: ModelStore): Promise<SpleeterEngine> {
  // Stem names come from the catalog `stems` column; each stem's file is
  // named after it (vocals.fp16.onnx, drums.fp16.onnx, …). Fall back to
  // deriving stem names from file names for imported catalogs.
  const stemNames = model.stems?.length
    ? model.stems
    : model.files.map((f) => f.name.split(".")[0]);
  if (stemNames.length < 2) throw new Error(`${model.name}: Spleeter needs at least 2 stem files.`);
  const stems: StemSession[] = [];
  for (const name of stemNames) {
    const file = model.files.find((f) => f.name.toLowerCase().startsWith(name.toLowerCase()));
    if (!file) throw new Error(`${model.name}: no model file for stem "${name}".`);
    const bytes = await store.readFile(model.id, file.name);
    if (!bytes) throw new Error(`${model.name} is not downloaded yet.`);
    stems.push({ name, session: await createSession(bytes) });
  }
  return new SpleeterEngine(model.id, stems);
}
