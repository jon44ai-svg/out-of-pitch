# out-of-pitch companion — Termux setup + run (zsh)
#
# Run it with:   zsh companion-termux.zsh
# Re-running is safe and fast: every step checks its cache first and skips
# work that is already done. Network steps retry with backoff and resume
# partial downloads, so a dropped connection or a killed Termux just means
# "run it again" — it continues where it left off.
#
# Env knobs:
#   AUTO_UPDATE=1  check GitHub version, update+restart if newer (default on)
#   UPDATE=1     re-download the repo tarball + upgrade yt-dlp
#   PORT=8788    companion port (also change it in PWA Settings)
#   SKIP_START=1 do setup only, don't start the server (for testing)

set -u
# NOTE: no `set -e` — each step handles its own errors so one flaky network
# call doesn't abort the whole run; failures print what to retry.

PORT="${PORT:-8787}"
CACHE="$HOME/.cache/out-of-pitch-companion"
STATE="$CACHE/state"
APP_DIR="$HOME/out-of-pitch-main"
TARBALL="$CACHE/out-of-pitch-main.tar.gz"
REPO_URL="https://github.com/jon44ai-svg/out-of-pitch/archive/refs/heads/main.tar.gz"
mkdir -p "$STATE"
export PATH="$HOME/oop-venv/bin:$HOME/.local/bin:$PATH"   # uv tools + audio-separator venv (bug #7: companion must find ~/oop-venv)

log()  { print -P "%F{cyan}[companion]%f $*"; }
ok()   { print -P "%F{green}  ok%f $*"; }
warn() { print -P "%F{yellow}  !!%f $*"; }
die()  { print -P "%F{red}FAIL%f $*"; exit 1; }

# retry <attempts> <command...> — exponential-ish backoff for network steps
retry() {
  local attempts="$1"; shift
  local i=1 delay=2
  while (( i <= attempts )); do
    "$@" && return 0
    warn "attempt $i/$attempts failed: $*"
    (( i == attempts )) && return 1
    sleep "$delay"; delay=$(( delay * 2 )); (( delay > 30 )) && delay=30
    (( i++ ))
  done
}

