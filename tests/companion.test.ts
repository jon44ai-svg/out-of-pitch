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
