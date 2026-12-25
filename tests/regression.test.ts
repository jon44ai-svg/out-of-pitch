import { readFileSync, existsSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Static regression guards for bugs jsdom cannot render (layout/manifest). */
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

describe("bug #2 regression: PWA installability (Firefox/Chrome)", () => {
  it("manifest declares PNG icons >=192 and 512, standalone, name", () => {
    const m = JSON.parse(read("public/manifest.webmanifest"));
    expect(m.name || m.short_name).toBeTruthy();
    expect(m.display).not.toBe("browser");
    const pngs = m.icons.filter((i: any) => i.type === "image/png");
    expect(pngs.some((i: any) => i.sizes.includes("192"))).toBe(true);
    expect(pngs.some((i: any) => i.sizes.includes("512"))).toBe(true);
    for (const icon of pngs) {
      expect(existsSync(new URL(`../public/${icon.src}`, import.meta.url))).toBe(true);
      expect(statSync(new URL(`../public/${icon.src}`, import.meta.url)).size).toBeGreaterThan(500);
    }
  });
});

describe("bug #3/#6 regression: no Android-default UI, no horizontal overflow", () => {
  const css = read("src/styles.css");
  it("native file input is hidden behind the custom upload button", () => {
    expect(css).toMatch(/\.hidden-file\s*\{\s*display:\s*none/);
  });
  it("page cannot pan sideways into empty space", () => {
    expect(css).toMatch(/overflow-x:\s*clip/);
    expect(css).not.toMatch(/min-width:\s*2[0-9][0-9]px/);
  });
  it("formats table is wrapped + compact on phones", () => {
    expect(css).toMatch(/\.formats-wrap\s*\{\s*overflow-x:\s*auto/);
  });
  it("app renders no native <select> (custom pickers only)", () => {
    expect(read("src/ui/app.ts")).not.toMatch(/el\("select"/);
  });
});

describe("download-speed regression: chunked yt-dlp, not throttled proxy", () => {
  it("companion streams via yt-dlp --http-chunk-size", () => {
    const server = read("companion/server.mjs");
    expect(server).toContain("--http-chunk-size");
    expect(server).toContain("streamYtDlpDownload");
  });
  it("client requests video+format, not the raw googlevideo URL", () => {
    const client = read("src/youtube/companion.ts");
    expect(client).toContain("/youtube/download?video=");
    expect(client).not.toContain("/youtube/download?url=");
  });
});

describe("companion update regression: curl resume vs GitHub tarball", () => {
  it("termux script never uses curl -C - (error 33 loop, 2026-12-23)", () => {
    const script = read("companion/termux.zsh").split("\n")
      .filter((l) => !l.trim().startsWith("#")).join("\n");
    expect(script).not.toMatch(/curl[^|]*\s-C\s+-/);
    expect(script).toContain("TARBALL.part");
  });
});

describe("no Android-default components (bug #7 screenshots)", () => {
  it("no native checkbox/select; file input hidden", async () => {
    const fs = await import("node:fs");
    const app = fs.readFileSync("src/ui/app.ts", "utf8");
    const css = fs.readFileSync("src/styles.css", "utf8");
    expect(app).not.toContain('type = "checkbox"');
    expect(css).toContain(".hidden-file { display: none !important");
  });
});

describe("downloadBlob (log export bug)", () => {
  it("appends anchor to DOM before click", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync("src/audio/audio.ts", "utf8");
    expect(src.indexOf("document.body.append(a)")).toBeLessThan(src.indexOf("a.click()"));
    expect(src).toContain("a.remove()");
  });
});

describe("v0.7.36 video bugs", () => {
  it("no native color input anywhere", () => {
    expect(read("src/ui/app.ts")).not.toContain('type = "color"');
    expect(read("src/styles.css")).not.toContain('input[type="color"]');
    expect(read("src/ui/app.ts")).toContain("accent-swatch");
  });
  it("native job thread catches Throwable and validates staged wav", () => {
    const java = read("android/app/src/main/java/com/jon/outofpitch/NativeOrtPlugin.java");
    expect(java).toContain("catch (Throwable e)");
    expect(java).toContain("validateStagedInput");
    expect(java).toContain("OutOfMemoryError");
    expect(read("android/app/src/main/java/com/jon/outofpitch/SeparationService.java"))
      .toContain("catch (Throwable ignored)");
  });
  it("player collapsible, tabs fit, waveform normalized", () => {
    expect(read("src/ui/app.ts")).toContain("Collapse player");
    expect(read("src/styles.css")).toContain(".tab { font-size: 0.78rem");
    expect(read("src/ui/waveform.ts")).toContain("peakAbs");
  });
  it("update state explicit in Settings", () => {
    const app = read("src/ui/app.ts");
    expect(app).toContain("last checked");
    expect(app).toContain("Auto-check for updates on launch");
  });
});
