// Roadmap #15: synced lyrics (karaoke) from LRCLIB — a free,
// key-free, CORS-enabled lyrics service (https://lrclib.net/docs).
// Lyrics are fetched at runtime for the user's own song and cached
// on-device; nothing is bundled. LRC timestamps are in song seconds,
// and the player clock is also song seconds (tempo scales playback,
// not position), so highlight sync needs no tempo/transpose math.

export interface LyricLine { timeSec: number; text: string; }

export interface Lyrics {
  trackName: string;
  artistName: string;
  albumName: string;
  durationSec: number;
  instrumental: boolean;
  /** Synced lines (empty when only plain lyrics exist). */
  lines: LyricLine[];
  plain: string;
  source: "lrclib" | "whisper";
}

/** One Whisper transcript segment from the companion (v0.7.35). */
export interface TranscriptSegment {
  startSec: number;
  endSec: number;
  text: string;
}

/**
 * Companion Whisper segments -> karaoke Lyrics. Whisper segments are
 * phrase-length (often a whole sung line, sometimes two); empty and
 * duplicate consecutive segments (a known greedy-decode loop on
 * music) are dropped, times clamped/sorted. Honest by construction:
 * the UI labels these as machine transcription, not real lyrics.
 */
export function transcriptToLyrics(
  segments: TranscriptSegment[],
  meta: { title: string; language: string; model: string; durationSec: number },
): Lyrics {
  const lines: LyricLine[] = [];
  for (const segment of segments) {
    const text = segment.text.replace(/\s+/g, " ").trim();
    if (!text) continue;
    const timeSec = Math.max(0, segment.startSec);
    const previous = lines[lines.length - 1];
    if (previous && previous.text === text && timeSec - previous.timeSec < 10) {
      continue; // decode loop repeating the same phrase
    }
    lines.push({ timeSec, text });
  }
  lines.sort((a, b) => a.timeSec - b.timeSec);
  return {
    trackName: meta.title,
    artistName: `Whisper transcription (${meta.model}, ${meta.language})`,
    albumName: "",
    durationSec: meta.durationSec,
    instrumental: lines.length === 0,
    lines,
    plain: lines.map((line) => line.text).join("\n"),
    source: "whisper",
  };
}

const TIMESTAMP = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

/** Parse LRC text into sorted lines. Handles [mm:ss.xx], multiple
 *  timestamps per line (repeated chorus), [offset:+/-ms] tags and
 *  metadata tags ([ti:...] etc. are ignored). Empty-text lines are
 *  kept (instrumental gaps) so the highlight can clear. */
export function parseLrc(lrc: string): LyricLine[] {
  let offsetSec = 0;
  const lines: LyricLine[] = [];
  for (const raw of lrc.split(/\r?\n/)) {
    const offset = raw.match(/^\[offset:\s*([+-]?\d+)\s*\]/i);
    if (offset) { offsetSec = Number(offset[1]) / 1000; continue; }
    const stamps = [...raw.matchAll(TIMESTAMP)];
    if (!stamps.length) continue;
    const text = raw.replace(TIMESTAMP, "").trim();
    for (const stamp of stamps) {
      const frac = stamp[3] ? Number(`0.${stamp[3]}`) : 0;
      const timeSec = Number(stamp[1]) * 60 + Number(stamp[2]) + frac - offsetSec;
      lines.push({ timeSec: Math.max(0, timeSec), text });
    }
  }
  return lines.sort((a, b) => a.timeSec - b.timeSec);
}

/** Index of the line being sung at `positionSec` (-1 before the
 *  first line). Binary search; `syncOffsetSec` nudges for recordings
 *  whose intro differs from the LRCLIB timing. */
export function currentLineIndex(
  lines: LyricLine[], positionSec: number, syncOffsetSec = 0,
): number {
  const t = positionSec + syncOffsetSec;
  let lo = 0, hi = lines.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].timeSec <= t) { found = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return found;
}

/** Split a song title like "James Blunt - 1973 (Official Music
 *  Video)" into an artist/title guess for the search fields. The
 *  user can edit both before fetching. */
export function guessArtistTitle(rawTitle: string): { artist: string; title: string } {
  const cleaned = rawTitle
    .replace(/\.(mp3|wav|flac|ogg|opus|m4a|webm|mp4)$/i, "")
    .replace(/\((official[^)]*|lyrics?[^)]*|audio[^)]*|video[^)]*|hd|4k)\)/gi, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const dash = cleaned.split(/\s+[-–—]\s+/);
  if (dash.length >= 2 && dash[0] && dash.slice(1).join(" - ")) {
    return { artist: dash[0].trim(), title: dash.slice(1).join(" - ").trim() };
  }
  return { artist: "", title: cleaned };
}

interface LrclibRecord {
  trackName?: string; artistName?: string; albumName?: string;
  duration?: number; instrumental?: boolean;
  plainLyrics?: string | null; syncedLyrics?: string | null;
}

