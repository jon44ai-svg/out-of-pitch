import { App } from "./ui/app";
import { COI_RELOAD_KEY, shouldReloadForCoi } from "./runtime/coi";
import "./styles.css";

const root = document.getElementById("app");
if (root) {
  void new App(root).init();
}

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`);
  });
  // Bug #5: a new service worker (skipWaiting + clients.claim) takes over
  // immediately, but this page keeps running the old bundle until reloaded
  // — which made already-fixed UI bugs look unfixed. Say so, with a reload
  // button, instead of silently lagging a release behind. Never auto-reload:
  // that could kill a running separation/download.
  // Cross-origin isolation (v0.7.21): the SW adds COOP/COEP headers,
  // but this document only becomes isolated after a reload under its
  // control. Reload once per tab session (never loop on browsers that
  // ignore COEP); multi-thread WASM is the payoff.
  const maybeReloadForCoi = () => {
    let already = false;
    try { already = sessionStorage.getItem(COI_RELOAD_KEY) === "1"; } catch { /* private mode */ }
    if (shouldReloadForCoi({
      crossOriginIsolated: globalThis.crossOriginIsolated ?? false,
      hasController: !!navigator.serviceWorker.controller,
      alreadyReloaded: already,
    })) {
      try { sessionStorage.setItem(COI_RELOAD_KEY, "1"); } catch { /* ignore */ }
      window.location.reload();
    }
  };
  maybeReloadForCoi();
  const hadController = !!navigator.serviceWorker.controller;
  let bannerShown = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController) { maybeReloadForCoi(); return; }
    if (bannerShown) return;
    bannerShown = true;
    const banner = document.createElement("div");
    banner.className = "update-banner";
    banner.setAttribute("role", "status");
    const text = document.createElement("span");
    text.textContent = "A new version of out-of-pitch is ready.";
    const reload = document.createElement("button");
    reload.className = "primary";
    reload.textContent = "Reload to update";
    reload.onclick = () => window.location.reload();
    const dismiss = document.createElement("button");
    dismiss.textContent = "Later";
    dismiss.onclick = () => banner.remove();
    banner.append(text, reload, dismiss);
    document.body.append(banner);
  });
}
