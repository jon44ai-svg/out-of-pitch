/**
 * Cross-origin isolation (v0.7.21): GitHub Pages cannot send COOP/COEP
 * headers, so WASM ran single-threaded (Jon's log: threads requested 8,
 * effective wasmThreads=1, ~10 min/song). The service worker adds the
 * headers itself (coi-serviceworker pattern, folded into public/sw.js
 * so there is still exactly one SW and the update flow is unchanged).
 *
 * COEP `credentialless` (not `require-corp`): no-cors subresources
 * (YouTube thumbnails) still load, just without credentials; CORS-mode
 * fetches (ORT CDN, Hugging Face models, localhost companion) are
 * unaffected. Browsers without credentialless support ignore the
 * header and simply stay non-isolated — no breakage, 1 thread as today.
 * The APK WebView may not run the SW at all; then nothing changes
 * there either (native ORT is roadmap #2).
 */
export const COI_HEADERS: Record<string, string> = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
};

/**
 * After the SW first takes control, the already-loaded document is not
 * isolated until a reload. Reload exactly once per tab session, and
 * only when a controller exists (so the headers will actually apply).
 * Never reload when already isolated or after the one attempt — a
 * browser that ignores COEP must not loop.
 */
export function shouldReloadForCoi(state: {
  crossOriginIsolated: boolean;
  hasController: boolean;
  alreadyReloaded: boolean;
}): boolean {
  return !state.crossOriginIsolated && state.hasController && !state.alreadyReloaded;
}

export const COI_RELOAD_KEY = "oop-coi-reloaded";
