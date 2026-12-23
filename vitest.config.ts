# eDroid

APK manager for Android that connects to **F-Droid**, **GitHub releases**
(default user `jon44ai-svg`), and **Termux** to compile apps on-device.
Pure Java, zero dependencies, no Gradle. Package `com.jon.edroid`,
minSdk 29, targetSdk 34.

## Tabs

- **Library** — every APK you keep, grouped by package with all versions,
  canonical names (`pkg_versionName_versionCode.apk`), sha256 + signer
  recorded, installed vs library vs F-Droid/GitHub latest with update
  badges. Import via file picker, install, copy to Downloads, delete.
- **F-Droid** — syncs a repo index (default `https://f-droid.org/repo`,
  custom repos allowed): `entry.json` freshness check, gzipped
  `index-v2.json` download verified by sha256 against `entry.json`,
  streaming parse, compact catalog cached on-device (~5.6 MB for the main
  repo's 5150 apps). Search, download any version (sha256-verified against
  the index), or build an app from its `sourceCode` in Termux.
- **GitHub** — list a user's repos, browse releases, download `.apk`
  assets into the Library and `.zip` assets into Zips, compile any repo
  in Termux. **Self-update:** checks `jon44ai-svg/edroid` releases and
  offers the newer APK.
- **Build** — compile in Termux over the `RUN_COMMAND` intent, in a
  foreground session you can watch: clone-or-pull a git repo, unzip a zip
  from the Zips tab, or run a custom command. Jobs use phone memory caps
  (1 Gradle worker, 2 GB heap, Kotlin daemon cap), the Termux `aapt2`
  override, auto-detect `gradlew` vs `build.sh`, tee the full log to
  `Downloads/ApkManager/logs/`, and collect APKs into
  `Downloads/ApkManager/apks/` for one-tap import into the Library.
- **Zips** — import zips (e.g. from Downloads), copy them back to
  Downloads, inspect contents, unzip & build in Termux, delete.
  Duplicate-download names are normalised on import:
  `name (5).zip` is stored as `name.zip`, replacing the previous copy
  of that logical zip (identical bytes are detected by sha256 and kept
  as-is), so the build job, extraction cache and per-job patches stay
  stable. Existing `name__5_.zip` copies from older versions are
  migrated the same way, newest copy winning. Renamed Grayjay fork
  packages are recognised too: `Grayjay v0.7.5 zip.zip` (any
  case/space/underscore spelling, optional pitch/phone tokens,
  optional trailing `zip`, duplicate counters) is stored as
  `grayjay-pitch-phone-v0.7.5.zip`, so it reuses the warm
  `grayjay-pitch-phone` build tree instead of starting a cold one;
  non-Grayjay names are untouched.
- **Logs** — persistent in-app log (timestamped, rotated at ~1 MB) of
  downloads, syncs, installs and Termux jobs incl. exit codes; copy to
  Downloads, share, clear, view Termux build logs, and **Export logs for
  Quill** (structured bundle, schema below).
- **Bug reports (R30, separated logging layer)** — capture/send lives in
  the companion app **eDroid Logger** (`logging/`, package
  `com.jon.edroid.logger`), which updates independently
  (`logger-vX.Y.Z` releases) and hot-updates its `logging/config.json`
  in seconds with no reinstall. Screenshot/record any app (QS tiles,
  shortcuts, share target), one tap sends a single `edroid.bug/1` zip
  (media + report + fresh eDroid logs pulled via the signature-only
  `com.jon.edroid.logs` provider) to the agent. eDroid's Logs tab has
  the entry buttons; capture permissions live only in Logger, so the
  manager stays at exactly three. See `logging/README.md`.

## Log export schema (`edroid.log/1`)

Logs tab → **Export logs for Quill (.jsonl)** writes
`Downloads/ApkManager/logs/edroid-logs-YYYYMMDD-HHMMSS.jsonl` and opens
the share sheet. JSON Lines, UTF-8, one object per line:

