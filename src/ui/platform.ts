// Platform-aware wording (Jon 2026-12-24: "UI text doesn't realize
// it's a mobile app"). The same bundle runs as the GitHub Pages PWA and
// inside the Capacitor APK; user-facing strings that say "browser" /
// "PWA" / "OPFS" are wrong in the APK. Detection is via the Capacitor
// global the native shell injects — no new dependency, and absent in
// tests/PWA so web wording stays the default.

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
}

export function isNativeApp(target: unknown = globalThis): boolean {
  try {
    const capacitor = (target as { Capacitor?: CapacitorGlobal } | null)?.Capacitor;
    return capacitor?.isNativePlatform?.() === true;
  } catch {
    return false;
  }
}

export interface PlatformWords {
  native: boolean;
  /** Header tagline without the version suffix. */
  tagline: string;
  /** "in this browser" / "in this app" for download/status copy. */
  here: string;
  /** Separation-model picker group for on-device engines. */
  worksGroup: string;
  /** Compute-mode option for on-device separation. */
  deviceLabel: string;
  /** Resource-monitor honesty label. */
  resources: string;
  /** Saved-songs persistence suffix when storage is unavailable. */
  noStorage: string;
  /** Model-library persistence phrase. */
  downloadsPersist: string;
  /** Catalogued-model explanation. */
  notWired: string;
  /** "pick a browser model" / "pick an in-app model". */
  localModelHint: string;
  /** Export-encode fallback status. */
  encodeUnsupported: string;
  /** YouTube tab intro (companion rationale differs per platform). */
  youtubeIntro: string;
  /** Companion-not-reachable start hint. */
  companionStartHint: string;
  /** WASM thread cap note. */
  threadsCap: string;
  /** "will not survive a reload" / "…an app restart". */
  surviveRestart: string;
  /** Empty saved-songs hint ending. */
  afterRestart: string;
}

export function platformWords(native: boolean): PlatformWords {
  if (native) {
    return {
      native,
      tagline: "models · stems · pitch — local in the app",
      here: "this app",
      worksGroup: "Works in this app",
      deviceLabel: "This device (app)",
      resources: "Resources (app proxies — no true CPU/GPU % available to the app)",
      noStorage: "session-only: no app storage available",
      downloadsPersist: "persist in app storage",
      notWired: "its engine is not wired up in this app yet",
      localModelHint: "pick an in-app model",
      encodeUnsupported: "encode not supported in this app",
      youtubeIntro:
        "Search YouTube or paste a URL. The app cannot fetch YouTube audio directly, " +
        "so a small companion on this phone (Termux) searches and lists the same audio sources " +
        "Grayjay's YouTube plugin exposes — codec, bitrate, sample rate, size — and you choose. " +
        "Start it in Termux: `UPDATE=1 zsh ~/companion-termux.zsh`. " +
        "Uploads, models, separation and pitch need no companion.",
      companionStartHint:
        "start it in Termux on this phone (UPDATE=1 zsh ~/companion-termux.zsh), then reopen the app",
      threadsCap: "app may cap at 1",
      surviveRestart: "an app restart",
      afterRestart: "restarting the app",
    };
  }
  return {
    native,
    tagline: "models · stems · pitch — local in your browser",
    here: "this browser",
    worksGroup: "Works in this browser",
    deviceLabel: "This device (browser)",
    resources: "Resources (browser proxies — no true CPU/GPU % in browsers)",
    noStorage: "session-only: no browser storage available",
    downloadsPersist: "persist in browser storage",
    notWired: "its engine is not wired up in this PWA yet",
    localModelHint: "pick a browser model",
    encodeUnsupported: "encode not supported by this browser",
    youtubeIntro:
      "Search YouTube or paste a URL. A browser cannot fetch YouTube audio directly, " +
      "so a small local companion searches and lists the same audio sources Grayjay's YouTube plugin exposes — codec, bitrate, " +
      "sample rate, size — and you choose. Start it with `npm run companion` (phone: `zsh companion/termux.zsh`). " +
      "Uploads, models, separation and pitch need no companion.",
    companionStartHint:
      "start it (phone: UPDATE=1 zsh ~/companion-termux.zsh; computer: npm run companion), then reopen the app",
    threadsCap: "browser may cap at 1",
    surviveRestart: "a reload",
    afterRestart: "reloading",
  };
}
