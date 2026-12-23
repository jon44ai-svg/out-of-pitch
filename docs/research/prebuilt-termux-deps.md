# Prebuilt Termux deps — build on VM so Jon just installs?
2026-12-23. Target: Python 3.14, Android arm64, Termux (bionic).
Deps in question: llvmlite, numba, scikit-learn, soxr, onnx-weekly,
audio-separator stack. VM: x86_64, 4 CPU, ~7GB RAM, Python 3.12,
clang present, NO docker, NO qemu-aarch64, NO NDK.

## Verdict: mostly already done for us — use TUR PyPI index first
TUR (Termux User Repository) hosts a PyPI index with prebuilt
`cp314-cp314-android_24_arm64_v8a` wheels. Verified live 2026-12-23:
- numba 0.66–0.68.1 cp314 android_24_arm64_v8a
  https://termux-user-repository.github.io/pypi/numba/
- llvmlite 0.48.0 / 0.49.0 cp314 android_24_arm64_v8a
  https://termux-user-repository.github.io/pypi/llvmlite/
- scikit-learn 1.7.0/1.9.x/1.10.0 cp314 android_24_arm64_v8a
  https://termux-user-repository.github.io/pypi/scikit-learn/
Install: `uv pip install --python ~/oop-venv/bin/python --no-deps
--extra-index-url https://termux-user-repository.github.io/pypi/
numba llvmlite scikit-learn` (uv/pip accept android tags on Termux).
Caveat: version pairing numba<->llvmlite must match (numba 0.68 needs
llvmlite 0.49-ish); pin pairs, verify import on device. Index paths
case-sensitive. This kills the llvmlite "unsupported platform: android"
build failure — no building needed at all for the three hard deps.

## Remaining gaps
- soxr: not confirmed on TUR index; stub already works (librosa ->
  resampy). Building soxr = CMake/nanobind cross-compile, medium pain,
  low value. Skip / stub.
- onnx-weekly: skip, plain onnx (pure-ish + protobuf) suffices.
- audio-separator pure deps: PyPI none-any wheels, uv --no-deps fine.

## If we must build ourselves: options ranked
1. **GitHub Actions + cibuildwheel Android** (best): cibuildwheel >=3.1
   builds `cp314-android_arm64_v8a` wheels on Linux x86_64 runner,
   drives NDK via sdkmanager, auditwheel grafts .so. PEP 738 Android
   Tier 3 since CPython 3.13. Publish wheels to GitHub Releases of
   out-of-pitch (or a wheels repo) + simple index page; Jon installs
   via uv --extra-index-url / direct URL. Effort: 0.5-1 day first
   package, hours each after. Risks: per-package build-system quirks
   (meson-python sklearn, llvmlite LLVM version pin — llvmlite needs
   exact LLVM major; building LLVM itself is the multi-hour trap TUR
   already absorbed), 16KB page alignment LDFLAGS, /system/bin/sh hack.
2. **termux-packages build system** (.deb): clone termux/termux-packages,
   `./scripts/run-docker.sh ./build-package.sh -a aarch64 <pkg>` —
   cross-compiles with patched NDK, outputs .deb for `pkg install ./x.deb`
   or apt repo. This VM has no Docker; setup-ubuntu.sh + sudo route
   exists but heavy (NDK+SDK ~several GB, 7GB RAM tight for LLVM).
   GitHub Actions is how TUR itself builds. Effort: 1-2 days setup,
   then per-package build.sh authoring. .deb pros: integrates with pkg,
   system site-packages; cons: version-locked to Termux python, apt
   repo signing/hosting if beyond single .deb files.
3. **TUR contribution**: add package to tur/ or tur-pypi-dists, their CI
   builds+hosts. Effort: PR + review latency; best long-term, not fast.
4. **QEMU aarch64 on VM**: emulate Termux userland — no docker/qemu
   installed, emulation 10-50x slow, bionic binaries need Android
   linker/namespace; termux-docker images are aarch64 rootfs requiring
   binfmt. Reject for LLVM-scale builds on 4 vCPU/7GB.
5. **Raw NDK cross-compile wheels by hand**: cibuildwheel without the
   tooling; only for tiny C extensions (soxr). Reject generally.

## bionic vs glibc / cp314 risks
- manylinux wheels NEVER work: glibc vs bionic, wrong platform tag.
  Must be android_24_arm64_v8a (API 24 = Termux baseline) cp314.
- Wheels built against generic Android CPython (cibuildwheel) vs
  Termux CPython: same ABI tag, generally import-compatible; native
  deps linked to Termux $PREFIX libs (e.g. libopenblas) may differ —
  TUR wheels are built for Termux specifically, another reason to
  prefer them. sklearn needs OpenBLAS: check TUR wheel bundling vs
  Termux python-scipy/numpy already installed (numpy 2.5.5 system).
- cp314 is new: many sdists lack cp314 support; numba/llvmlite pairing
  and numpy 2.5 ABI are the fragile triangle. Pin exact versions.
- Hosting: GitHub Releases assets + PEP 503 index via GitHub Pages
  (out-of-pitch already on Pages) — free, versioned, sha256 in notes.

## Recommended pipeline
1. Now: TUR index for numba/llvmlite/sklearn (step7 script), stub soxr,
   plain onnx. Zero building.
2. If a dep is missing/version-mismatched: GitHub Actions cibuildwheel
   workflow in out-of-pitch -> wheel -> GitHub Release -> uv install URL.
3. .deb/termux-packages only if a system-level lib is needed.
