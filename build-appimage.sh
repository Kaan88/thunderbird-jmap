#!/bin/bash
# Build the Linux AppImage from the packaged tarball (./mach package output).
# Usage: ./build-appimage.sh path/to/thunderbird-*.linux-x86_64.tar.xz
# APPIMAGE_RUNTIME can name a runtime file, else appimagetool downloads the newest one.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
TARBALL="${1:?pass the path to the packaged Thunderbird tarball}"
APPDIR="work/AppDir"
[ -f "$TARBALL" ] || { echo "tarball not found: $TARBALL" >&2; exit 1; }
command -v appimagetool >/dev/null || { echo "appimagetool not installed" >&2; exit 1; }

rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/lib" "$APPDIR/usr/share/applications"
tar -xf "$TARBALL" -C "$APPDIR/usr/lib"
mv "$APPDIR/usr/lib/thunderbird" "$APPDIR/usr/lib/thunderbird-jmap"
VERSION="$(sed -n 's/^Version=//p' "$APPDIR/usr/lib/thunderbird-jmap/application.ini")"
[[ "$VERSION" =~ ^[0-9][a-zA-Z0-9.]*$ ]] || { echo "Invalid Thunderbird version: $VERSION" >&2; exit 1; }
BUILD="$(sed -n 's/^BuildID=//p' "$APPDIR/usr/lib/thunderbird-jmap/application.ini")"
[[ "$BUILD" =~ ^[0-9]{14}$ ]] || { echo "Invalid build ID: $BUILD" >&2; exit 1; }
OUT="work/thunderbird-jmap-$VERSION-$BUILD-x86_64.AppImage"
# Bundle the AI assistant add-on: Thunderbird installs distribution/extensions/*.xpi into new profiles.
XPI="$(ai-assistant/build.sh | tail -1)"
mkdir -p "$APPDIR/usr/lib/thunderbird-jmap/distribution/extensions"
cp "ai-assistant/$XPI" "$APPDIR/usr/lib/thunderbird-jmap/distribution/extensions/ai-assistant@thunderbird-jmap.xpi"
# Native helper for "Claude on this computer"; AppRun registers it for the user at start.
mkdir -p "$APPDIR/usr/share/ai-assistant-native"
cp ai-assistant/native/host.js ai-assistant/native/mcp-bridge.js ai-assistant/native/install.sh "$APPDIR/usr/share/ai-assistant-native/"
install -m755 packaging/AppRun "$APPDIR/AppRun"
cp packaging/thunderbird-jmap.desktop "$APPDIR/"
cp packaging/thunderbird-jmap.desktop "$APPDIR/usr/share/applications/"
cp packaging/thunderbird-jmap.png "$APPDIR/"

ARCH=x86_64 appimagetool ${APPIMAGE_RUNTIME:+--runtime-file "$APPIMAGE_RUNTIME"} "$APPDIR" "$OUT"
echo "Built $OUT"