```jsonl
{"schema":"edroid.log/1","type":"header","exported_at":"2026-12-21T15:52:03.123+02:00","app":{"name":"eDroid","version":"1.0.1","version_code":2,"package":"com.jon.edroid"},"device":{"manufacturer":"realme","model":"RMX3741","android":"14","sdk":34,"abi":"arm64-v8a"},"termux":{"installed":true,"version":"0.118.0","run_command_granted":true},"state":{"library_apks":3,"zips":1,"fdroid_catalog_apps":5150,"fdroid_repo":"https://f-droid.org/repo","github_user":"jon44ai-svg","gradle_task":"assembleDebug","build_folder_granted":true}}
{"type":"event","ts":"2026-12-21T15:50:01.004+02:00","seq":1,"session":"a1b2c3d4","level":"info","cat":"app","msg":"eDroid 1.0.1 started; …"}
{"type":"event","ts":"…","seq":2,"session":"a1b2c3d4","level":"error","cat":"termux","msg":"job git-1 exit=1\n<output tail>","data":{"job":"git-1","exit_code":1}}
{"type":"footer","events":2,"errors":1,"warnings":0}
```

Rules: `level` is `info|warn|error`; `cat` is the subsystem (`app`,
`fdroid`, `github`, `library`, `zips`, `build`, `termux`, `install`,
`copy`, `updates`, `update`, `folder`, `logs`, `error`); `data` is
optional structured detail; timestamps are ISO 8601 with offset and
millis; `seq`+`session` order events across app restarts. Termux build
logs themselves stay as plain text in `Downloads/ApkManager/logs/`
(one file per job); the export carries each job's exit code and output
tail as an event. Send the `.jsonl` file to Quill as-is.

## Permissions — exactly three

| Permission | Why |
|---|---|
| `android.permission.INTERNET` | F-Droid index/APKs, GitHub API/releases |
| `android.permission.REQUEST_INSTALL_PACKAGES` | install APKs from the library |
| `com.termux.permission.RUN_COMMAND` | run compile jobs in Termux |

No storage permission: app-private storage, SAF file pickers, MediaStore
Downloads inserts (permission-free on API 29+), and one optional
persistable SAF grant for the `Downloads/ApkManager` output folder.
No `QUERY_ALL_PACKAGES` (installed-version checks use `<queries>` for
Termux + MAIN/LAUNCHER), no notifications, no foreground service.
Verify any build with `aapt2 dump permissions edroid.apk`.

## First-run setup

1. Install `edroid.apk` (allow "install unknown apps" for your file
   manager / browser when Android asks).
2. Grant the Termux permission: **Settings → Apps → eDroid → Permissions
   → Additional permissions → Run commands in Termux environment**
   (or tap *Grant permission* in the Build tab).
