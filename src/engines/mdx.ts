import type { AudioModel } from "../types";
import { deinterleave, interleave, istft, stft } from "../audio/stft";
import { SegmentedEngine, type ModelFileReader } from "./engine";
import { createSession, runModel, type OrtSession } from "./ort";

/**
 * MDX-Net complex-spectrogram models, ported from the Grayjay fork:
 * n_fft 7680, hop 1024 @44.1 kHz. Vocals = model output x compensate;
 * accompaniment = mix - vocals (everything above dim_f bins, i.e. the
 * model's frequency ceiling, stays in the accompaniment).
 *
 * v0.7.21: parameterised by catalog model id. UVR Voc_FT is
 * [1,4,3072,256] (~17.6 kHz ceiling); Dichroic Voc_FT_4x (KTibow,
 * MIT, pruned/distilled Voc_FT, 9 MB fp16) is [1,4,2048,512]
 * (~11.8 kHz ceiling, verified config.json + real-graph smoke
 * 2026-12-24: fp32 in/out, finite output).
 */
const N_FFT = 7680;
const HOP = 1024;
const COMPENSATE = 1.021;

export interface MdxParams { dimF: number; dimT: number; }
export const MDX_PARAMS: Record<string, MdxParams> = {
  "voc-ft-4x": { dimF: 2048, dimT: 512 },
};
export const DEFAULT_MDX_PARAMS: MdxParams = { dimF: 3072, dimT: 256 };
export function mdxParamsFor(modelId: string): MdxParams {
  return MDX_PARAMS[modelId] ?? DEFAULT_MDX_PARAMS;
}

class MdxEngine extends SegmentedEngine {
  readonly modelId: string;
  protected readonly segmentSamples: number;
  private readonly dimF: number;
  private readonly dimT: number;

  constructor(modelId: string, private readonly session: OrtSession) {
    super();
    this.modelId = modelId;
    const params = mdxParamsFor(modelId);
    this.dimF = params.dimF;
    this.dimT = params.dimT;
    this.segmentSamples = params.dimT * HOP;
  }

  protected async separateSegment(segment: Float32Array): Promise<Map<string, Float32Array>> {
    const frames = segment.length / 2;
    const paddedLength = (this.dimT - 1) * HOP + N_FFT;
    const channels = deinterleave(segment, paddedLength);
    const specs = channels.map((ch) => stft(ch, N_FFT, HOP));
    const { dimF, dimT } = this;
    const input = new Float32Array(4 * dimF * dimT);
    for (let ch = 0; ch < 2; ch++) {
      for (let frame = 0; frame < dimT; frame++) {
        const spec = specs[ch][frame];
        if (!spec) continue;
        for (let bin = 0; bin < dimF; bin++) {
          input[((ch * 2) * dimF + bin) * dimT + frame] = spec[bin * 2];
          input[((ch * 2 + 1) * dimF + bin) * dimT + frame] = spec[bin * 2 + 1];
        }
      }
    }
    const output = await runModel(this.session, input, [1, 4, dimF, dimT]);
    if (output.length < input.length) throw new Error("MDX model returned unexpected output size.");
    const vocalChannels: Float32Array[] = [];
    const accompChannels: Float32Array[] = [];
    for (let ch = 0; ch < 2; ch++) {
      const vocalSpec: Float32Array[] = [];
      const accompSpec: Float32Array[] = [];
      for (let frame = 0; frame < dimT; frame++) {
        const spec = specs[ch][frame];
        const vSpec = new Float32Array((N_FFT / 2 + 1) * 2);
        const aSpec = new Float32Array((N_FFT / 2 + 1) * 2);
        for (let bin = 0; bin <= N_FFT / 2; bin++) {
          const mixRe = spec ? spec[bin * 2] : 0;
          const mixIm = spec ? spec[bin * 2 + 1] : 0;
          let vocRe = 0;
          let vocIm = 0;
          if (bin < dimF) {
            vocRe = output[((ch * 2) * dimF + bin) * dimT + frame] * COMPENSATE;
            vocIm = output[((ch * 2 + 1) * dimF + bin) * dimT + frame] * COMPENSATE;
          }
          vSpec[bin * 2] = vocRe;
          vSpec[bin * 2 + 1] = vocIm;
          aSpec[bin * 2] = mixRe - vocRe;
          aSpec[bin * 2 + 1] = mixIm - vocIm;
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
    await this.session.release().catch(() => undefined);
  }
}

export async function createMdxEngine(model: AudioModel, store: ModelFileReader): Promise<MdxEngine> {
  const file = model.files.find((f) => f.name.endsWith(".onnx")) ?? model.files[0];
  if (!file) throw new Error(`${model.name}: no model file in catalog.`);
  const bytes = await store.readFile(model.id, file.name);
  if (!bytes) throw new Error(`${model.name} is not downloaded yet.`);
  return new MdxEngine(model.id, await createSession(bytes));
}
