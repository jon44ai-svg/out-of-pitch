# Grayjay YouTube plugin as the PWA's YouTube source — research

Date: 2026-12-23. Question: Jon wants out-of-pitch's YouTube source to be "the same
sources Grayjay uses, depend on them only for YouTube" — Grayjay's YouTube plugin as
source provider, everything else (upload, separation, pitch) local.

Evidence base: Jon's Grayjay fork at `~/workspace/grayjay-pitch/repo` (branch
`pitch-shift`, v0.7.8), which contains a checked-out copy of the YouTube plugin, plus
the app's plugin engine source and docs in the same tree.

## TL;DR

- The plugin is a **4.3 MB plain-JavaScript file** (`YoutubeScript.js`, v379) plus a
  config JSON, hosted at `https://plugins.grayjay.app/Youtube/YoutubeConfig.json`.
  It is **not** a library you import; it is a script written against host-injected
  globals (`source`, `http`, `bridge`, `domParser`, `utility`, model classes).
- It **cannot run in a browser PWA**: its HTTP API is *synchronous* and needs custom
  headers/User-Agents/cookies that browsers forbid, and every YouTube/InnerTube/
  googlevideo endpoint it calls is CORS-blocked from a PWA origin. The media URLs
  themselves also can't be fetched cross-origin by the PWA.
- It **can plausibly run in a small Node companion server** with bridge shims
  (sync HTTP via a worker/`Atomics.wait` or by pre-fetching, jsdom, stub `bridge`).
  The script already embeds its own JSDOM and BotGuard/PO-token machinery, and it
  offloads signature-cipher solving to FUTO's `solver.grayjay.app` /
  `solutions.grayjay.app` services — which is both a convenience and a hard external
  dependency.