export function mapLrclibRecord(record: LrclibRecord): Lyrics | null {
  const plain = (record.plainLyrics ?? "").trim();
  const lines = record.syncedLyrics ? parseLrc(record.syncedLyrics) : [];
  if (!record.instrumental && !plain && !lines.length) return null;
  return {
    trackName: record.trackName ?? "",
    artistName: record.artistName ?? "",
    albumName: record.albumName ?? "",
    durationSec: record.duration ?? 0,
    instrumental: !!record.instrumental,
    lines,
    plain,
    source: "lrclib",
  };
}

/** Pick the search result that best fits: synced beats plain,
 *  duration closest to ours wins (LRCLIB timings are per-recording;
 *  >15 s off is a different recording and is rejected). */
export function pickBestRecord(
  records: LrclibRecord[], durationSec: number,
): Lyrics | null {
  let best: Lyrics | null = null;
  let bestScore = -Infinity;
  for (const record of records) {
    const mapped = mapLrclibRecord(record);
    if (!mapped) continue;
    const diff = durationSec > 0 && mapped.durationSec > 0
      ? Math.abs(mapped.durationSec - durationSec) : 0;
    if (diff > 15) continue;
    const score = (mapped.lines.length ? 1000 : 0) - diff;
    if (score > bestScore) { bestScore = score; best = mapped; }
  }
  return best;
}

export type LyricsFetchResult =
  | { kind: "found"; lyrics: Lyrics }
  | { kind: "not-found" }
  | { kind: "error"; message: string };

const LRCLIB = "https://lrclib.net/api";

/** Fetch lyrics: exact /api/get first (needs album; skipped without
 *  one), then /api/search by track+artist ranked by duration.
 *  `fetchFn` is injectable for tests. LRCLIB asks clients to
 *  identify themselves; browsers forbid setting User-Agent, so the
 *  app name rides in X-User-Agent (their documented fallback). */
export async function fetchLyrics(
  query: { title: string; artist: string; album?: string; durationSec: number },
  fetchFn: typeof fetch = fetch,
): Promise<LyricsFetchResult> {
  const headers = { "X-User-Agent": "out-of-pitch (https://github.com/jon44ai-svg/out-of-pitch)" };
  try {
    if (query.album?.trim() && query.artist.trim()) {
      const params = new URLSearchParams({
        track_name: query.title, artist_name: query.artist,
        album_name: query.album, duration: String(Math.round(query.durationSec)),
      });
      const res = await fetchFn(`${LRCLIB}/get?${params}`, { headers });
      if (res.ok) {
        const mapped = mapLrclibRecord(await res.json() as LrclibRecord);
        if (mapped) return { kind: "found", lyrics: mapped };
      } else if (res.status === 429) {
        return { kind: "error", message: "LRCLIB rate limit — wait a minute and try again." };
      }
      // 404 = no exact match; fall through to search.
    }
    const params = new URLSearchParams({ track_name: query.title });
    if (query.artist.trim()) params.set("artist_name", query.artist);
    const res = await fetchFn(`${LRCLIB}/search?${params}`, { headers });
    if (res.status === 429) {
      return { kind: "error", message: "LRCLIB rate limit — wait a minute and try again." };
    }
    if (!res.ok) return { kind: "error", message: `LRCLIB answered ${res.status}.` };
    const records = await res.json() as LrclibRecord[];
    const best = pickBestRecord(Array.isArray(records) ? records : [], query.durationSec);
    return best ? { kind: "found", lyrics: best } : { kind: "not-found" };
  } catch (err) {
    return {
      kind: "error",
      message: `Could not reach LRCLIB (${err instanceof Error ? err.message : String(err)}). ` +
        "Check the connection and try again.",
    };
  }
}

// ---- per-song cache (localStorage; lyrics are small text) ----

const CACHE_KEY = "out-of-pitch:lyrics";

export interface CachedLyrics {
  lyrics: Lyrics;
  syncOffsetSec: number;
  query: { title: string; artist: string; album: string };
}

function loadCacheMap(): Record<string, CachedLyrics> {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) ?? "{}") as Record<string, CachedLyrics>;
  } catch { return {}; }
}

export function loadCachedLyrics(songKey: string): CachedLyrics | null {
  return loadCacheMap()[songKey] ?? null;
}

export function saveCachedLyrics(songKey: string, entry: CachedLyrics): void {
  try {
    const map = loadCacheMap();
    map[songKey] = entry;
    localStorage.setItem(CACHE_KEY, JSON.stringify(map));
  } catch { /* cache is best-effort (quota) */ }
}

export function clearCachedLyrics(songKey: string): void {
  try {
    const map = loadCacheMap();
    delete map[songKey];
    localStorage.setItem(CACHE_KEY, JSON.stringify(map));
  } catch { /* best-effort */ }
}
