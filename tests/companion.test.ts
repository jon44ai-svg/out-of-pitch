import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isCompanionUnavailable } from "../src/youtube/companion";

/**
 * Bug #7 ("Android unsupported", companion + SCNet 4-stem): the companion
 * routed SCNet to audio-separator (not an SCNet runner, torch-based),
 * only looked for it on PATH (Jon's is in ~/oop-venv), claimed Android
 * could not run native separation, used os.tmpdir() (Termux has no
 * /tmp), and omitted POST from CORS Allow-Methods so the browser
 * preflight for /separate could fail. SCNet now runs natively in the
 * companion via scnet_separate.py (onnxruntime+numpy), and the PWA
 * falls back to the browser engine when the companion cannot separate.
 */
// @ts-expect-error companion server is plain .mjs without types
import { audioSeparatorCandidates, isScnetModelFile, pythonCandidates, SCNET_MODELS } from "../companion/server.mjs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("companion SCNet routing (bug #7)", () => {
  it("recognises exactly the SCNet model files, with pinned sha256", () => {
    expect(isScnetModelFile("scnet.int8.onnx")).toBe(true);
    expect(isScnetModelFile("scnet-large.int8.onnx")).toBe(true);
    expect(isScnetModelFile("UVR-MDX-NET-Inst_HQ_3.onnx")).toBe(false);
    expect(isScnetModelFile(undefined)).toBe(false);
    for (const model of Object.values(SCNET_MODELS) as { sha256: string }[]) {
      expect(model.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("looks for audio-separator and python in ~/oop-venv, not only PATH", () => {
    expect(audioSeparatorCandidates({}, "/home/jon")).toContain("/home/jon/oop-venv/bin/audio-separator");
    expect(pythonCandidates({}, "/home/jon")).toContain("/home/jon/oop-venv/bin/python");
  });

  it("no stale Android-cannot claims, no /tmp, CORS allows POST, no silent model swap", () => {
    const server = read("companion/server.mjs");
    expect(server).not.toContain("torch has no Android wheels");
    expect(server).not.toContain("cannot run it");
    expect(server).not.toContain("tmpdir()");
    expect(server).not.toContain("MODEL_MAP");
    expect(server).toContain('"GET, POST, OPTIONS"');
    expect(server).toContain("pkg install python-onnxruntime python-numpy");
  });

  it("public companion copies stay identical to the source copies", () => {
    expect(read("public/companion/server.mjs")).toBe(read("companion/server.mjs"));
    expect(read("public/companion/companion-termux.zsh")).toBe(read("companion/termux.zsh"));
    expect(read("public/companion/scnet_separate.py")).toBe(read("companion/scnet_separate.py"));
  });

  it("Termux script installs onnxruntime/numpy and restarts on UPDATE", () => {
    const script = read("companion/termux.zsh");
    expect(script).toContain("pkg install -y python-onnxruntime python-numpy");
    expect(script).toContain("oop-venv/bin");
    expect(script).toContain("restarting it with the new code");
  });

  it("PWA falls back to local separation only when companion is unavailable", () => {
    expect(isCompanionUnavailable("Companion not reachable at http://localhost:8787")).toBe(true);
    expect(isCompanionUnavailable("SCNet companion separation needs Python onnxruntime+numpy: ...")).toBe(true);
    expect(isCompanionUnavailable("This model needs audio-separator on the companion")).toBe(true);
    expect(isCompanionUnavailable("Native SCNet separation failed: CUDA out of memory")).toBe(false);
    const app = read("src/ui/app.ts");
    expect(app).toContain("isCompanionUnavailable(message)");
    expect(app).toContain("Separating on this device instead");
  });

  it("scnet_separate.py pack/unpack + demix round-trip (numpy only)", () => {
    try {
      execFileSync("python3", ["-c", "import numpy"], { stdio: "ignore" });
    } catch {
      return; // no numpy here; the script's DSP is exercised on-device
    }
    const out = execFileSync("python3", ["companion/scnet_separate.py", "--selftest"], {
      cwd: new URL("..", import.meta.url).pathname, encoding: "utf8", timeout: 60_000,
    });
    expect(out).toContain("selftest ok");
  }, 90_000);
});

describe("companion /separate SCNet without onnxruntime (bug #7 e2e)", () => {
  it("answers 501 with Android install instructions, not 'unsupported'", async () => {
    let hasOrt = true;
    try {
      execFileSync("python3", ["-c", "import onnxruntime, numpy"], { stdio: "ignore" });
    } catch { hasOrt = false; }
    if (hasOrt) return; // real inference path; covered by selftest + on-device
    const port = 18788;
    const server: ChildProcess = spawn("node", ["companion/server.mjs"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, PORT: String(port), OOP_PYTHON: "/nonexistent/python" },
      stdio: "ignore",
    });
    try {
      for (let i = 0; i < 50; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 100));
      }
      const caps = await (await fetch(`http://127.0.0.1:${port}/capabilities`)).json();
      expect(caps.scnet).toBe(false);
      expect(caps.hint).toContain("pkg install python-onnxruntime");
      const res = await fetch(`http://127.0.0.1:${port}/separate?model=scnet.int8.onnx`, {
        method: "POST", body: new Uint8Array([82, 73, 70, 70]),
        headers: { "Content-Type": "audio/wav" },
      });
      expect(res.status).toBe(501);
      const body = await res.json();
      expect(body.error).toContain("python-onnxruntime");
      expect(body.error).not.toContain("unsupported");
      // CORS preflight for the POST must allow POST.
      const preflight = await fetch(`http://127.0.0.1:${port}/separate`, { method: "OPTIONS" });
      expect(preflight.headers.get("access-control-allow-methods")).toContain("POST");
    } finally {
      server.kill();
    }
  }, 60_000);
});