- Even then, the pragmatic v1 is: **PWA + localhost companion**, companion does
  YouTube resolution + audio download (plugin-host shim first choice to honor "same
  sources as Grayjay", yt-dlp as fallback), PWA does upload/separation/pitch locally.
  Biggest blocker is not code — it's that YouTube access via unofficial clients is a
  moving target (PO tokens, SABR-only formats, cipher rotation), so whatever resolves
  YouTube will break periodically and needs an update channel.

---

## 1. How Grayjay plugins work

### Where the plugin lives

- In the fork, plugins are git submodules under `app/src/{stable,unstable}/assets/sources/<name>`
  (`.gitmodules`: `../plugins/youtube.git`, i.e.
  `https://gitlab.futo.org/videostreaming/plugins/youtube`). The **stable** youtube
  submodule dir is empty in this checkout; the **unstable** one is populated:
  `app/src/unstable/assets/sources/youtube/` containing `YoutubeConfig.json`,
  `YoutubeUnstableConfig.json`, `YoutubeScript.js` (4,321,807 bytes, ~15,654 lines),
  `plugin.d.ts`, icons, `LICENSE` (**AGPL-3.0**).
- The config's `sourceUrl` is `https://plugins.grayjay.app/Youtube/YoutubeConfig.json`
  (unstable: `.../YoutubeUnstable/YoutubeConfig.json`), `scriptUrl: ./YoutubeScript.js`,
  `version: 379`. So the canonical distribution is: fetch config JSON from
  plugins.grayjay.app, then the script next to it; the app checks `sourceUrl` for
  updates and verifies `scriptSignature`/`scriptPublicKey` (see `docs/Script Signing.md`
  and `plugin-development.md` in the repo root).
- Config declares: `packages: ["Http", "Utilities", "DOMParser"]`,
  `packagesOptional: ["Browser"]`, `allowEval: false`, an `allowUrls` allowlist
  (youtube.com, youtubei.googleapis.com, `.googlevideo.com`, accounts.google.com,
  sponsor.ajay.app, returnyoutubedislikeapi.com, `solver.grayjay.app`,
  `solutions.grayjay.app`, …), an `authentication` block (login URL + cookies/headers
  to harvest), a captcha block, and ~45 user `settings` (e.g. `useTvSamsung`,
  `useIOSProducer`, `useVisionOS` default **true**; `useUMP` default **false**;
  `detect_session_pot` default true).

### Host globals the script expects

The app runs plugins in V8 (`app/src/main/java/com/futo/platformplayer/engine/V8Plugin.kt`)
after injecting, in order, `app/src/main/assets/scripts/polyfil.js`,
`app/src/main/assets/scripts/source.js` (31.5 KB: the model classes + the `source`
object skeleton), and package objects. The YouTube script then assigns methods onto
`source` (`source.enable`, `source.search`, `source.getContentDetails`, …) and uses:

| Global | Provided by | What the YT script uses |
|---|---|---|
| `source` | `assets/scripts/source.js` | It *implements* `enable(conf, settings, saveStateStr)`, `search`, `getContentDetails(url, useAuth, simplify, forceUmp, options)`, pagers, etc. |
| `http` | `engine/packages/PackageHttp.kt` | **Synchronous** `http.GET/POST/request/requestWithBody(url, headers, useAuthClient)` → `{isOk, code, body, headers}`; `http.batch()` for concurrency; `http.newClient(useAuth)` cookie-jar clients. 78 call sites in the script. Docs: `docs/packages/packageHttp.md` ("Requests are synchronous"). |
| `bridge` | `engine/packages/PackageBridge.kt` | `bridge.toast` (62×), `bridge.devSubmit` (72×), `bridge.isLoggedIn`, `bridge.renewAuth`, `bridge.log`, `bridge.buildVersion/buildPlatform/buildSpecVersion`, `bridge.hasPackage("Browser")`, `bridge.getHardwareCodecs`, `bridge.supportedFeatures`, `bridge.setTimeout/clearTimeout/sleep`. |
| `domParser` | `engine/packages/PackageDOMParser.kt` | `domParser.parseFromString` (1× — most parsing is regex/JSON; the script embeds its own JSDOM, see below). |
| `utility` | `engine/packages/PackageUtilities.kt` | `utility.md5` (as `utility.md…`), `utility.toBase64`. |
| `browser` (optional) | `engine/packages/PackageBrowser.kt` | Only if the optional `Browser` package is present (`USE_BROWSER = bridge.hasPackage("Browser")`); script has a non-browser path. |
| Model classes | `assets/scripts/source.js` | `PlatformVideoDetails`, `PlatformVideo`, `PlatformAuthorLink`, `PlatformID`, `Thumbnails`, `UnMuxVideoSourceDescriptor`, `VideoSourceDescriptor`, `AudioUrlRangeSource`, `HLSSource`, `UMPSource`, `RequestModifier`, `ContentPager`/`VideoPager`/…, `Language`, exception types (`ScriptException`, `ScriptLoginRequiredException`, `AgeException`, …), plus globals `config`, `log()`, `console`. |
| `packageJSDOM` | `engine/packages/PackageJSDOM.kt` + `assets/scripts/JSDOM.js` (3.5 MB) | Host JSDOM for running YouTube player JS / BotGuard attestation. The YT script also carries embedded JSDOM-ish code (`currentJSDOM`). |

`plugin.d.ts` in the plugin folder is the IDE-facing declaration of this surface.

### What `getContentDetails` returns for audio

Returns a `PlatformVideoDetails` whose `.video` is normally an
`UnMuxVideoSourceDescriptor` with `videoSources[]` and `audioSources[]`
(built by `extractAdaptiveFormats_VideoDescriptor` in `YoutubeScript.js` ~line 9905).
Each audio entry is a `YTAudioSource extends AudioUrlRangeSource` with fields:

- `name` — client prefix + track display name or codec, e.g. `"IOS opus"`,
  `"Samsung TV English (US) original"`, plus `" [Normalized]"` for DRC variants
- `url` — direct `*.googlevideo.com/videoplayback?...` URL, already
  signature/n-parameter deciphered (`decryptUrl`/`decryptUrlN`), with `cpn` nonce
  appended and, on the POT path, `&pot=<poToken>` appended
- `bitrate` — bits/sec from the InnerTube adaptive format
- `container` — MIME type before `;`, e.g. `audio/webm`, `audio/mp4`
- `codec` — from `codecs="…"`, e.g. `opus`, `mp4a.40.2`
- `duration` (s), `language`, `original` (bool, original vs dubbed track),
  `itagId`, `initStart/initEnd/indexStart/indexEnd` (DASH byte ranges),
  `audioChannels`, and `contentLength` (bytes, attached after construction)
- `getRequestModifier()` → `YTRequestModifier`: rewrites `Range` header into a
  `range=` query param, adds `rn=` request counter, and sets per-client
  `User-Agent` (and Origin/Referer/Sec-Fetch for WEB) — i.e. **the URL alone is not
  the whole story; playback/download requests are expected to go through this
  modifier.**

Notably absent: **`audioSampleRate` is dropped.** InnerTube adaptive formats carry it
(the script references `audioSampleRate` 3× elsewhere), but
`extractAdaptiveFormats_VideoDescriptor` does not copy it into the audio source
object, and `AudioUrlSource` in `source.js` has no such field. A bitrate chooser UI
built on plugin output gets bitrate/container/codec/size/duration/language/original —
sample rate must be inferred from codec/itag (see §3) or probed after download.

Sources are merged from several InnerTube clients, name-prefixed accordingly:
WEB (watch-page initial data), ANDROID (21.03.36), ANDROID_VR (Quest 3, 1.65.10),
TVHTML5/Samsung TV, IOS, IOS_PRODUCER, VISIONOS — the `clients` table near the top of
the script. With default settings the TV/iOS-Producer/VisionOS clients are enabled;
`useUMP` (SABR/UMP descriptor instead of plain adaptive formats) defaults **off**, so
the default result is plain direct-URL audio sources. Jon's fork consumes exactly
this: `forkTranscriptionMediaUrl()` in
`app/src/main/java/com/futo/platformplayer/fragment/mainactivity/main/VideoDetailView.kt:2855`
picks `audioSources.filterIsInstance<IAudioUrlSource>().maxByOrNull { it.bitrate }`.

### The hidden machinery (why the script is 4.3 MB)

- **Cipher solving:** signature + `n`-parameter deciphering by extracting functions
  from YouTube's player JS (`prepareCipher(jsUrl)`, `eval`/`new Function` on player
  code inside JSDOM), with a remote fallback: POST the player code to
  `https://solver.grayjay.app/jobs`, cache hits from
  `https://solutions.grayjay.app/<md5>`. So the plugin depends on FUTO-operated
  services at runtime.
