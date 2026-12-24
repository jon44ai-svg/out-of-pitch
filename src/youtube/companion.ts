import type { AudioFormatOption } from "../types";

/**
 * YouTube source client. The PWA itself never talks to YouTube directly
 * (CORS + signature deciphering make that a dead end in a browser); it asks
 * the local companion server, which is the only YouTube-dependent piece.
 * See docs/research/grayjay-youtube-source.md for the Grayjay-plugin plan.
 */

export interface YoutubeFormats {
  title: string;
  durationSec: number;
  formats: AudioFormatOption[];
}

export interface YoutubeSearchResult {
  id: string;
  title: string;
  url: string;
  durationSec: number;
  channel: string;
  viewCount?: number;
  thumbnailUrl?: string;
}

async function companionJson<T>(companionUrl: string, path: string): Promise<T> {
  const endpoint = `${companionUrl.replace(/\/$/, "")}${path}`;
  let response: Response;
  try {
    response = await fetch(endpoint);
  } catch {
    throw new Error(
      `Companion not reachable at ${companionUrl}. Start it with: npm run companion ` +
        `(on the phone: zsh companion/termux.zsh; or set the companion URL in Settings). ` +
        `Uploading a file works without it.`,
    );
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    // An old companion has no /youtube/search (bug #4) — say so plainly.
    if (response.status === 404 && path.startsWith("/youtube/search")) {
      throw new Error(
        "Your companion is too old for YouTube search (no /youtube/search). " +
          "Update it: UPDATE=1 zsh companion/termux.zsh (phone) or git pull + npm run companion (computer), then search again. " +
          "Pasting a YouTube URL below still works with the old companion.",
      );
    }
    let detail = body.slice(0, 300);
    try {
      const parsed = JSON.parse(body) as { error?: string };
      if (parsed.error) detail = parsed.error;
    } catch { /* keep raw body */ }
    throw new Error(`Companion error (HTTP ${response.status}): ${detail}`);
  }
  return (await response.json()) as T;
}

/** Search YouTube via the companion (yt-dlp ytsearch in v1; Grayjay plugin in v2). */
export async function searchYoutube(
  companionUrl: string,
  query: string,
  limit = 12,
): Promise<YoutubeSearchResult[]> {
  const q = query.trim();
  if (!q) throw new Error("Type something to search YouTube for.");
  const data = await companionJson<{ query: string; results: YoutubeSearchResult[] }>(
    companionUrl,
    `/youtube/search?q=${encodeURIComponent(q)}&limit=${limit}`,
  );
  return data.results ?? [];
}

export async function fetchYoutubeFormats(companionUrl: string, videoUrl: string): Promise<YoutubeFormats> {
  return companionJson<YoutubeFormats>(
    companionUrl,
    `/youtube/formats?url=${encodeURIComponent(videoUrl)}`,
  );
}

/** Download the chosen format through the companion (it proxies the media URL). */
export async function downloadYoutubeAudio(
  companionUrl: string,
  videoUrl: string,
  format: AudioFormatOption,
  onProgress: (doneBytes: number, totalBytes: number) => void,
): Promise<Blob> {
  const endpoint = `${companionUrl.replace(/\/$/, "")}/youtube/download?video=${encodeURIComponent(videoUrl)}&format=${encodeURIComponent(format.id)}`;
  const response = await fetch(endpoint);
  if (!response.ok || !response.body) throw new Error(`Audio download failed (HTTP ${response.status}).`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress(received, format.sizeBytes);
  }
  return new Blob(chunks as BlobPart[], { type: "application/octet-stream" });
}

/** Sort formats for the bitrate chooser: original language first, then bitrate desc. */
export function rankFormats(formats: AudioFormatOption[]): AudioFormatOption[] {
  return [...formats].sort((a, b) => {
    if (!!a.original !== !!b.original) return a.original ? -1 : 1;
    return b.bitrateKbps - a.bitrateKbps;
  });
}

