import { describe, expect, it } from "vitest";
import { deinterleave, istft, stft } from "../src/audio/stft";
import { pitchShiftStereo } from "../src/audio/pitch";
import { encodeWav } from "../src/audio/audio";
import { parseModelCsv, searchModels } from "../src/catalog/csv";
import { packScnetSegment, unpackScnetSegment, SCNET_BINS, SCNET_FRAMES, SCNET_SEGMENT_SAMPLES } from "../src/engines/scnet";

/**
 * Performance / timing tests. These measure the DSP work this repo owns
 * (STFT/iSTFT around the models, pitch shifting, catalog ops) on whatever
 * machine runs them, log a table, and assert generous budgets so CI catches
 * order-of-magnitude regressions without flaking. Model inference timing
 * and phone-vs-computer estimates live in docs/PERFORMANCE.md.
 */

function noiseStereo(seconds: number, sampleRate = 44100): Float32Array {
  const pcm = new Float32Array(Math.round(seconds * sampleRate) * 2);
  let seed = 42;
  for (let i = 0; i < pcm.length; i++) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    pcm[i] = (seed / 2147483648 - 0.5) * 0.8;
  }
  return pcm;
}

function timeMs(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

const results: Array<[string, number, string]> = [];
function record(name: string, ms: number, note: string): void {
  results.push([name, ms, note]);
}

describe("performance budgets", () => {
  it("Spleeter segment DSP (STFT+iSTFT, 11.9 s segment, no model)", () => {
    const segment = noiseStereo(524288 / 44100);
    const ms = timeMs(() => {
      const channels = deinterleave(segment, (512 - 1) * 1024 + 4096);
      for (const ch of channels) {
        const spec = stft(ch, 4096, 1024);
        istft(spec, 4096, 1024, 524288);
      }
    });
    record("Spleeter segment DSP (11.9s audio)", ms, `RTF ${(ms / 1000 / (524288 / 44100)).toFixed(3)}`);
    expect(ms).toBeLessThan(5000);
  });

  it("MDX segment DSP (STFT+iSTFT, 5.9 s segment, no model)", () => {
    const segment = noiseStereo((256 * 1024) / 44100);
    const ms = timeMs(() => {
      const channels = deinterleave(segment, (256 - 1) * 1024 + 7680);
      for (const ch of channels) {
        const spec = stft(ch, 7680, 1024);
        istft(spec, 7680, 1024, 256 * 1024);
      }
    });
    record("MDX segment DSP (5.9s audio)", ms, `RTF ${(ms / 1000 / ((256 * 1024) / 44100)).toFixed(3)}`);
    expect(ms).toBeLessThan(5000);
  });

  it("SCNet segment DSP (pack STFT + unpack iSTFT x4 stems, 11 s segment, no model)", () => {
    const segment = noiseStereo(SCNET_SEGMENT_SAMPLES / 44100);
    const out = new Float32Array(16 * SCNET_BINS * SCNET_FRAMES);
    const ms = timeMs(() => {
      packScnetSegment(segment);
      unpackScnetSegment(out);
    });
    record("SCNet segment DSP (11s audio)", ms, `RTF ${(ms / 1000 / 11).toFixed(3)}`);
    expect(ms).toBeLessThan(8000);
  });

  it("pitch shift +7 st on 10 s stereo", () => {
    const pcm = noiseStereo(10);
    const ms = timeMs(() => pitchShiftStereo(pcm, 7));
    record("Pitch shift +7st (10s stereo)", ms, `RTF ${(ms / 10000).toFixed(3)}`);
    expect(ms).toBeLessThan(10000);
  });

  it("catalog parse + search at 1000-model scale", () => {
    const header = "id,name,task,runtime,license,engine,sample_rate,stems,homepage,description,files,notes\n";
    const rows = Array.from({ length: 1000 }, (_, i) =>
      `m${i},Model ${i},separation,browser,MIT,,44100,vocals|music,,desc ${i},,`).join("\n");
    let count = 0;
    const ms = timeMs(() => {
      const { models } = parseModelCsv(header + rows);
      count = searchModels(models, "model 99", "all").length;
    });
    record("CSV parse+search (1000 models)", ms, `${count} hits`);
    expect(count).toBeGreaterThan(0);
    expect(ms).toBeLessThan(2000);
  });

  it("WAV encode 60 s stereo (export path)", async () => {
    const pcm = noiseStereo(60);
    const t0 = performance.now();
    const blob = encodeWav(pcm, 44100);
    const ms = performance.now() - t0;
    record("WAV encode (60s stereo)", ms, `${(blob.size / 1048576).toFixed(1)} MiB`);
    expect(blob.size).toBe(44 + pcm.length * 2);
    expect(ms).toBeLessThan(5000);
  });

  it("pitch shift -12..+12 sweep stays bounded (mixer worst case)", () => {
    const pcm = noiseStereo(5);
    const ms = timeMs(() => { for (const st of [-12, -7, 0, 7, 12]) pitchShiftStereo(pcm, st); });
    record("Pitch sweep x5 (5s stereo)", ms, `RTF ${(ms / 25000).toFixed(3)}`);
    expect(ms).toBeLessThan(20000);
  });

  it("prints the timing table", () => {
    console.log("\n  timing (this machine):");
    for (const [name, ms, note] of results) {
      console.log(`  ${name.padEnd(42)} ${ms.toFixed(0).padStart(6)} ms  ${note}`);
    }
    expect(results.length).toBeGreaterThanOrEqual(4);
  });
});