- **PO tokens:** BotGuard attestation VM (`interpreterJavascript…privateDoNotAccessOrElseSafeScriptWrappedValue`,
  `refreshPOTMinter()`, `potState`), session-POT detection, `pot=` appended to
  stream URLs. This is the current YouTube anti-bot gate.
- **SABR/UMP:** a full UMP (Unified Media Protocol) client path (`UMPSource`,
  protobuf parsing) for when YouTube only offers SABR streaming; off by default,
  increasingly forced by YouTube per-client.
- SponsorBlock, ReturnYouTubeDislike, DeArrow, Harbor home fallback, auth renewal,
  age-gate handling via TVHTML5-embedded client, etc.

## 2. Can it run outside Grayjay?

### In a browser PWA: no (three independent blockers)

1. **Synchronous HTTP.** The plugin's entire control flow assumes `http.GET` returns
   the response (`docs/packages/packageHttp.md`). Browsers have no sync `fetch`;
   sync XHR exists but is deprecated, blocked on the main thread in practice, and
   still subject to CORS and forbidden headers. Grayjay's own browser dev portal
   proves the point: `app/src/main/assets/devportal/dev_bridge.js` runs plugin JS in
   the browser but proxies every package call (`http`, `bridge`, …) via **synchronous
   XHR to the phone's DevServer** (`http://<phone-ip>:11337/dev`), where the app
   executes them. There is no supported standalone-browser mode.
