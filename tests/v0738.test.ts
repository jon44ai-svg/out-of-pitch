import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { pitchShiftStereo, timeStretchStereo } from "../src/audio/pitch";

const sr = 44100;
function stereoSine(freq: number, seconds = 2): Float32Array {
  const n = sr * seconds; const p = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { const v = 0.5 * Math.sin(2 * Math.PI * freq * i / sr); p[i * 2] = v; p[i * 2 + 1] = v; }
  return p;
}
function rms(p: Float32Array): number {
  let s = 0, c = 0;
  for (let i = sr; i < p.length / 2; i++) { s += p[i * 2] ** 2; c++; }
  return Math.sqrt(s / c);
}
function peakFreq(p: Float32Array): number {
  let best = 0, bv = 0;
  for (let f = 100; f < 2000; f += 2) {
    let re = 0, im = 0;
    for (let i = sr; i < sr + 8192; i++) { const a = 2 * Math.PI * f * i / sr; re += p[i * 2] * Math.cos(a); im -= p[i * 2] * Math.sin(a); }
    if (re * re + im * im > bv) { bv = re * re + im * im; best = f; }
  }
  return best;
}

describe("v0.7.38 pitch quality (phase-advance bug)", () => {
  it("preserves RMS at ±2/+4 st (old vocoder halved it: robotic phasiness)", () => {
    const p = stereoSine(440);
    for (const st of [2, -2, 4, -4]) expect(rms(pitchShiftStereo(p, st))).toBeGreaterThan(0.3);
  });
  it("lands on the target pitch", () => {
    expect(peakFreq(pitchShiftStereo(stereoSine(440), 2))).toBeGreaterThanOrEqual(490);
    expect(peakFreq(pitchShiftStereo(stereoSine(440), 2))).toBeLessThanOrEqual(498);
    expect(peakFreq(pitchShiftStereo(stereoSine(440), -2))).toBeGreaterThanOrEqual(388);
    expect(peakFreq(pitchShiftStereo(stereoSine(440), -2))).toBeLessThanOrEqual(396);
  });
  it("tempo stretch preserves RMS + duration", () => {
    const out = timeStretchStereo(stereoSine(440), 0.89);
    expect(rms(out)).toBeGreaterThan(0.3);
    expect(out.length / 2).toBeGreaterThan(sr * 2);
  });
});

describe("v0.7.38 scroll + model default guards", () => {
  const app = readFileSync("src/ui/app.ts", "utf8");
  it("render preserves scrollY on same-view renders", () => {
    expect(app).toContain("const scrollY = viewChanged ? 0 : window.scrollY");
    expect(app).toContain("window.scrollTo(0, scrollY)");
  });
  it("heartbeat is status-text only, never full render", () => {
    const hb = app.slice(app.indexOf("startProgressHeartbeat"), app.indexOf("endHeartbeat"));
    expect(hb).toContain("renderStatus()");
    expect(hb).not.toContain("this.render()");
  });
  it("default model is Kim Vocal 2, Voc_FT_4x gets recommendation banner", () => {
    expect(app).toContain('m.id === "kim-vocal-2"');
    expect(app).toContain("Use Kim Vocal 2");
    expect(app).toContain("fast, lower-quality model");
  });
});
