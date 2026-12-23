#!/usr/bin/env node
/**
 * out-of-pitch companion — the ONLY YouTube-dependent piece.
 *
 * Why it exists: a browser PWA cannot talk to YouTube directly (CORS,
 * forbidden headers, signature deciphering, PO tokens). Grayjay solves this
 * with its YouTube plugin (AGPL-3.0 JS, plugins.grayjay.app) running in a
 * native host. This companion is that host's stand-in on your machine:
 *
 *   v1 (this file): yt-dlp searches YouTube and lists/downloads audio
 *                   formats behind the same API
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
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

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

async function runYtDlp(args) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync("yt-dlp", args, { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 }));
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new Error("yt-dlp not found on PATH. Install it (pipx install yt-dlp / pkg install yt-dlp) or wait for the Grayjay-plugin host (v2).");
    }
    throw new Error(`yt-dlp failed: ${String(err.stderr || err.message).slice(0, 400)}`);
  }
  return JSON.parse(stdout);
}

/** Normalize yt-dlp flat-playlist search entries to the PWA's result shape. */
export function normalizeSearchEntries(entries) {
  return (entries || [])
    .filter((e) => e && e.id && e.title)
    .map((e) => {
      const thumbs = Array.isArray(e.thumbnails) ? e.thumbnails.filter((t) => t && t.url) : [];
      // Prefer a mid-size thumb (~320px) for the result list; fall back to any.
      const thumb = thumbs.find((t) => (t.width || 0) >= 300 && (t.width || 0) <= 480) || thumbs[thumbs.length - 1];
      return {
        id: String(e.id),
        title: String(e.title),
        url: e.webpage_url || e.url || `https://www.youtube.com/watch?v=${e.id}`,
        durationSec: typeof e.duration === "number" ? e.duration : 0,
        channel: e.channel || e.uploader || "",
        viewCount: typeof e.view_count === "number" ? e.view_count : undefined,
        thumbnailUrl: e.thumbnail || thumb?.url || undefined,
      };
    });
}

async function youtubeSearch(query, limit) {
  const info = await runYtDlp([
    "-J", "--flat-playlist", "--no-warnings",
    `ytsearch${limit}:${query}`,
  ]);
  return { query, results: normalizeSearchEntries(info.entries) };
}