2. **CORS + forbidden headers.** The script calls `www.youtube.com/youtubei/v1/*`,
   `youtubei.googleapis.com`, `suggestqueries-clients6.youtube.com`,
   `*.googlevideo.com`, `solver.grayjay.app` — none send CORS headers for arbitrary
   PWA origins. It also must set `User-Agent` (spoofing ANDROID/IOS/TV clients),
   `Origin`/`Referer`/`Sec-Fetch-*`, and manage auth cookies — all forbidden or
   impossible from browser JS. InnerTube client impersonation is the whole mechanism;
   a browser can't impersonate.
3. **Media download.** Even if resolution worked, fetching the googlevideo audio URL
   into the PWA (for separation) is cross-origin without CORS; `<audio>` playback
   tricks don't give you bytes for DSP. A service worker doesn't fix any of this.

What breaks first in a browser: the very first `http.GET` to youtube.com (CORS),
before cipher/PO-token issues are even reached.

### In a Node companion server: plausible, with shims

Node removes blockers 2–3 (no CORS, arbitrary headers, cookie jars). Remaining work
is emulating the host:

- **Sync HTTP shim** — the hard part. Options: (a) run the plugin in a
  `worker_threads` worker and implement `http.*` with `Atomics.wait` + a
  SharedArrayBuffer mailbox to the main thread doing `fetch` (well-trodden pattern,
  ~150–250 lines); (b) use a synchronous HTTP client in-process (e.g. spawn `curl`
  per request — ugly but works; or `sync-request`-style native deps). Batch API
  (`http.batch()…execute()`) and `newClient` cookie jars must be emulated too.
- **`source.js` + `polyfil.js`** can be loaded almost verbatim (they're plain JS
  model classes); stub `bridge` (toast/log/isLoggedIn→false/buildVersion/
  hasPackage→false/supportedFeatures→[]), `domParser` via jsdom, `utility`
  (md5/base64 via Node crypto), `config` from the fetched config JSON, settings
  defaults from config. `setTimeout` exists natively (script checks for it).
- **JSDOM/BotGuard:** script embeds much of this; host `packageJSDOM` may still be
  touched on some paths — needs a spike to see. BotGuard PO-token minting runs
  YouTube's attestation JS in JSDOM; in Node that's the same environment class as
  Grayjay's V8+JSDOM, so it has a real chance of working, but it's the most fragile
  piece (timing/environment fingerprinting).
- **Solver dependency:** cipher solving may call `solver.grayjay.app` /
  `solutions.grayjay.app`. Works from Node (plain HTTPS), but it's FUTO
  infrastructure — availability/terms are out of Jon's control, and heavy use from a
  non-Grayjay client is a gray area. Local `prepareCipher` may suffice for many
  player versions; the remote solver is the fallback when local extraction fails.
- **Auth:** skip login in v1 (`useAuth=false`, `bridge.isLoggedIn()=false`):
  no age-restricted/member/premium formats, no 256 kbps AAC. That matches "depend on
  them only for YouTube" minimalism and avoids credential handling.
- **License:** plugin is AGPL-3.0. Fetching and executing the unmodified script at
  runtime from plugins.grayjay.app (like Grayjay does) is very different from
  vendoring/modifying it into the repo; if out-of-pitch ever redistributes a modified
  plugin or a hosted service built on it, AGPL obligations kick in. Personal/local
  use: fine. Keep the script fetched-at-runtime, not committed.

What breaks first in Node: most likely PO-token/BotGuard minting or a cipher-solver
miss on a new player version — i.e. the same things that break Grayjay itself,
fixed by FUTO shipping plugin v380+. The update channel is: re-fetch config+script
from plugins.grayjay.app on startup (respecting version), exactly like the app.

## 3. Audio formats YouTube actually offers via this path

