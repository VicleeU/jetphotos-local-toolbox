#!/bin/bash
# 生成公开发布用 DMG（仅 Apple Silicon / macOS arm64），不覆盖 /Applications 里的已安装版本
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="$(node -p "require('./package.json').version")"
APP="dist/mac-arm64/图片试车台.app"
DMG="dist/jetphotos-local-toolbox-${VERSION}-macOS-arm64.dmg"

export ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
export ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"

npx electron-builder --mac dir
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"

STAGING="$(mktemp -d /tmp/jp-dmg-stage.XXXXXX)"
trap 'rm -rf "$STAGING"' EXIT
mkdir -p "$STAGING/图片试车台"
ditto "$APP" "$STAGING/图片试车台/图片试车台.app"
ln -s /Applications "$STAGING/图片试车台/Applications"

rm -f "$DMG"
hdiutil create \
  -volname "图片试车台 ${VERSION}" \
  -srcfolder "$STAGING/图片试车台" \
  -ov -format UDZO \
  "$DMG" >/dev/null

hdiutil verify "$DMG" >/dev/null
shasum -a 256 "$DMG" | awk '{print $1}' > "${DMG}.sha256"

echo "DMG: $DMG"
ls -lh "$DMG"
cat "${DMG}.sha256"
