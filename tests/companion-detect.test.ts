// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decideComputeMode, probeCompanion } from "../src/youtube/companion";
import { loadSettings } from "../src/storage/modelStore";

/**
 * Jon 2026-12-24: "The app (apk) doesn't seem to use the companion."
 * Fresh APK storage defaults computeMode to local and nothing probed
 * the companion; Android also blocked cleartext to localhost. Now:
 * start-up probe auto-switches unless the user explicitly chose, and
 * the manifest permits cleartext to loopback only.
 */
describe("companion auto-detect decision", () => {
  const reachable = { reachable: true, version: "0.7.16" };

  it("reachable + no explicit choice -> switch to companion", () => {
    expect(decideComputeMode("local", undefined, reachable))
      .toEqual(expect.objectContaining({ mode: "companion", switched: true }));
    expect(decideComputeMode("local", false, reachable).switched).toBe(true);
  });

  it("reachable + explicit local -> stay local", () => {
    expect(decideComputeMode("local", true, reachable))
      .toEqual(expect.objectContaining({ mode: "local", switched: false }));
  });

  it("unreachable -> stay, whatever the choice state", () => {
    const down = { reachable: false };
    expect(decideComputeMode("local", undefined, down).mode).toBe("local");
    expect(decideComputeMode("companion", true, down).mode).toBe("companion");
    expect(decideComputeMode("companion", undefined, reachable).switched).toBe(false);
  });
});

describe("probeCompanion with fake fetch", () => {
  it("reachable companion health body -> version", async () => {
    const fake = vi.fn(async () => new Response(
      JSON.stringify({ ok: true, service: "out-of-pitch-companion", version: "0.7.16" })));
    await expect(probeCompanion("http://localhost:8787", 1500, fake as typeof fetch))
      .resolves.toEqual({ reachable: true, version: "0.7.16" });
    expect(fake).toHaveBeenCalledWith("http://localhost:8787/health", expect.anything());
  });

  it("connection refused / non-companion body -> unreachable, never throws", async () => {
    const refused = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
    await expect(probeCompanion("http://localhost:8787", 1500, refused as typeof fetch))
      .resolves.toEqual({ reachable: false });
    const other = vi.fn(async () => new Response("<html>hi</html>"));
    await expect(probeCompanion("http://localhost:8787", 1500, other as typeof fetch))
      .resolves.toEqual({ reachable: false });
  });
});

describe("computeModeExplicit migration", () => {
  beforeEach(() => localStorage.clear());

  it("stored companion (pre-flag) counts as explicit", () => {
    localStorage.setItem("out-of-pitch:settings", JSON.stringify({ computeMode: "companion" }));
    expect(loadSettings().computeModeExplicit).toBe(true);
  });

  it("stored local (pre-flag) is not explicit; fresh install neither", () => {
    localStorage.setItem("out-of-pitch:settings", JSON.stringify({ computeMode: "local" }));
    expect(loadSettings().computeModeExplicit).toBeUndefined();
    localStorage.clear();
    const fresh = loadSettings();
    expect(fresh.computeMode).toBe("local");
    expect(fresh.computeModeExplicit).toBeUndefined();
  });
});

describe("Android cleartext is loopback-only", () => {
  it("manifest references the network security config", () => {
    const manifest = readFileSync("android/app/src/main/AndroidManifest.xml", "utf8");
    expect(manifest).toContain('android:networkSecurityConfig="@xml/network_security_config"');
    expect(manifest).not.toContain("usesCleartextTraffic");
    const config = readFileSync(
      "android/app/src/main/res/xml/network_security_config.xml", "utf8");
    expect(config).toContain("<domain includeSubdomains=\"false\">localhost</domain>");
    expect(config).toContain("<domain includeSubdomains=\"false\">127.0.0.1</domain>");
    expect(config).toContain('<base-config cleartextTrafficPermitted="false" />');
  });
});
