/* out-of-pitch service worker: app shell cache-first, runtime cache for
   CDN (ONNX Runtime) and model catalog. Model files themselves live in OPFS.
   Bug #5: the shell (navigations, index.html, models.csv, manifest) is
   network-first — stale-while-revalidate served the previous release's UI
   for a whole session after an update, so fixed bugs still looked broken.
   Hashed JS/CSS assets and the pinned ORT CDN stay cache-first. */
const CACHE = "out-of-pitch-v22";
/* Cross-origin isolation (v0.7.21, coi-serviceworker pattern): Pages
   cannot send COOP/COEP, so WASM was pinned to 1 thread. Adding the
   headers here makes the document crossOriginIsolated after one
   reload (main.ts), unlocking multi-thread WASM (capabilities.ts:
   min(4, cores)). COEP credentialless keeps no-cors thumbnails
   loading and leaves CORS fetches (ORT CDN, HF, companion) alone.
   Keep in sync with src/runtime/coi.ts (unit-tested there). */
function withCoi(response) {
  if (!response || response.type === "opaque" || response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(["./", "./index.html", "./manifest.webmanifest", "./icon.svg", "./icon-192.png", "./icon-512.png", "./icon-maskable-512.png", "./apple-touch-icon.png", "./models.csv", "./perf.json"])),
  );
  self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  );
  self.clients.claim();
});
self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // Never cache companion / media traffic.
  if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return;
  const isShell = request.mode === "navigate" ||
    url.pathname.endsWith("/") ||
    url.pathname.endsWith("/index.html") ||
    url.pathname.endsWith("/models.csv") ||
    url.pathname.endsWith("/perf.json") ||
    url.pathname.endsWith("/manifest.webmanifest");
  if (isShell) {
    // Network-first: a fresh deploy is picked up on the next load, not the
    // one after. Cache is only the offline fallback.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return withCoi(response);
        })
        .catch(() => caches.match(request).then((cached) => withCoi(cached) || caches.match("./index.html").then(withCoi))),
    );
    return;
  }
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok && (url.origin === self.location.origin || url.hostname === "cdn.jsdelivr.net")) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return withCoi(cached) || network.then(withCoi);
    }),
  );
});