# ---------------------------------------------------------------- step 1: base packages
log "Step 1/5: base packages (node, curl, tar, python)"
missing=()
command -v node   >/dev/null || missing+=(nodejs-lts)
command -v curl   >/dev/null || missing+=(curl)
command -v tar    >/dev/null || missing+=(tar)
command -v python >/dev/null || missing+=(python)
if (( ${#missing[@]} )); then
  log "installing: ${missing[*]}"
  retry 3 pkg install -y "${missing[@]}" || die "pkg install failed — check network, then re-run this script (finished steps are cached)."
else
  ok "all present ($(node --version))"
fi

# ---------------------------------------------------------------- step 2: uv
log "Step 2/5: uv"
if command -v uv >/dev/null; then
  ok "uv present ($(uv --version))"
else
  # Termux package first; pip fallback. Either way the result is cached by
  # the package manager / uv itself, so restarts don't redo it.
  retry 3 pkg install -y uv || retry 3 pip install uv \
    || die "could not install uv — check network and re-run."
  command -v uv >/dev/null || die "uv installed but not on PATH; open a new Termux session and re-run."
  ok "uv installed ($(uv --version))"
fi

# ---------------------------------------------------------------- step 3: yt-dlp via uv
log "Step 3/5: yt-dlp (via uv tool, cached)"
if command -v yt-dlp >/dev/null && [[ -z "${UPDATE:-}" ]]; then
  ok "yt-dlp present ($(yt-dlp --version))"
else
  # uv caches the downloaded wheels, so retries/restarts are cheap.
  if [[ -n "${UPDATE:-}" ]]; then
    retry 3 uv tool upgrade yt-dlp || retry 3 uv tool install yt-dlp
  else
    retry 3 uv tool install yt-dlp
  fi || warn "uv tool install failed; trying pip fallback"
  if ! command -v yt-dlp >/dev/null; then
    retry 3 pip install -U yt-dlp || die "yt-dlp install failed — check network and re-run."
  fi
  ok "yt-dlp ready ($(yt-dlp --version))"
fi

# ---------------------------------------------------------------- step 4: repo code
log "Step 4/5: out-of-pitch code"
if [[ -f "$APP_DIR/companion/server.mjs" && -z "${UPDATE:-}" ]]; then
  ok "already downloaded at $APP_DIR (UPDATE=1 to refresh)"
else
  # GitHub's tarball redirect does NOT support byte ranges, so curl -C -
  # resume fails with error 33 in a retry loop (Jon, 2026-12-23). Download
  # fresh each attempt instead; the tarball is small and retries cover
  # flaky connections. Any stale partial from an older script is removed.
  rm -f "$TARBALL.part"
  retry 5 curl -fL --retry 3 --retry-all-errors --retry-delay 2 \
      -o "$TARBALL.part" "$REPO_URL" \
    || die "tarball download failed — check network, then re-run (setup steps are cached)."
  mv "$TARBALL.part" "$TARBALL"
  # Extract beside the live copy, then swap, so a kill mid-extract never
  # leaves a half-written app dir.
  rm -rf "$APP_DIR.new"
  mkdir -p "$APP_DIR.new"
  if ! tar xzf "$TARBALL" -C "$APP_DIR.new" --strip-components=1; then
    rm -f "$TARBALL"
    die "extract failed (corrupt download?) — cached tarball deleted; re-run to re-download."
  fi
  rm -rf "$APP_DIR.old"
  [[ -d "$APP_DIR" ]] && mv "$APP_DIR" "$APP_DIR.old"
  mv "$APP_DIR.new" "$APP_DIR"
  rm -rf "$APP_DIR.old"
  ok "code ready at $APP_DIR"
fi
touch "$STATE/setup-done"

# ---------------------------------------------------------------- step 4b: SCNet native separation deps
# Bug #7: SCNet 4-stem in companion mode needs only onnxruntime + numpy
# (Termux packages; PyPI has no Android wheels -- never pip these).
# Non-fatal: YouTube companion works without them, and the PWA falls
# back to browser separation.
log "Step 4b/5: SCNet companion deps (python-onnxruntime, python-numpy)"
if python3 -c "import onnxruntime, numpy" >/dev/null 2>&1; then
  ok "onnxruntime + numpy importable (SCNet companion separation ready)"
else
  retry 3 pkg install -y python-onnxruntime python-numpy \
    || warn "could not install python-onnxruntime/python-numpy; SCNet will fall back to browser separation. Re-run to retry."
  python3 -c "import onnxruntime, numpy" >/dev/null 2>&1 \
    && ok "onnxruntime + numpy ready" \
    || warn "onnxruntime/numpy still not importable; continuing (YouTube companion unaffected)."
fi

# ---------------------------------------------------------------- step 5: run
log "Step 5/5: start companion on http://localhost:$PORT"
if curl -fsS --max-time 2 "http://localhost:$PORT/health" >/dev/null 2>&1; then
  if [[ -n "${UPDATE:-}" ]]; then
    # Bug #7 follow-through: UPDATE downloaded new code, but the OLD
    # server is still the one answering. Restart it or the update is a
    # no-op and the phone keeps hitting the old /separate behaviour.
    log "UPDATE set and an old companion is running — restarting it with the new code."
    pkill -f "node companion/server.mjs" 2>/dev/null \
      || warn "could not stop the old companion automatically; Ctrl+C it in its Termux session, then re-run."
    for i in 1 2 3 4 5; do
      curl -fsS --max-time 1 "http://localhost:$PORT/health" >/dev/null 2>&1 || break
      sleep 1
    done
    if curl -fsS --max-time 1 "http://localhost:$PORT/health" >/dev/null 2>&1; then
      warn "old companion still answering on port $PORT; stop it manually, then re-run."
      exit 1
    fi
  else
    ok "already running and healthy — nothing to do. (UPDATE=1 refreshes code and restarts it.)"
    log "Open the PWA YouTube tab: https://jon44ai-svg.github.io/out-of-pitch/"
    exit 0
  fi
fi
if [[ -n "${SKIP_START:-}" ]]; then
  ok "setup complete (SKIP_START set, not starting server)"
  exit 0
fi
command -v termux-wake-lock >/dev/null && termux-wake-lock
log "starting — leave Termux running in the background; Ctrl+C stops it."
log "PWA: https://jon44ai-svg.github.io/out-of-pitch/  (YouTube tab)"
cd "$APP_DIR" || die "cannot cd to $APP_DIR"
exec env PORT="$PORT" PATH="$PATH" node companion/server.mjs

# Self-update check (Jon 2026-12-23): tell version + whether update exists.
if [[ "${AUTO_UPDATE:-1}" == 1 && -z "${UPDATE:-}" && -f "$APP_DIR/companion/VERSION" ]]; then
  CUR=$(cat "$APP_DIR/companion/VERSION")
  LATEST=$(curl -fsSL https://raw.githubusercontent.com/jon44ai-svg/out-of-pitch/main/package.json 2>/dev/null | grep -o '"version": *"[^"]*"' | head -1 | cut -d'"' -f4)
  echo "companion version: $CUR (latest: ${LATEST:-unknown})"
  if [[ -n "$LATEST" && "$LATEST" != "$CUR" ]]; then
    echo "Update available $CUR -> $LATEST, updating..."
    UPDATE=1 exec zsh "$0"
  fi
fi