/** 754 -> "12:34", 3725 -> "1:02:05", 0/unknown -> "". */
export function formatDuration(durationSec: number): string {
  if (!durationSec || durationSec <= 0) return "";
  const total = Math.round(durationSec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const mm = h ? String(m).padStart(2, "0") : String(m);
  return `${h ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}

/** 1234567 -> "1.2M views". */
export function formatViews(viewCount: number | undefined): string {
  if (viewCount === undefined || viewCount === null) return "";
  if (viewCount >= 1_000_000) return `${(viewCount / 1_000_000).toFixed(1)}M views`;
  if (viewCount >= 1_000) return `${(viewCount / 1_000).toFixed(1)}K views`;
  return `${viewCount} views`;
}

/** YouTube search autocomplete via the companion (debounce in the UI). */
export async function fetchSuggestions(companionUrl: string, query: string): Promise<string[]> {
  if (!query.trim()) return [];
  const data = await companionJson<{ suggestions: string[] }>(
    companionUrl,
    `/youtube/suggest?q=${encodeURIComponent(query.trim())}`,
  );
  return data.suggestions ?? [];
}

export interface CompanionCapabilities {
  ok: boolean; version?: string; youtube: boolean; separation: boolean;
  separationEngine: string | null; hint: string | null;
  /** Bug #7: SCNet runs natively in the companion (onnxruntime, incl.
   *  Android Termux); audioSeparator is the separate torch-based path. */
  scnet?: boolean; spleeter?: boolean; audioSeparator?: boolean;
  /** Speed bundle: native thread caps in force on the companion. */
  threads?: { companion: number; spleeter: Record<string, number> };
  /** Roadmap #3a: quality-tier models + first-run download state. */
  qualityModels?: { file: string; downloaded: boolean; downloadNote: string | null }[];
}

export async function fetchCapabilities(companionUrl: string): Promise<CompanionCapabilities> {
  return companionJson<CompanionCapabilities>(companionUrl, "/capabilities");
}

/**
 * Bug #7: a companion that cannot separate (not installed, unreachable,
 * old version) must not dead-end a model that also runs in this browser.
 * The UI falls back to the local engine for these errors only -- a real
 * mid-separation failure still surfaces as a failure.
 */
export function isCompanionUnavailable(message: string): boolean {
  return /not installed|not reachable|onnxruntime is not|needs Python onnxruntime|needs audio-separator|scnet_separate\.py is missing|spleeter_separate\.py is missing|mdx_separate\.py is missing|Companion separation failed \(501\)|Failed to fetch|NetworkError/i
    .test(message);
}

/**
 * What to send as ?model= to the companion. Spleeter sends the catalog
 * model id: its first file is vocals.fp16.onnx for BOTH 2-stem and
 * 4-stem (different bytes), so the filename cannot identify the model
 * (speed bundle: companion-native Spleeter). Other models send their
 * first file name, as before.
 */
/** Catalog ids companion/server.mjs MDX_NATIVE_MODELS runs natively. */
export const MDX_NATIVE_IDS = new Set([
  "voc-ft-4x", "uvr-mdx-net-inst-hq-3", "kim-vocal-2", "uvr-mdxnet-kara-2",
]);

export function companionModelParam(model: { id: string; engine?: string; files?: { name: string }[] }): string {
  if (model.engine === "spleeter") return model.id;
  // MDX variants the companion runs natively by catalog id (Voc_FT_4x
  // v0.7.21; Inst HQ 3 / Kim Vocal 2 / KARA 2 roadmap #8 v0.7.23).
  // An older companion 501s the unknown id and the UI falls back to
  // the local engine -- update the companion for native speed.
  if (MDX_NATIVE_IDS.has(model.id)) return model.id;
  return model.files?.[0]?.name ?? "UVR-MDX-NET-Inst_HQ_3.onnx";
}

export interface CompanionSeparationMeta {
  engine?: string; provider?: string; threads?: number; heaviness?: string;
  segments?: number; segmentMsMedian?: number; totalMs?: number;
}

/** Native companion separation: send WAV, get stem WAVs back. PWA = client only. */
export async function separateViaCompanion(
  companionUrl: string, wav: Blob, modelFile: string, heaviness = "eco",
): Promise<{ stems: { name: string; wav: Blob }[]; meta: CompanionSeparationMeta | null }> {
  let res: Response;
  try {
    res = await fetch(
      `${companionUrl.replace(/\/$/, "")}/separate?model=${encodeURIComponent(modelFile)}` +
        `&heaviness=${encodeURIComponent(heaviness)}`,
      { method: "POST", body: wav, headers: { "Content-Type": "audio/wav" } },
    );
  } catch {
    throw new Error(
      `Companion not reachable at ${companionUrl}. Start it with: npm run companion ` +
        `(on the phone: zsh companion/termux.zsh; or set the companion URL in Settings).`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Companion separation failed (${res.status}).`);
  return {
    stems: (data.stems as { name: string; wavBase64: string }[]).map((stem) => {
      const bytes = Uint8Array.from(atob(stem.wavBase64), (c) => c.charCodeAt(0));
      return { name: stem.name, wav: new Blob([bytes], { type: "audio/wav" }) };
    }),
    meta: (data.meta as CompanionSeparationMeta | undefined) ?? null,
  };
}

export interface CompanionProbe {
  reachable: boolean;
  version?: string;
}

