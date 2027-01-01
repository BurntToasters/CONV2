#!/bin/sh
# PATCHELF hook for linuxdeploy: keeps the FFmpeg sidecars byte-identical.
# linuxdeploy sets an rpath on every ELF in usr/bin, which breaks the bundled
# checksum the app enforces at startup.
# Failure modes:
#  1. A sidecar is rewritten: verify-packaged-ffmpeg.cjs --require fails the build.
#  2. Another binary is skipped: only the two exact sidecar names are matched.
#  3. A read-only query is swallowed: only --set-rpath is skipped.
#  4. No patchelf is found: exit 127 so linuxdeploy stops.
set -eu

for target do :; done
case "${target##*/}" in
  conv2-ffmpeg | conv2-ffprobe)
    if [ "$1" = "--set-rpath" ]; then exit 0; fi
    ;;
esac

# Prefer the patchelf inside linuxdeploy, as it would without this hook.
real="${APPDIR:-}/usr/bin/patchelf"
if [ -z "${APPDIR:-}" ] || [ ! -x "$real" ]; then
  real="$(command -v patchelf)" || {
    echo "appimage-patchelf: patchelf not found" >&2
    exit 127
  }
fi
exec "$real" "$@"