3. In Termux, `allow-external-apps=true` must be set in
   `~/.termux/termux.properties` (already set on Jon's phone), and run
   `termux-setup-storage` once so build outputs reach Downloads.
4. Optional: Build tab → *Grant output folder* → pick
   `Downloads/ApkManager`, so built APKs and build logs import in one tap.
5. F-Droid tab → *Sync index* (first sync downloads the ~79 MB index,
   much less gzipped, then caches it).

## Changelog

- **v1.1.1** (2026-12-24) — GitHub releases no longer stuck: the
  per-repo release list was cached write-once for the life of the
  process, so a release published while eDroid stayed open never
  appeared (out-of-pitch showed v0.7.16 while GitHub had v0.7.18).
  Expanding a repo or re-entering the GitHub tab now refetches
  (15 s guard, cached list stays on screen meanwhile), the open
  repo shows a Refresh releases button + last-checked time, Load
  repos clears every cached list, and API GETs send
  `Cache-Control: no-cache` so GitHub's 60 s cache can't hide a
  just-published release either. Also a native-UI sweep (Jon
  screenshot of the gray system Settings dialog): all 8
  AlertDialogs (Settings, confirms, F-Droid versions, build logs,
  upload replacement/patch, build-running guards) are now
  app-styled sheets with pill buttons, the Settings Switches are
  On/Off pills, the progress bar uses app colors, and duplicate
  in-app Toasts are gone (status line only; the build-finished
  toast stays for when eDroid is backgrounded). Logger v1.0.1
  likewise: severity Spinner → chip row, confirm AlertDialog →
  app-styled sheet.
- **v1.1.0 + Logger v1.0.0** (2026-12-23, R30) — logging layer
  separated into eDroid Logger companion app (own `logger-v*`
  releases, hot-updatable `logging/config.json`, screenshot/recording
  capture, QS tiles/shortcuts/share target, one-tap `edroid.bug/1`
  bundle with fresh logs). Manager: signature-permission log provider,
  Logs-tab bug buttons, self-update filtered to `v*`/`edroid.apk` so
  Logger releases never masquerade as manager updates. Manager still
  exactly 3 permissions, same signing key.

- **v1.0.9** (2026-12-22) — renamed-zip + dead-build recovery (R27):
  Grayjay fork zips renamed by a file manager/share sheet
  (`Grayjay v0.7.5 zip.zip`, `Grayjay_v0.7.5_zip.zip`, case/space/
  underscore spellings, optional pitch/phone tokens, optional
  trailing `zip`, duplicate counters) canonicalise to
  `grayjay-pitch-phone-vX.Y[.Z].zip` / job `grayjay-pitch-phone-vX.Y[.Z]`
  / the warm `grayjay-pitch-phone` tree, including copies already
  stored under the bad name (migrated, newest wins); non-Grayjay
  names untouched. Single-flight escape hatch: a build started by
  this eDroid process can now be marked interrupted once its
  step/log heartbeat is stale (10 min with no update — Termux
  closed/killed mid-build), with a confirm-in-Termux warning; while
  the heartbeat is fresh the refusal stands, and previous-process
  builds keep their existing mark-interrupted button.
  `versionCode` reconciled (manifest 10 = `VERSION_CODE` 10; v1.0.8
  shipped manifest 9 vs code 8). 246 JVM tests.
- **v1.0.8** (2026-12-22) — warm incremental builds (R26): one
  persistent build tree per app across zip versions (version suffix
  stripped, newest previous versioned tree adopted/migrated),
  changed-files-only sync into the tree, build lock per stable
  tree, already-applied patches skipped.
- **v1.0.7** (2026-12-22) — structured log viewer + full-screen
  detail sheets (R24), Termux build lock (`flock`, exit 75), zip
  build-manifest mismatch check.
- **v1.0.6** (2026-12-22) — build-process safety (R23, from Jon's
  2026-12-22 log): single-flight builds (a second build is refused
  while one is running in Termux — two Gradle builds in one tree
  collide; a reconciled entry from before a restart can be marked
  interrupted explicitly); self-update guard (installing eDroid over
  itself while a build runs warns and defers, explicit override
  only); interrupted reconciliation (a restart/self-update no longer
  finalises a recent build as interrupted — it stays running pending
  the Termux callback/log activity, job ids are unique across
  updates, and a late callback records the real result with the
  original zip sha/duration); error excerpts keep the
  FAILURE/What-went-wrong root-cause block plus the tail (8 KB cap)
  in history and log export instead of the stack tail only;
  replacement uploads suggest a canonical target with the download
  duplicate counter stripped ("build-on-phone (4).sh" ->
  "build-on-phone.sh"). Setup-check no longer pollutes build history.
- **v1.0.5** (2026-12-22) — UI/UX polish + live build progress:
  rounded pill buttons/tabs/cards/inputs with ripple + press
  animation, tab fade/slide with staggered cards, segmented compute
  selector; a "Building now" card with pulsing dot, live elapsed
  time (ticking every second, also in history rows and the detail
  dialog) and the current step. The Termux wrapper writes
  `Downloads/ApkManager/logs/<job>.status` at each coarse step
  (hashing/extracting/building/collecting/…); eDroid polls it plus
  the build-log tail (via the output-folder grant) and infers finer
  steps (Kotlin compile phase 1/2, dex+package phase 2/2, Gradle
  tasks, cached steps). A build marked interrupted by an eDroid
  restart revives to running when the log shows Termux still
  building. New Settings dialog (header button): "Show time next
  to dates" toggle (default on, `yyyy-MM-dd HH:mm`) and an
  Animations toggle.
- **v1.0.4** (2026-12-22) — duplicate-download zip names handled:
  `name (5).zip` imports as canonical `name.zip` (replacing the
  previous copy; identical bytes detected by sha256), the build job
  name strips the counter so the Termux extraction cache and per-job
  patches keep matching, and existing `name (n).zip` / `name__n_.zip`
  copies in the store (plus their patch-job dirs) are migrated,
  newest copy winning, with the migration logged.
- **v1.0.3** (2026-12-21) — zip-hash extraction skip + persistent
  build dir, Eco/Balanced/Max compute profiles, build history,
  in-app script editor + replacement/patch upload + diff viewer.
- **v1.0.2** (2026-12-21) — build fixes from Jon's first on-device log:
  a zip containing `build-on-phone.sh` (root or project parent) now builds
  via `bash build-on-phone.sh install` (the supported entry) instead of the
  generic gradle task, and the produced APK is collected into
  `Downloads/ApkManager/apks/`; generic route invokes the wrapper as
  `bash ./gradlew` (its `#!/usr/bin/env` shebang doesn't exist in Termux —
  was exit 126) and hints at flavor tasks on failure; setup-check accepts
  `allow-external-apps = true` (spaces) and no longer false-alarms
  NOT SET; system `gradle` reported as info-only.
- **v1.0.1** — structured log export (`edroid.log/1` JSONL).
- **v1.0.0** — first release.

## Versioning

Semver: GitHub release tags `vX.Y.Z` match `versionName`; `versionCode`
increments by 1 every release. Bump both in `AndroidManifest.xml`
(and `VERSION`/`VERSION_CODE` in `ui/MainActivity.java` — a JVM test
asserts they agree), rebuild, publish a release
with the APK asset — installed copies self-update from it.

## Build

Desktop/VM (JDK 17 + Android SDK build-tools 34 + platform 34):

```bash
export JAVA_HOME=/path/to/jdk17
export ANDROID_SDK=/path/to/android-sdk
./test.sh     # JVM tests; optional arg = path to a real index-v2.json
./build.sh    # -> build/edroid.apk (debug-signed)
```

On the phone, inside Termux (uses the installed JDK/aapt2/SDK;
`tools/zipalign.py` replaces the missing Termux zipalign package):

```bash
cd ~/edroid && ./build-on-phone.sh
```

## Publish (Jon)

The repo `jon44ai-svg/edroid` already exists (empty, public). From
Termux, with this source extracted at `~/edroid`:

```bash
cd ~/edroid
git init -b main
git add -A
git commit -m "eDroid 1.0.0"
git remote add origin https://github.com/jon44ai-svg/edroid.git
git push -u origin main
```

(If the extracted source already has a `.git`, skip `git init`/commit and
just add the remote and push.) Git will ask for your GitHub username and
a personal access token as the password.

Then create the release so self-update works — on github.com:
**jon44ai-svg/edroid → Releases → Create a new release → tag `v1.0.0` →
attach `edroid.apk` → Publish**. Or with the GitHub CLI in Termux
(`pkg install gh`, `gh auth login`):

```bash
gh release create v1.0.0 ~/storage/downloads/edroid.apk \
  --repo jon44ai-svg/edroid --title "eDroid 1.0.0" \
  --notes "First release: F-Droid + GitHub + Termux compile + zips + logs. 3 permissions."
```

Alternatively, connect GitHub in Muse and select the `edroid` repo, and
Quill can push and publish for you.

## Layout

```
src/com/jon/edroid/
  model/    ApkEntry, FdroidApp, Github, VersionCmp, Names
  json/     streaming JSON reader + generic parser/writer (no org.json)
  net/      Http (progress+sha256), FdroidRepo, GithubClient
  store/    Library, ZipStore, LogStore, Settings, Downloads
  termux/   TermuxBridge (RUN_COMMAND), BuildScripts
  provider/ ApkFileProvider (install URIs, no AndroidX)
  ui/       MainActivity (6 tabs, programmatic UI)
tests/      JVM test harness (plain main, no JUnit)
tools/      zipalign.py for Termux rebuilds
```

See `PLAN.md` for the design notes.
