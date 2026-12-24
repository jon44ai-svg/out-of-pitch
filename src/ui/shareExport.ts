import { downloadBlob } from "../audio/audio";

/**
 * Share-or-download (roadmap #14): Web Share with a File when the
 * platform supports it (Android share sheet), download fallback
 * otherwise. Decision is a pure function for tests; the runner returns
 * an honest status line (never claims shared when it downloaded).
 */

export interface ShareNavigatorLike {
  share?: (data: { title?: string; files?: File[] }) => Promise<void>;
  canShare?: (data: { files?: File[] }) => boolean;
}

export type ShareDecision = "share" | "download";

export function decideShare(nav: ShareNavigatorLike | null | undefined, file: File): ShareDecision {
  if (!nav?.share || !nav.canShare) return "download";
  try {
    return nav.canShare({ files: [file] }) ? "share" : "download";
  } catch {
    return "download";
  }
}

export async function shareOrDownload(
  blob: Blob,
  fileName: string,
  opts: {
    title?: string;
    nav?: ShareNavigatorLike;
    download?: (blob: Blob, fileName: string) => void;
  } = {},
): Promise<{ via: ShareDecision | "cancelled"; status: string }> {
  const nav = opts.nav ?? (globalThis.navigator as ShareNavigatorLike | undefined);
  const download = opts.download ?? downloadBlob;
  const file = new File([blob], fileName, { type: blob.type || "application/octet-stream" });
  if (decideShare(nav, file) === "share" && nav?.share) {
    try {
      await nav.share({ title: opts.title ?? fileName, files: [file] });
      return { via: "share", status: `Shared ${fileName}.` };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return { via: "cancelled", status: "Share cancelled — nothing was sent." };
      }
      download(blob, fileName);
      return {
        via: "download",
        status: `Share failed (${err instanceof Error ? err.message : String(err)}) — downloaded ${fileName} instead.`,
      };
    }
  }
  download(blob, fileName);
  return { via: "download", status: `Downloaded ${fileName}.` };
}
