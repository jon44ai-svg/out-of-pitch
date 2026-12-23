import { isNativeApp, platformWords } from "./platform";
import { downloadBlob } from "../audio/audio";

/**
 * Log export fallbacks (Jon 2026-12-23: download still fails on Android).
 * Order of reliability on a phone: share sheet with a File, clipboard,
 * manual copy from a textarea; the blob download stays as one option.
 * Each returns an honest status line instead of claiming success.
 */
export const LOG_FILE_NAME = "out-of-pitch-logs.txt";

interface ShareNavigator {
  share?: (data: { title?: string; text?: string; files?: File[] }) => Promise<void>;
  canShare?: (data: { files?: File[] }) => boolean;
  clipboard?: { writeText(text: string): Promise<void> };
}

export async function shareLogs(
  text: string,
  nav: ShareNavigator = navigator as ShareNavigator,
): Promise<string> {
  if (!nav.share) return `Share is not available in ${platformWords(isNativeApp()).here} — copy the logs below instead.`;
  const file = new File([text], LOG_FILE_NAME, { type: "text/plain" });
  try {
    if (nav.canShare?.({ files: [file] })) {
      await nav.share({ title: "out-of-pitch logs", files: [file] });
      return "Logs shared as a file.";
    }
    await nav.share({ title: "out-of-pitch logs", text });
    return "Logs shared as text.";
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") return "Share cancelled.";
    return `Share failed (${err instanceof Error ? err.message : String(err)}) — copy the logs below instead.`;
  }
}

export async function copyLogs(
  text: string,
  nav: ShareNavigator = navigator as ShareNavigator,
  doc: Document | undefined = globalThis.document,
): Promise<string> {
  try {
    if (!nav.clipboard?.writeText) throw new Error("no clipboard API");
    await nav.clipboard.writeText(text);
    return "Logs copied to clipboard.";
  } catch {
    // Legacy path: temporary textarea + execCommand (works where the
    // async clipboard API is blocked, e.g. non-secure contexts).
    try {
      if (!doc) throw new Error("no document");
      const area = doc.createElement("textarea");
      area.value = text;
      area.style.position = "fixed";
      area.style.opacity = "0";
      doc.body.append(area);
      area.select();
      const ok = doc.execCommand("copy");
      area.remove();
      if (ok) return "Logs copied to clipboard.";
    } catch { /* fall through to manual copy */ }
    return "Clipboard unavailable — select the logs in the box below and copy manually.";
  }
}

export function downloadLogs(text: string): string {
  downloadBlob(new Blob([text], { type: "text/plain" }), LOG_FILE_NAME);
  return `Log download started — if nothing appears in Downloads, use Share or Copy instead.`;
}