describe("companion quality tier allowlist (roadmap #3a)", () => {
  it("allowlist + heaviness args for HTDemucs, unknown model rejected", async () => {
    // @ts-expect-error companion server is plain .mjs without types
    const server = await import("../companion/server.mjs");
    expect(server.isAudioSeparatorModelFile("htdemucs.yaml")).toBe(true);
    expect(server.isAudioSeparatorModelFile("UVR-MDX-NET-Voc_FT.onnx")).toBe(true);
    expect(server.isAudioSeparatorModelFile("model_bs_roformer_ep_317_sdr_12.9755.ckpt")).toBe(false);
    expect(server.isAudioSeparatorModelFile("../../etc/passwd")).toBe(false);
    const eco = server.audioSeparatorArgs("htdemucs.yaml", "eco", "/m", "/o", "/o/input.wav");
    expect(eco).toContain("--demucs_shifts");
    expect(eco[eco.indexOf("--demucs_shifts") + 1]).toBe("1");
    expect(eco[eco.indexOf("--demucs_overlap") + 1]).toBe("0.25");
    const max = server.audioSeparatorArgs("htdemucs.yaml", "max", "/m", "/o", "/o/input.wav");
    expect(max[max.indexOf("--demucs_shifts") + 1]).toBe("4");
    expect(() => server.audioSeparatorArgs("nope.ckpt", "eco", "/m", "/o", "/i.wav")).toThrow();
  });

  it("stem names normalize (Demucs caps, Instrumental, mel-band other)", async () => {
    // @ts-expect-error companion server is plain .mjs without types
    const server = await import("../companion/server.mjs");
    expect(server.stemNameFromFile("input_(Vocals).wav")).toBe("vocals");
    expect(server.stemNameFromFile("input_(Drums).wav")).toBe("drums");
    expect(server.stemNameFromFile("input_(Instrumental).wav")).toBe("accompaniment");
    // Mel-Band Kim (#3b) 2-stem: other -> accompaniment via aliases.
    expect(server.stemNameFromFile("input_(Other).wav", { other: "accompaniment" }))
      .toBe("accompaniment");
    expect(server.stemNameFromFile("input.wav")).toBeNull();
  });

  it("qualityModelsStatus: yaml alone is not downloaded, yaml+checkpoint is", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    // @ts-expect-error companion server is plain .mjs without types
    const server = await import("../companion/server.mjs");
    const dir = mkdtempSync(join(tmpdir(), "oop-quality-"));
    let status = await server.qualityModelsStatus(dir);
    expect(status).toEqual(expect.arrayContaining([
      expect.objectContaining({ file: "htdemucs.yaml", downloaded: false }),
      expect.objectContaining({ file: "vocals_mel_band_roformer.ckpt", downloaded: false })]));
    writeFileSync(join(dir, "htdemucs.yaml"), "x");
    status = await server.qualityModelsStatus(dir);
    expect(status.find((q: { file: string }) => q.file === "htdemucs.yaml").downloaded).toBe(false);
    writeFileSync(join(dir, "checkpoint.th"), "x");
    status = await server.qualityModelsStatus(dir);
    expect(status.find((q: { file: string }) => q.file === "htdemucs.yaml").downloaded).toBe(true);
  });

  it("fake audio-separator e2e: HTDemucs stems ordered, unknown model 501", async () => {
    const { chmodSync, mkdtempSync, readFileSync: read, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "oop-fake-sep-"));
    const argsFile = join(dir, "args.json");
    const fake = join(dir, "audio-separator");
    writeFileSync(fake, `#!/usr/bin/env node
const fs = require("node:fs"); const path = require("node:path");
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
const out = process.argv[process.argv.indexOf("--output_dir") + 1];
for (const stem of ["Vocals", "Other", "Drums", "Bass"])
  fs.writeFileSync(path.join(out, "input_(" + stem + ").wav"), "RIFF" + stem);
`);
    chmodSync(fake, 0o755);
    const port = 18789;
    const server: ChildProcess = spawn("node", ["companion/server.mjs"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, PORT: String(port), OOP_AUDIO_SEPARATOR: fake, OOP_MODEL_DIR: dir },
      stdio: "ignore",
    });
    try {
      for (let i = 0; i < 50; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, 100));
      }
      const caps = await (await fetch(`http://127.0.0.1:${port}/capabilities`)).json();
      expect(caps.qualityModels).toEqual(expect.arrayContaining([
        expect.objectContaining({ file: "htdemucs.yaml", downloaded: false }),
        expect.objectContaining({ file: "vocals_mel_band_roformer.ckpt", downloaded: false })]));
      const res = await fetch(`http://127.0.0.1:${port}/separate?model=htdemucs.yaml&heaviness=balanced`, {
        method: "POST", body: new Uint8Array([82, 73, 70, 70]),
        headers: { "Content-Type": "audio/wav" },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.stems.map((s: { name: string }) => s.name))
        .toEqual(["drums", "bass", "other", "vocals"]);
      const args = JSON.parse(read(argsFile, "utf8")) as string[];
      expect(args[args.indexOf("--demucs_shifts") + 1]).toBe("2");
      const unknown = await fetch(`http://127.0.0.1:${port}/separate?model=evil.ckpt`, {
        method: "POST", body: new Uint8Array([82, 73, 70, 70]),
        headers: { "Content-Type": "audio/wav" },
      });
      expect(unknown.status).toBe(501);
      expect((await unknown.json()).error).toContain("not a model this companion runs");
    } finally {
      server.kill();
    }
  }, 60_000);
});
