#!/usr/bin/env node
/**
 * out-of-pitch companion — the ONLY YouTube-dependent piece.
 *
 * Why it exists: a browser PWA cannot talk to YouTube directly (CORS,
 * forbidden headers, signature deciphering, PO tokens). Grayjay solves this
 * with its YouTube plugin (AGPL-3.0 JS, plugins.grayjay.app) running in a
 * native host. This companion is that host's stand-in on your machine:
 *
 *   v1 (this file): yt-dlp lists/downloads audio formats behind the same API
 *                   the Grayjay-plugin host will expose.
 *   v2 (planned):   fetch YoutubeScript.js at runtime (never vendor AGPL
 *                   code) and run it with bridge/http/domParser shims.
 *                   See docs/research/grayjay-youtube-source.md.
 *
 * Binds localhost only. The download proxy only fetches googlevideo /
 * youtube hosts, so it is not an open proxy.
 *
 * Usage: npm run companion   (PORT env to override 8787)
 * Requires: yt-dlp on PATH for v1 format listing.
 */
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PORT = Number(process.env.PORT || 8787);
const GRAYJAY_YT_CONFIG = "https://plugins.grayjay.app/Youtube/YoutubeConfig.json";

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
  // HTTPS PWA (GitHub Pages) -> http://localhost needs Private Network Access.
  res.setHeader("Access-Control-Allow-Private-Network", "true");
}

function json(res, status, body) {
  cors(res);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function youtubeFormats(videoUrl) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      "yt-dlp",
      ["-J", "--no-playlist", "--no-warnings", videoUrl],
      { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
    ));
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new Error("yt-dlp not found on PATH. Install it (pipx install yt-dlp / pkg install yt-dlp) or wait for the Grayjay-plugin host (v2).");
    }
    throw new Error(`yt-dlp failed: ${String(err.stderr || err.message).slice(0, 400)}`);
  }
  const info = JSON.parse(stdout);
  const formats = (info.formats || [])
    .filter((f) => f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none") && f.url)
    .map((f) => ({
      id: String(f.format_id),
      container: f.ext || "",
      codec: f.acodec || "",
      bitrateKbps: Math.round(f.abr || f.tbr || 0),
      // yt-dlp reports asr; Grayjay's plugin drops it (infer Opus 48k / AAC 44.1k).
      sampleRateHz: f.asr || (String(f.acodec).includes("opus") ? 48000 : 44100),
      sizeBytes: f.filesize || f.filesize_approx || 0,
      url: f.url,
      language: f.language || undefined,
      original: f.language ? f.language === info.language : undefined,
    }))
    .sort((a, b) => b.bitrateKbps - a.bitrateKbps);
  return { title: info.title || "YouTube audio", durationSec: info.duration || 0, formats };
}

const ALLOWED_DOWNLOAD_HOSTS = /(^|\.)googlevideo\.com$|(^|\.)youtube\.com$|(^|\.)ytimg\.com$/;

async function proxyDownload(req, res, targetUrl) {
  const target = new URL(targetUrl);
  if (!ALLOWED_DOWNLOAD_HOSTS.test(target.hostname)) {
    return json(res, 403, { error: `Refusing to proxy non-YouTube host: ${target.hostname}` });
  }
  const headers = { "User-Agent": "Mozilla/5.0" };
  if (req.headers.range) headers.Range = req.headers.range;
  const upstream = await fetch(target, { headers });
  cors(res);
  res.writeHead(upstream.status, {
    "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
    ...(upstream.headers.get("content-length")
      ? { "Content-Length": upstream.headers.get("content-length") }
      : {}),
  });
  if (!upstream.body) return res.end();
  for await (const chunk of upstream.body) res.write(chunk);
  res.end();
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (req.method === "OPTIONS") { cors(res); res.writeHead(204); return res.end(); }
    if (url.pathname === "/health") {
      return json(res, 200, { ok: true, service: "out-of-pitch-companion", grayjayPluginConfig: GRAYJAY_YT_CONFIG });
    }
    if (url.pathname === "/youtube/formats") {
      const videoUrl = url.searchParams.get("url");
      if (!videoUrl) return json(res, 400, { error: "Missing ?url=" });
      return json(res, 200, await youtubeFormats(videoUrl));
    }
    if (url.pathname === "/youtube/download") {
      const target = url.searchParams.get("url");
      if (!target) return json(res, 400, { error: "Missing ?url=" });
      return await proxyDownload(req, res, target);
    }
    return json(res, 404, { error: "Not found" });
  } catch (err) {
    return json(res, 500, { error: String(err.message || err) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`out-of-pitch companion on http://localhost:${PORT} (YouTube source only; everything else runs in the PWA)`);
});
