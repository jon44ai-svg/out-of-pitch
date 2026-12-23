import type { AudioModel } from "../types";
import type { ModelStore } from "../storage/modelStore";
import { deinterleave, interleave, istft, stft } from "../audio/stft";
import { SegmentedEngine } from "./engine";
import { createSession, runModel, type OrtSession } from "./ort";

/**
 * Spleeter 2-stem fp16, ported from the Grayjay fork: magnitude U-Nets,
 * input [2,1,512,1024], n_fft 4096, hop 1024 @44.1 kHz. Soft mask
 * |V|^2/(|V|^2+|A|^2); bins >= 1024 (~11 kHz) go to accompaniment.
 */
const N_FFT = 4096;
const HOP = 1024;
const FRAMES = 512;
const BINS = 1024;

class SpleeterEngine extends SegmentedEngine {
  readonly modelId: string;
  protected readonly segmentSamples = FRAMES * HOP;

  constructor(
    modelId: string,
    private readonly vocalsSession: OrtSession,
    private readonly accompSession: OrtSession,
  ) {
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
    const vocalMag = await runModel(this.vocalsSession, magnitude, dims);
    const accompMag = await runModel(this.accompSession, magnitude, dims);
    if (vocalMag.length < magnitude.length || accompMag.length < magnitude.length) {
      throw new Error("Spleeter model returned unexpected output size.");
    }
    const vocalChannels: Float32Array[] = [];
    const accompChannels: Float32Array[] = [];
    for (let ch = 0; ch < 2; ch++) {
      const vocalSpec: Float32Array[] = [];
      const accompSpec: Float32Array[] = [];
      for (let frame = 0; frame < FRAMES; frame++) {
        const spec = specs[ch][frame];
        const vSpec = new Float32Array((N_FFT / 2 + 1) * 2);
        const aSpec = new Float32Array((N_FFT / 2 + 1) * 2);
        for (let bin = 0; bin <= N_FFT / 2; bin++) {
          const re = spec[bin * 2];
          const im = spec[bin * 2 + 1];
          let mask = 0;
          if (bin < BINS) {
            const v = vocalMag[(ch * FRAMES + frame) * BINS + bin];
            const a = accompMag[(ch * FRAMES + frame) * BINS + bin];
            mask = (v * v) / (v * v + a * a + 1e-10);
          }
          vSpec[bin * 2] = re * mask;
          vSpec[bin * 2 + 1] = im * mask;
          aSpec[bin * 2] = re * (1 - mask);
          aSpec[bin * 2 + 1] = im * (1 - mask);
        }
        vocalSpec.push(vSpec);
        accompSpec.push(aSpec);
      }
      vocalChannels.push(istft(vocalSpec, N_FFT, HOP, this.segmentSamples));
      accompChannels.push(istft(accompSpec, N_FFT, HOP, this.segmentSamples));
    }
    return new Map([
      ["vocals", interleave(vocalChannels[0], vocalChannels[1], frames)],
      ["accompaniment", interleave(accompChannels[0], accompChannels[1], frames)],
    ]);
  }

  async dispose(): Promise<void> {
    await this.vocalsSession.release().catch(() => undefined);
    await this.accompSession.release().catch(() => undefined);
  }
}

export async function createSpleeterEngine(model: AudioModel, store: ModelStore): Promise<SpleeterEngine> {
  const vocals = model.files.find((f) => f.name.includes("vocals"));
  const accomp = model.files.find((f) => f.name.includes("accompaniment"));
  if (!vocals || !accomp) throw new Error(`${model.name}: needs vocals + accompaniment files.`);
  const vocalsBytes = await store.readFile(model.id, vocals.name);
  const accompBytes = await store.readFile(model.id, accomp.name);
  if (!vocalsBytes || !accompBytes) throw new Error(`${model.name} is not downloaded yet.`);
  return new SpleeterEngine(model.id, await createSession(vocalsBytes), await createSession(accompBytes));
}
