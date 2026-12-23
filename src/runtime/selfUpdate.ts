/**
 * Self-update offer (Jon 2026-12-24: "Also offer to self update").
 * The APK checks GitHub Releases on start (native only, non-blocking,
 * once per launch) and offers the newer APK asset; stable signing
 * (v0.7.16+) makes it an in-place update via the system installer —
 * opening the download URL needs no extra Android permission.
 * The PWA relies on the service-worker reload banner; its manual
 * check links the release page instead.
 */

export const RELEASES_API =
  "https://api.github.com/repos/jon44ai-svg/out-of-pitch/releases/latest";
const DISMISSED_KEY = "out-of-pitch:dismissed-update-version";

export interface LatestRelease {
  version: string;
  tag: string;
  /** Direct APK asset download, when the release carries one. */
  apkUrl?: string;
  pageUrl: string;
}

/** "0.7.19" vs "0.7.9" -> 1; equal -> 0; older -> -1. Non-numeric parts = 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

interface ReleaseJson {
  tag_name?: string;
  html_url?: string;
  assets?: { name?: string; browser_download_url?: string }[];
}

/** Pick the versioned APK asset (out-of-pitch-vX.Y.Z.apk) from a release. */
export function parseLatestRelease(json: ReleaseJson): LatestRelease | null {
  const tag = json.tag_name?.trim();
  if (!tag) return null;
  const version = tag.replace(/^v/, "");
  const assets = (json.assets ?? []).filter((a) => a.name && a.browser_download_url);
  const apk = assets.find((a) => a.name === `out-of-pitch-v${version}.apk`)
    ?? assets.find((a) => a.name!.endsWith(".apk"));
  return {
    version,
    tag,
    apkUrl: apk?.browser_download_url,
    pageUrl: json.html_url ?? `https://github.com/jon44ai-svg/out-of-pitch/releases/tag/${tag}`,
  };
}

export interface UpdateDecision {
  offer: boolean;
  reason: string;
}

/**
 * Offer only a strictly newer release the user has not dismissed.
 * Dismissal is per version: dismissing v0.7.20 does not hide v0.7.21.
 */
export function decideUpdate(
  currentVersion: string,
  release: LatestRelease | null,
  dismissedVersion: string | null,
): UpdateDecision {
  if (!release) return { offer: false, reason: "no release info" };
  if (compareVersions(release.version, currentVersion) <= 0) {
    return { offer: false, reason: `latest v${release.version} is not newer than v${currentVersion}` };
  }
  if (dismissedVersion === release.version) {
    return { offer: false, reason: `v${release.version} offer dismissed` };
  }
  return { offer: true, reason: `v${release.version} available` };
}

export async function fetchLatestRelease(
  fetchImpl: typeof fetch = fetch,
): Promise<LatestRelease | null> {
  const response = await fetchImpl(RELEASES_API, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw new Error(`GitHub releases check failed (HTTP ${response.status})`);
  return parseLatestRelease((await response.json()) as ReleaseJson);
}

export function loadDismissedUpdateVersion(
  storage: Pick<Storage, "getItem"> = localStorage,
): string | null {
  try { return storage.getItem(DISMISSED_KEY); } catch { return null; }
}

export function saveDismissedUpdateVersion(
  version: string,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  try { storage.setItem(DISMISSED_KEY, version); } catch { /* private mode: offer may repeat */ }
}
