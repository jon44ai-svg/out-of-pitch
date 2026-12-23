import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * End-to-end: real companion server + fake yt-dlp on PATH.
 * Exercises health -> search -> formats -> chunked download over HTTP,
 * exactly as the PWA drives it, with no network and no real yt-dlp.
 */
const PORT = 18787;
const base = `http://127.0.0.1:${PORT}`;
let server: ChildProcess;

beforeAll(async () => {
  const bin = mkdtempSync(join(tmpdir(), "oop-e2e-"));
  const fake = join(bin, "yt-dlp");
  writeFileSync(fake, `#!/bin/sh
# Fake yt-dlp: search/formats JSON, download bytes; records chunk flag.
for a in "$@"; do
  case "$a" in
    ytsearch*) echo '{"entries":[{"id":"abc123","title":"Test Song","duration":180,"channel":"Tester","view_count":42,"thumbnails":[{"url":"https://i.ytimg.com/x.jpg","width":320}]}]}'; exit 0;;
    --http-chunk-size) echo "chunked" > "${bin}/chunk-flag";;
  esac
done
case "$*" in
  *" -o - "*) printf 'FAKEAUDIOBYTES'; exit 0;;
  *) echo '{"title":"Test Song","duration":180,"language":"en","formats":[{"format_id":"251","ext":"webm","acodec":"opus","vcodec":"none","abr":138,"asr":48000,"filesize":2900000,"url":"https://rr.googlevideo.com/x","language":"en"}]}';;
esac
`);
  chmodSync(fake, 0o755);
  (globalThis as any).__chunkFlag = join(bin, "chunk-flag");
  server = spawn("node", ["companion/server.mjs"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, PORT: String(PORT), PATH: `${bin}:${process.env.PATH}` },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("companion did not start");
});

afterAll(() => server?.kill());

describe("companion end-to-end (fake yt-dlp)", () => {
  it("health, search, formats, download journey", async () => {
    expect((await (await fetch(`${base}/health`)).json()).ok).toBe(true);

    const search = await (await fetch(`${base}/youtube/search?q=test+song`)).json();
    expect(search.results[0]).toMatchObject({ id: "abc123", title: "Test Song", channel: "Tester" });

    const formats = await (await fetch(
      `${base}/youtube/formats?url=${encodeURIComponent("https://youtube.com/watch?v=abc123")}`,
    )).json();
    expect(formats.formats[0]).toMatchObject({ id: "251", codec: "opus", bitrateKbps: 138, sampleRateHz: 48000 });

    const dl = await fetch(
      `${base}/youtube/download?video=${encodeURIComponent("https://youtube.com/watch?v=abc123")}&format=251`,
    );
    expect(await dl.text()).toBe("FAKEAUDIOBYTES");
    const { existsSync } = await import("node:fs");
    expect(existsSync((globalThis as any).__chunkFlag)).toBe(true); // chunked, not throttled proxy
  });

  it("rejects proxying non-YouTube hosts and bad requests", async () => {
    expect((await fetch(`${base}/youtube/download?url=${encodeURIComponent("https://evil.example/x")}`)).status).toBe(403);
    expect((await fetch(`${base}/youtube/search`)).status).toBe(400);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });
});
