import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { companionModelParam, isCompanionUnavailable } from "../src/youtube/companion";
import { formatProviderLabel } from "../src/engines/ort";

// @ts-expect-error companion server is plain .mjs without types
import { COMPANION_THREADS, companionThreadEnv, isSpleeterModelId, parseScriptMeta, SPLEETER_MODELS, spleeterThreads } from "../companion/server.mjs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/**
 * Speed bundle (v0.7.20): Jon's Spleeter 4-stem ran ~10 min/song at
 * wasmThreads=1 because the companion had no Spleeter route (501 ->
 * 1-thread local fallback) and native thread pools defaulted to 8
 * (A55 drag). Companion-native Spleeter + thread caps + actual-provider
 * logging.
 */
describe("companion-native Spleeter routing", () => {
  it("allowlist is exactly the two catalog Spleeter model ids", () => {
    expect(isSpleeterModelId("spleeter-2stems-fp16")).toBe(true);
    expect(isSpleeterModelId("spleeter-4stems-fp16")).toBe(true);
    expect(isSpleeterModelId("vocals.fp16.onnx")).toBe(false);
    expect(isSpleeterModelId("htdemucs.yaml")).toBe(false);
    expect(isSpleeterModelId(undefined)).toBe(false);
  });

  it("2-stem files are sha256/size pinned; 4-stem stems in catalog order", () => {
    const two = SPLEETER_MODELS["spleeter-2stems-fp16"];
    expect(two.stems).toEqual(["vocals", "accompaniment"]);
    for (const file of two.files) {
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(file.sizeBytes).toBeGreaterThan(19_000_000);
      expect(file.url).toContain("sherpa-onnx-spleeter-2stems-fp16");
    }
    const four = SPLEETER_MODELS["spleeter-4stems-fp16"];
    expect(four.stems).toEqual(["vocals", "drums", "bass", "other"]);
    expect(four.files.map((f: { name: string }) => f.name)).toEqual(
      ["vocals.fp16.onnx", "drums.fp16.onnx", "bass.fp16.onnx", "other.fp16.onnx"]);
  });

  it("PWA sends the model id for Spleeter, filename otherwise", () => {
    expect(companionModelParam({
      id: "spleeter-4stems-fp16", engine: "spleeter",
      files: [{ name: "vocals.fp16.onnx" }],
    })).toBe("spleeter-4stems-fp16");
    expect(companionModelParam({
      id: "spleeter-2stems-fp16", engine: "spleeter",
      files: [{ name: "vocals.fp16.onnx" }],
    })).toBe("spleeter-2stems-fp16");
    expect(companionModelParam({
      id: "scnet", engine: "scnet", files: [{ name: "scnet.int8.onnx" }],
    })).toBe("scnet.int8.onnx");
    expect(companionModelParam({ id: "htdemucs-4s", engine: "companion", files: [{ name: "htdemucs.yaml" }] }))
      .toBe("htdemucs.yaml");
  });

  it("old-companion / missing-script errors count as unavailable (local fallback)", () => {
    expect(isCompanionUnavailable(
      "Companion separation failed (501): spleeter-4stems-fp16 is not a model this companion runs")).toBe(true);
    expect(isCompanionUnavailable("spleeter_separate.py is missing next to the companion server")).toBe(true);
    expect(isCompanionUnavailable(
      "Spleeter companion separation needs Python onnxruntime+numpy: pkg install")).toBe(true);
  });

  it("public companion copy of spleeter_separate.py stays identical", () => {
    expect(read("public/companion/spleeter_separate.py")).toBe(read("companion/spleeter_separate.py"));
  });

  it("spleeter_separate.py mask + identity round-trip (numpy only)", () => {
    try {
      execFileSync("python3", ["-c", "import numpy"], { stdio: "ignore" });
    } catch {
      return; // no numpy here; DSP exercised on-device
    }
    const out = execFileSync("python3", ["companion/spleeter_separate.py", "--selftest"], {
      cwd: new URL("..", import.meta.url).pathname, encoding: "utf8", timeout: 60_000,
    });
    expect(out).toContain("selftest ok");
  }, 90_000);
});

describe("companion thread caps", () => {
  it("caps native pools at 4 via env, preserving other env", () => {
    const env = companionThreadEnv({ PATH: "/bin", OMP_NUM_THREADS: "8" });
    expect(COMPANION_THREADS).toBe(4);
    expect(env.OMP_NUM_THREADS).toBe("4");
    expect(env.MKL_NUM_THREADS).toBe("4");
    expect(env.OPENBLAS_NUM_THREADS).toBe("4");
    expect(env.PATH).toBe("/bin");
  });

  it("Spleeter threads by heaviness: eco 2 / balanced 4 / max 6", () => {
    expect(spleeterThreads("eco")).toBe(2);
    expect(spleeterThreads("balanced")).toBe(4);
    expect(spleeterThreads("max")).toBe(6);
    expect(spleeterThreads("bogus")).toBe(4);
  });

  it("SCNet companion no longer uses cpu_count threads", () => {
    const script = read("companion/scnet_separate.py");
    expect(script).not.toContain("os.cpu_count()");
    expect(script).toContain("threads = 2 if args.heaviness == \"eco\" else 4");
  });

  it("parses script meta lines, ignores junk", () => {
    expect(parseScriptMeta('segment 1/2 10ms\nmeta {"provider":"XNNPACK","threads":4}\nstems: vocals'))
      .toEqual({ provider: "XNNPACK", threads: 4 });
    expect(parseScriptMeta("no meta here")).toBeNull();
    expect(parseScriptMeta("meta {broken")).toBeNull();
    expect(parseScriptMeta(undefined)).toBeNull();
  });
});

describe("actual-provider label", () => {
  it("WebGPU vs WASM thread honesty", () => {
    expect(formatProviderLabel({ actualProvider: "webgpu", wasmThreads: 1 })).toBe("WebGPU");
    expect(formatProviderLabel({ actualProvider: "wasm", wasmThreads: 1 }))
      .toBe("WASM, 1 thread — companion is faster");
    expect(formatProviderLabel({ actualProvider: "wasm", wasmThreads: 4 })).toBe("WASM, 4 threads");
  });

  it("ort tries WebGPU alone and records the failure reason", () => {
    const ort = read("src/engines/ort.ts");
    expect(ort).toContain('executionProviders: ["webgpu"]');
    expect(ort).toContain("actualProvider");
    expect(ort).toContain("webgpuError");
  });
});

describe("native-UI audit leftovers", () => {
  it("styles carry no stock browser chrome", () => {
    const css = read("src/styles.css");
    expect(css).toContain("::-webkit-search-cancel-button");
    expect(css).toContain("::placeholder");
    expect(css).toContain("overscroll-behavior-y: none");
    expect(css).toContain("-webkit-touch-callout: none");
    expect(css).not.toContain("::-webkit-color-swatch");
    expect(css).toContain("::-webkit-inner-spin-button");
    expect(css).toContain("resize: vertical");
    expect(css).not.toMatch(/(^|[,\s])select\s*[,{]/m);
  });
});
