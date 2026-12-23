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

export async function fetchYoutubeFormats(companionUrl: string, videoUrl: string): Promise<YoutubeFormats> {
  const endpoint = `${companionUrl.replace(/\/$/, "")}/youtube/formats?url=${encodeURIComponent(videoUrl)}`;
  let response: Response;
  try {
    response = await fetch(endpoint);
  } catch {
    throw new Error(
      `Companion not reachable at ${companionUrl}. Start it with: npm run companion ` +
        `(or set the companion URL in Settings). Uploading a file works without it.`,
    );
  }
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Companion error (HTTP ${response.status}): ${body.slice(0, 300)}`);
  }
  return (await response.json()) as YoutubeFormats;
}

/** Download the chosen format through the companion (it proxies the media URL). */
export async function downloadYoutubeAudio(
  companionUrl: string,
  format: AudioFormatOption,
  onProgress: (doneBytes: number, totalBytes: number) => void,
): Promise<Blob> {
  const endpoint = `${companionUrl.replace(/\/$/, "")}/youtube/download?url=${encodeURIComponent(format.url)}`;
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