From the adaptive formats the plugin surfaces (itag table cross-checked against
community references, e.g. https://gist.github.com/aokin1999/185d4ed9079f4c482bd456316db5bb79;
bitrates are nominal/VBR and drift over time — the UI must display the *reported*
`bitrate`/`contentLength`, not hardcode):

| itag | Container | Codec | Bitrate | Sample rate | Notes |
|---|---|---|---|---|---|
| 251 | audio/webm | Opus | ~128–160 kbps VBR | 48 kHz | Best free audio; default pick for separation |
| 250 | audio/webm | Opus | ~70 kbps VBR | 48 kHz | |
| 249 | audio/webm | Opus | ~50 kbps VBR | 48 kHz | |
| 140 | audio/mp4 | AAC-LC (`mp4a.40.2`) | ~128 kbps | 44.1 kHz | Most compatible; ~16 kHz lowpass |
| 139 | audio/mp4 | HE-AAC | ~48 kbps | 44.1 kHz | Low-bandwidth fallback, not always offered |
| 141 | audio/mp4 | AAC-LC | ~256 kbps | 44.1 kHz | Premium/YT Music only — needs auth; not in v1 |
| 256/258 | audio/mp4 | AAC (5.1) | ~192/384 kbps | 48 kHz | Surround, rare (movies); `audioChannels` > 2 |

Plus per-source variants the UI must handle: multiple clients returning the *same*
itag (dedupe by itag+language+original, prefer… any; URLs differ), dubbed audio
tracks (`language`, `original=false` — default-filter to original), DRC
"[Normalized]" duplicates (`isDrc`), and live streams (HLS, no finite
`contentLength` — exclude from separation v1).

Chooser UI design implications:

- Columns available from plugin output: codec, container, bitrate (kbps), size
  (MB, from `contentLength`), language/original, client prefix. Sample rate is
  **not** provided — infer: Opus ⇒ 48 kHz, AAC ⇒ 44.1 kHz (256/258 ⇒ 48 kHz), and
  label it as inferred, or probe the downloaded file header before separation.
- Sensible defaults: highest-bitrate Opus (251) for separation quality; AAC 140 as
  compatibility fallback. Everything is lossy ≤ ~160 kbps — there is no lossless or
  320 kbps option to offer, and the UI should say so rather than imply otherwise.