/**
 * Short-timeout /health probe for start-up auto-detection. Never throws:
 * unreachable (companion off, cleartext blocked, wrong URL) is a normal
 * answer, not an error. The body must identify as the out-of-pitch
 * companion ({ok:true, service:"out-of-pitch-companion", version}) so
 * some other localhost server cannot impersonate it; a body naming a
 * different service, or with neither service nor version, is rejected.
 * (Very old companions predate the service field but report a version.)
 */
export async function probeCompanion(
  companionUrl: string,
  timeoutMs = 1500,
  fetchImpl: typeof fetch = fetch,
): Promise<CompanionProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(
      `${companionUrl.replace(/\/$/, "")}/health`, { signal: controller.signal });
    if (!response.ok) return { reachable: false };
    const body = await response.json().catch(() => null) as
      { ok?: boolean; service?: string; version?: string } | null;
    if (!body?.ok) return { reachable: false };
    if (body.service !== undefined && body.service !== "out-of-pitch-companion") {
      return { reachable: false };
    }
    if (body.service === undefined && typeof body.version !== "string") {
      return { reachable: false };
    }
    return { reachable: true, version: body.version };
  } catch {
    return { reachable: false };
  } finally {
    clearTimeout(timer);
  }
}

/** Loopback URLs discovery scans, in preference order per port. */
export function companionDiscoveryUrls(configuredUrl: string): string[] {
  const urls = [configuredUrl.replace(/\/$/, "")];
  for (const port of [8787, 8788, 8789, 8790]) {
    urls.push(`http://127.0.0.1:${port}`, `http://localhost:${port}`);
  }
  return [...new Set(urls)];
}

export interface CompanionDiscovery {
  /** The companion that answered, if any (configured URL wins ties). */
  found?: { url: string; version?: string };
  /** Every URL probed, for the log. */
  probed: string[];
}

/**
 * Roadmap #6: find the companion even when it runs on a neighbouring
 * port (8787 taken -> companion picks another) or the configured URL
 * says localhost while only 127.0.0.1 answers (or vice versa). All
 * candidates probe in parallel with short timeouts; the configured
 * URL is preferred when it answers, so a deliberate custom URL (LAN
 * computer companion) is never replaced by a loopback one.
 */
export async function discoverCompanion(
  configuredUrl: string,
  probe: (url: string) => Promise<CompanionProbe> = (url) => probeCompanion(url, 1200),
): Promise<CompanionDiscovery> {
  const probed = companionDiscoveryUrls(configuredUrl);
  const results = await Promise.all(probed.map(async (url) => ({ url, probe: await probe(url) })));
  const hit = results.find((r) => r.probe.reachable);
  return {
    found: hit ? { url: hit.url, version: hit.probe.version } : undefined,
    probed,
  };
}

export interface DiscoveryDecision {
  companionUrl: string;
  urlChanged: boolean;
  mode: "local" | "companion";
  switched: boolean;
  reason: string;
}

/**
 * Apply a discovery result: a companion found at a new URL updates the
 * configured URL (persisted by the caller); compute mode follows the
 * same rule as auto-detect — explicit local is never overridden.
 * Nothing found keeps the configured URL untouched.
 */
export function decideDiscovery(
  configuredUrl: string,
  current: "local" | "companion",
  explicit: boolean | undefined,
  discovery: CompanionDiscovery,
): DiscoveryDecision {
  const configured = configuredUrl.replace(/\/$/, "");
  if (!discovery.found) {
    return {
      companionUrl: configured, urlChanged: false, mode: current,
      switched: false, reason: "companion not found on localhost:8787-8790",
    };
  }
  const mode = decideComputeMode(current, explicit, { reachable: true, version: discovery.found.version });
  return {
    companionUrl: discovery.found.url,
    urlChanged: discovery.found.url !== configured,
    mode: mode.mode,
    switched: mode.switched,
    reason: mode.reason,
  };
}

export interface ComputeModeDecision {
  mode: "local" | "companion";
  switched: boolean;
  reason: string;
}

/**
 * Auto-detect rule: a reachable companion becomes the compute mode only
 * when the user has not explicitly chosen one. Explicit local is never
 * overridden; unreachable changes nothing.
 */
export function decideComputeMode(
  current: "local" | "companion",
  explicit: boolean | undefined,
  probe: CompanionProbe,
): ComputeModeDecision {
  if (!probe.reachable) {
    return { mode: current, switched: false, reason: "companion not reachable" };
  }
  if (current === "companion") {
    return { mode: current, switched: false, reason: "already using companion" };
  }
  if (explicit) {
    return { mode: current, switched: false, reason: "companion detected, explicit local kept" };
  }
  return { mode: "companion", switched: true, reason: "companion detected, no explicit choice" };
}
