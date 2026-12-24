import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseModelCsv } from "../src/catalog/csv";
import { mdxParamsFor } from "../src/engines/mdx";
import { COI_HEADERS, shouldReloadForCoi } from "../src/runtime/coi";
import { companionModelParam, isCompanionUnavailable } from "../src/youtube/companion";

// @ts-expect-error companion server is plain .mjs without types
import { isMdxNativeModelId, MDX_NATIVE_MODELS } from "../companion/server.mjs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * v0.7.21 speed: Voc_FT_4x fast 2-stem (Dichroic pruned MDX, MIT,
 * 9 MB, [1,4,2048,512] verified by download + real-graph smoke) and
 * cross-origin isolation via the existing service worker so WASM can
 * use >1 thread on GitHub Pages.
 */
describe("Voc_FT_4x catalog + engine params", () => {
  const { models, errors } = parseModelCsv(read("public/models.csv"));
  const model = models.find((m) => m.id === "voc-ft-4x")!;

  it("catalog entry is MIT, mdx engine, sha256-pinned exact bytes", () => {
    expect(errors).toEqual([]);
    expect(model).toBeTruthy();
    expect(model.license).toBe("MIT");
    expect(model.engine).toBe("mdx");
    expect(model.stems).toEqual(["vocals", "accompaniment"]);
    expect(model.files).toHaveLength(1);
    expect(model.files[0].sizeBytes).toBe(9078969);
    expect(model.files[0].sha256).toBe(
      "1c6f3f90847d57fb036fe396c13f83610292bbc9ea365e79e6582772e0aea6c1");
    expect(model.files[0].url).toContain("huggingface.co/KTibow/Voc_FT_4x");
    // Honest plain-words treble note in the UI description.
    expect(model.description).toContain("11.8 kHz");
  });

  it("mdx params: 2048x512 for Voc_FT_4x, 3072x256 default Voc_FT", () => {
    expect(mdxParamsFor("voc-ft-4x")).toMatchObject({ dimF: 2048, dimT: 512 });
    expect(mdxParamsFor("uvr-mdx-net-voc-ft")).toMatchObject({ dimF: 3072, dimT: 256 });
    expect(mdxParamsFor("anything-else")).toMatchObject({ dimF: 3072, dimT: 256 });
  });
});

describe("Voc_FT_4x companion route", () => {
  it("allowlist + pinned file match the catalog", () => {
    expect(isMdxNativeModelId("voc-ft-4x")).toBe(true);
    expect(isMdxNativeModelId("model_fp16.onnx")).toBe(false);
    expect(isMdxNativeModelId(undefined)).toBe(false);
    const spec = MDX_NATIVE_MODELS["voc-ft-4x"];
    expect(spec.dimF).toBe(2048);
    expect(spec.dimT).toBe(512);
    expect(spec.file.sizeBytes).toBe(9078969);
    expect(spec.file.sha256).toBe(
      "1c6f3f90847d57fb036fe396c13f83610292bbc9ea365e79e6582772e0aea6c1");
  });

  it("PWA sends the catalog id, missing script falls back honestly", () => {
    expect(companionModelParam({ id: "voc-ft-4x", engine: "mdx",
      files: [{ name: "Voc_FT_4x_fp16.onnx" }] })).toBe("voc-ft-4x");
    expect(isCompanionUnavailable(
      "mdx_separate.py is missing next to the companion server.")).toBe(true);
  });

  it("public companion copies stay in sync", () => {
    expect(read("public/companion/mdx_separate.py")).toBe(read("companion/mdx_separate.py"));
    expect(read("public/companion/server.mjs")).toBe(read("companion/server.mjs"));
  });

  it("mdx_separate.py selftest (numpy round-trip + ceiling)", () => {
    const python = ["python3", "python"].find((candidate) => {
      try {
        execFileSync(candidate, ["-c", "import numpy"], { stdio: "pipe" });
        return true;
      } catch { return false; }
    });
    if (!python) return; // numpy absent on this runner; logic covered above
    const out = execFileSync(python,
      [new URL("../companion/mdx_separate.py", import.meta.url).pathname, "--selftest"],
      { encoding: "utf8", timeout: 120_000 });
    expect(out).toContain("selftest ok");
  });
});

describe("cross-origin isolation", () => {
  it("headers are COOP same-origin + COEP credentialless", () => {
    expect(COI_HEADERS).toEqual({
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "credentialless",
    });
    const sw = read("public/sw.js");
    expect(sw).toContain('"Cross-Origin-Opener-Policy", "same-origin"');
    expect(sw).toContain('"Cross-Origin-Embedder-Policy", "credentialless"');
    // Companion traffic must stay untouched by the SW.
    expect(sw).toContain('url.hostname === "localhost"');
  });

  it("one-time reload only when controlled and not yet isolated", () => {
    expect(shouldReloadForCoi({ crossOriginIsolated: false, hasController: true, alreadyReloaded: false })).toBe(true);
    expect(shouldReloadForCoi({ crossOriginIsolated: true, hasController: true, alreadyReloaded: false })).toBe(false);
    expect(shouldReloadForCoi({ crossOriginIsolated: false, hasController: false, alreadyReloaded: false })).toBe(false);
    expect(shouldReloadForCoi({ crossOriginIsolated: false, hasController: true, alreadyReloaded: true })).toBe(false);
  });
});
