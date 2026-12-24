import type { AudioModel } from "../types";
import { deinterleave, interleave, istft, stft } from "../audio/stft";
import { SegmentedEngine, type ModelFileReader } from "./engine";
import { createSession, runModel, type OrtSession } from "./ort";

/**
 * MDX-Net complex-spectrogram models (UVR zoo), hop 1024 @44.1 kHz.
 * Primary stem = model output x compensate; residual = mix - primary
 * (everything above dim_f bins, the model's frequency ceiling, stays
 * in the residual). Parameterised per catalog model id (roadmap #8):
 *
 * - uvr-mdx-net-voc-ft:    n_fft 7680, [1,4,3072,256], comp 1.021,
 *   primary vocals (~17.6 kHz ceiling).
 * - voc-ft-4x:             n_fft 7680, [1,4,2048,512], comp 1.021,
 *   primary vocals (~11.8 kHz ceiling; Dichroic/KTibow, MIT, 9 MB).
 * - uvr-mdx-net-inst-hq-3: n_fft 6144, [1,4,3072,256], comp 1.022,
 *   primary accompaniment (instrumental-first, full band), residual
 *   vocals. Verified 2026-12-24: 66,759,214 B, sha256 317554b0...,
 *   real-graph smoke finite.
 * - kim-vocal-2:           n_fft 7680, [1,4,3072,256], comp 1.009,
 *   primary vocals (clean a-cappella). Verified 2026-12-24:
 *   66,759,214 B, sha256 ce74ef3b..., smoke finite.
 * - uvr-mdxnet-kara-2:     n_fft 5120, [1,4,2048,256], comp 1.065,
 *   primary backing-vocals, residual lead-vocals (karaoke split of an
 *   isolated vocal stem; on a full mix the backing stem also carries
 *   the instruments). Verified 2026-12-24: 52,786,726 B,
 *   sha256 bf32e151..., smoke finite.
 * Params cross-checked vs UVR/audio-separator model data + BVX/musetric
 * model cards 2026-12-24. Licenses: UVR-team models MIT-with-credit;
 * Kim_Vocal_2 / KARA_2 no per-file license stated -- download-on-demand
 * only, credit shown in catalog, never bundled.
 */
const HOP = 1024;

export interface MdxParams {
  nFft: number; dimF: number; dimT: number; compensate: number;
  primaryStem: string; residualStem: string;
}
export const MDX_PARAMS: Record<string, MdxParams> = {
  "voc-ft-4x": { nFft: 7680, dimF: 2048, dimT: 512, compensate: 1.021,
    primaryStem: "vocals", residualStem: "accompaniment" },
  "uvr-mdx-net-inst-hq-3": { nFft: 6144, dimF: 3072, dimT: 256, compensate: 1.022,
    primaryStem: "accompaniment", residualStem: "vocals" },
  "kim-vocal-2": { nFft: 7680, dimF: 3072, dimT: 256, compensate: 1.009,
    primaryStem: "vocals", residualStem: "accompaniment" },
  "uvr-mdxnet-kara-2": { nFft: 5120, dimF: 2048, dimT: 256, compensate: 1.065,
    primaryStem: "backing-vocals", residualStem: "lead-vocals" },
};
export const DEFAULT_MDX_PARAMS: MdxParams = {
  nFft: 7680, dimF: 3072, dimT: 256, compensate: 1.021,
  primaryStem: "vocals", residualStem: "accompaniment",
};
export function mdxParamsFor(modelId: string): MdxParams {
  return MDX_PARAMS[modelId] ?? DEFAULT_MDX_PARAMS;
}

class MdxEngine extends SegmentedEngine {
  readonly modelId: string;
  protected readonly segmentSamples: number;
  private readonly params: MdxParams;

  constructor(modelId: string, private readonly session: OrtSession) {
    super();
    this.modelId = modelId;
    this.params = mdxParamsFor(modelId);
    this.segmentSamples = this.params.dimT * HOP;
  }

  protected async separateSegment(segment: Float32Array): Promise<Map<string, Float32Array>> {
    const { nFft, dimF, dimT, compensate } = this.params;
    const frames = segment.length / 2;
    const paddedLength = (dimT - 1) * HOP + nFft;
    const channels = deinterleave(segment, paddedLength);
    const specs = channels.map((ch) => stft(ch, nFft, HOP));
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
    const primaryChannels: Float32Array[] = [];
    const residualChannels: Float32Array[] = [];
    for (let ch = 0; ch < 2; ch++) {
      const primarySpec: Float32Array[] = [];
      const residualSpec: Float32Array[] = [];
      for (let frame = 0; frame < dimT; frame++) {
        const spec = specs[ch][frame];
        const pSpec = new Float32Array((nFft / 2 + 1) * 2);
        const rSpec = new Float32Array((nFft / 2 + 1) * 2);
        for (let bin = 0; bin <= nFft / 2; bin++) {
          const mixRe = spec ? spec[bin * 2] : 0;
          const mixIm = spec ? spec[bin * 2 + 1] : 0;
          let priRe = 0;
          let priIm = 0;
          if (bin < dimF) {
            priRe = output[((ch * 2) * dimF + bin) * dimT + frame] * compensate;
            priIm = output[((ch * 2 + 1) * dimF + bin) * dimT + frame] * compensate;
          }
          pSpec[bin * 2] = priRe;
          pSpec[bin * 2 + 1] = priIm;
          rSpec[bin * 2] = mixRe - priRe;
          rSpec[bin * 2 + 1] = mixIm - priIm;
        }
        primarySpec.push(pSpec);
        residualSpec.push(rSpec);
      }
      primaryChannels.push(istft(primarySpec, nFft, HOP, this.segmentSamples));
      residualChannels.push(istft(residualSpec, nFft, HOP, this.segmentSamples));
    }
    // Residual first when it is the headline stem (lead vocals, vocals
    // from an instrumental-first model) so mixer order reads naturally.
    const primary = interleave(primaryChannels[0], primaryChannels[1], frames);
    const residual = interleave(residualChannels[0], residualChannels[1], frames);
    return this.params.residualStem === "accompaniment"
      ? new Map([[this.params.primaryStem, primary], [this.params.residualStem, residual]])
      : new Map([[this.params.residualStem, residual], [this.params.primaryStem, primary]]);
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
