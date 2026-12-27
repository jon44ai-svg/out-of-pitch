import { describe, expect, it } from "vitest";
// @ts-expect-error companion server is plain .mjs without types
import { isAllowedRequest, youtubeUrl } from "../companion/server.mjs";

describe("companion request safety", () => {
  it("passes only YouTube URLs to yt-dlp", () => {
    for (const ok of ["https://www.youtube.com/watch?v=abc", "https://youtu.be/abc", "https://music.youtube.com/watch?v=abc"]) {
      expect(youtubeUrl(ok)).toBe(ok);
    }
    for (const bad of ["--batch-file=/etc/passwd", "--config-locations=/tmp/x", "file:///etc/passwd",
      "http://192.168.1.1/a.mp3", "https://youtube.com.evil.example/", "https://evil.example/?youtube.com", null]) {
      expect(youtubeUrl(bad)).toBeNull();
    }
  });

  it("refuses other websites and rebound host names", () => {
    const host = "localhost:8787";
    for (const origin of [undefined, "https://jon44ai-svg.github.io", "https://localhost", "http://localhost:5173"]) {
      expect(isAllowedRequest({ origin, host })).toBe(true);
    }
    for (const origin of ["https://evil.example", "null", "http://localhost.evil.example"]) {
      expect(isAllowedRequest({ origin, host })).toBe(false);
    }
    expect(isAllowedRequest({ host: "evil.example:8787" })).toBe(false);
  });
});