- Download must apply the request modifier semantics (range as query param, `rn`,
  client User-Agent) or googlevideo may 403/throttle; byte-range chunking works
  (Jon's fork already proved parallel range downloads against these URLs).

## 4. Recommended v1 architecture

```
PWA (GitHub Pages)                localhost companion (Node, optional)
┌─────────────────────────┐       ┌──────────────────────────────────────┐
│ upload file ────────────┼──┐    │ POST /resolve {url}                  │
│ model manager (CSV)     │  │    │   └─ plugin host shim: fetch config  │
│ separation (ONNX WASM/  │  │    │      + script from plugins.grayjay.  │
│   WebGPU), pitch shift  │  │    │      app, run source.getContent-     │
│ bitrate chooser UI      │◄─┼────┤      Details, return audioSources[]  │
└─────────────────────────┘  │    │ POST /download {source} → audio bytes│
                             └───►│   (request-modifier headers, ranges) │
                                  │ fallback: yt-dlp subprocess          │
                                  └──────────────────────────────────────┘
```

- **PWA alone** handles upload → separate → pitch with zero YouTube dependency.
  YouTube input is an optional enhancement gated on the companion being reachable
  (`GET http://localhost:<port>/health`); UI explains how to start it. This matches
  "depend on them only for YouTube": no companion ⇒ no YouTube, everything else works.
- **Companion, option A (plugin host shim)** — honors Jon's "same sources Grayjay
  uses" literally: same script, same clients, same format list as his fork, updates
  arrive by re-fetching from plugins.grayjay.app. Cost: sync-HTTP worker shim +
  host-global stubs + BotGuard/JSDOM unknowns.
- **Companion, option B (yt-dlp fallback)** — `yt-dlp -J` for format list,
  `yt-dlp -f <itag>` for download. Battle-tested, self-updating, but a different
  source stack than Grayjay (different client mix, PO-token provider plugins may be
  needed: https://github.com/yt-dlp/yt-dlp/wiki/PO-Token-Guide/2e8c3a347e92138c56d416016a298c71d50f959d),
  and it's a Python binary dependency. Best used as automatic fallback when the
  plugin path fails, behind the same `/resolve` + `/download` API so the PWA can't
  tell the difference.
- **Do not** put YouTube resolution in GitHub Actions / a hosted backend: datacenter
  IPs get bot-walled/PO-token-gated hardest, it centralizes ToS exposure, and media
  proxying through a server is the legally riskiest shape. Localhost companion keeps
  it personal-use, same posture as Grayjay/yt-dlp on Jon's own machine/phone.

### Effort estimates (agent work, excluding Jon's test cycles)

| Piece | Estimate |
|---|---|
| Spike: load config+script in Node worker, stub globals, sync-HTTP via Atomics, call `getContentDetails` on one video, print audioSources | 2–4 h (go/no-go gate) |
| Companion API (`/health`, `/resolve`, `/download` with modifier headers + range chunks, script auto-update + cache) | 3–5 h |
| yt-dlp fallback behind same API + format-list normalization | 1.5–3 h |
| PWA bitrate chooser (dedupe, original-track filter, size/bitrate display, companion detection + offline state) | 2–3 h |
| Hardening: error taxonomy (age-gate, live, region, 403-retry with fresh resolve), tests with recorded fixtures | 2–4 h |

### Risks

- **Breakage cadence:** YouTube rotates player cipher, PO-token enforcement, and
  SABR rollout per client (web clients are already SABR-only; TV/VisionOS/iOS-
  Producer/android_vr still yield direct URLs — that's why the plugin enables
  them). Expect periodic total breakage until FUTO ships a plugin update (they do,
  frequently — v379 and counting) or yt-dlp updates. Mitigation: dual-path
  (plugin + yt-dlp), auto-update both, clear error UI.
- **FUTO solver dependency:** `solver.grayjay.app`/`solutions.grayjay.app` are
  FUTO-run; if they rate-limit or shut down, cipher solving degrades. No SLA, and
  using them from a non-Grayjay client is uncontracted.
- **ToS/legal:** downloading YouTube audio violates YouTube ToS (same as Grayjay/
  yt-dlp personal use). Keep it local, personal, no hosted proxy, no redistribution
  of the AGPL plugin script; fetch at runtime. Premium/age-gated content stays out
  of v1 (no auth).
- **CORS/mixed-content:** PWA on HTTPS (GitHub Pages) calling `http://localhost`
  is allowed as potentially-trustworthy in Chromium/Firefox, but Private Network
  Access preflights apply — companion must answer `Access-Control-Allow-Private-Network: true`
  and CORS for the Pages origin. On Jon's phone, "localhost companion" means
  Termux/Node on-device or his PC on LAN — LAN (non-localhost) HTTP from an HTTPS
  PWA *is* mixed-content blocked; plan for on-device or desktop use, or serve the
  PWA from the companion itself as an alternative origin.
- **PO tokens:** if enforcement reaches the TV/VisionOS clients, direct URLs may
  start 403ing without a minted token; the plugin's BotGuard minter is the bet, and
  it's the least certain part of the Node port.

## Bottom line

Recommended: **PWA + optional localhost Node companion; companion hosts the actual
Grayjay YouTube plugin script (fetched at runtime from plugins.grayjay.app) behind a
sync-HTTP worker shim, with yt-dlp as automatic fallback; PWA does everything else
locally.** Biggest blocker: not the shim code — it's YouTube's anti-bot moving
target (PO tokens/SABR/cipher) plus dependence on FUTO's solver service; the design
must assume periodic breakage and make updating/falling back one click. A pure
browser-PWA implementation is not viable at all (sync HTTP + CORS + forbidden
headers), so don't spend time attempting it.
