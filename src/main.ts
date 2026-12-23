import { App } from "./ui/app";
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
  const hadController = !!navigator.serviceWorker.controller;
  let bannerShown = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || bannerShown) return;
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