async function youtubeFormats(videoUrl) {
  const info = await runYtDlp(["-J", "--no-playlist", "--no-warnings", videoUrl]);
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

/**
 * Stream the chosen format through yt-dlp itself. A plain fetch() proxy of
 * the googlevideo URL gets throttled to ~playback speed by YouTube
 * (observed ~15-50 KiB/s on Jon's phone); yt-dlp's --http-chunk-size
 * downloads in 1 MiB range chunks, which resets the throttle each chunk.
 */
function streamYtDlpDownload(res, videoUrl, formatId) {
  cors(res);
  res.writeHead(200, { "Content-Type": "application/octet-stream" });
  const child = spawn("yt-dlp", [
    "--no-playlist", "--no-warnings", "--no-progress",
    "--http-chunk-size", "1M",
    "-f", formatId, "-o", "-", videoUrl,
  ]);
  child.stdout.pipe(res);
  child.stderr.on("data", (d) => console.error("yt-dlp:", String(d).slice(0, 300)));
  child.on("error", () => res.destroy());
  res.on("close", () => child.kill());
}

async function run(cmd, args) {
  return execFileAsync(cmd, args, { maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000 });
}

async function which(cmd) {
  try { await run("sh", ["-c", `command -v ${cmd}`]); return cmd; } catch { return null; }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (req.method === "OPTIONS") { cors(res); res.writeHead(204); return res.end(); }
    if (url.pathname === "/health") {
      return json(res, 200, { ok: true, service: "out-of-pitch-companion", grayjayPluginConfig: GRAYJAY_YT_CONFIG });
    }
    if (url.pathname === "/capabilities") {
      const sep = await which("audio-separator");
      return json(res, 200, {
        ok: true, youtube: true, suggest: true,
        separation: !!sep,
        separationEngine: sep ? "audio-separator (native)" : null,
        hint: sep ? null : "Native separation needs a computer/server companion: uv tool install audio-separator there (torch has no Android wheels, so phone Termux cannot run it)",
      });
    }
    if (url.pathname === "/separate" && req.method === "POST") {
      // Native companion separation: PWA sends WAV, companion runs
      // audio-separator (UVR models, native CPU/GPU), returns stem WAVs as
      // multipart-ish JSON with base64 (simple, localhost-only).
      const sep = await which("audio-separator");
      if (!sep) return json(res, 501, { error: "Native separation not installed. Run companion on a computer/server and: uv tool install audio-separator (torch has no Android wheels)" });
      const model = url.searchParams.get("model") || "UVR-MDX-NET-Inst_HQ_3.onnx";
      const chunks = []; for await (const c of req) chunks.push(c);
      const { mkdtemp, writeFile, readdir, readFile, rm } = await import("node:fs/promises");
      const { tmpdir } = await import("node:os");
      const dir = await mkdtemp(`${tmpdir()}/oop-sep-`);
      try {
        await writeFile(`${dir}/input.wav`, Buffer.concat(chunks));
        await run(sep, ["--model_filename", model, "--output_dir", dir, "--output_format", "WAV", `${dir}/input.wav`]);
        const files = (await readdir(dir)).filter((f) => f.endsWith(".wav") && f !== "input.wav");
        const stems = [];
        for (const f of files) stems.push({ name: f.replace(/.*\(([^)]+)\).*/, "$1").toLowerCase(), wavBase64: (await readFile(`${dir}/${f}`)).toString("base64") });
        if (!stems.length) return json(res, 500, { error: "Companion separation produced no stems." });
        return json(res, 200, { stems });
      } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
    }
    if (url.pathname === "/youtube/search") {
      const query = (url.searchParams.get("q") || "").trim();
      if (!query) return json(res, 400, { error: "Missing ?q=" });
      if (query.length > 200) return json(res, 400, { error: "Query too long (max 200 chars)" });
      const limit = Math.min(25, Math.max(1, Number(url.searchParams.get("limit")) || 12));
      return json(res, 200, await youtubeSearch(query, limit));
    }
    if (url.pathname === "/youtube/suggest") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return json(res, 200, { suggestions: [] });
      // YouTube autocomplete (same source the site's search box uses).
      const upstream = await fetch(
        `https://suggestqueries.google.com/complete/search?client=youtube&ds=yt&q=${encodeURIComponent(q)}`,
        { headers: { "User-Agent": "Mozilla/5.0" } },
      );
      const text = await upstream.text();
      const match = text.match(/\[\s*"[^"]*"\s*,\s*(\[[\s\S]*?\])\s*[,\]]/);
      let suggestions = [];
      try {
        const parsed = JSON.parse(match ? match[1] : "[]");
        suggestions = parsed.map((x) => (Array.isArray(x) ? x[0] : x)).filter(Boolean).slice(0, 8);
      } catch { suggestions = []; }
      return json(res, 200, { suggestions });
    }
    if (url.pathname === "/youtube/formats") {
      const videoUrl = url.searchParams.get("url");
      if (!videoUrl) return json(res, 400, { error: "Missing ?url=" });
      return json(res, 200, await youtubeFormats(videoUrl));
    }
    if (url.pathname === "/youtube/download") {
      const video = url.searchParams.get("video");
      const format = url.searchParams.get("format");
      if (video && format) return streamYtDlpDownload(res, video, format);
      const target = url.searchParams.get("url");
      if (!target) return json(res, 400, { error: "Missing ?video=&format= (or legacy ?url=)" });
      return await proxyDownload(req, res, target);
    }
    return json(res, 404, { error: "Not found" });
  } catch (err) {
    return json(res, 500, { error: String(err.message || err) });
  }
});

// Only listen when run directly (tests import normalizeSearchEntries).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`out-of-pitch companion on http://localhost:${PORT} (YouTube source only; everything else runs in the PWA)`);
  });
}
