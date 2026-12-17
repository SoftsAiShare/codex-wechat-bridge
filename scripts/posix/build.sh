#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
version=$(node -p 'require("./package.json").version')
arch=$(node -p 'process.arch')
os=$(uname -s)
case "$os-$arch" in
  Darwin-arm64) platform=macos-arm64 ;;
  Linux-x64) platform=ubuntu-x64 ;;
  *) echo "Unsupported build host: $os $arch" >&2; exit 1 ;;
esac
name="CodexWeChatBridge-$version-$platform"
out="$PWD/dist"
mkdir -p "$out"
build=$(mktemp -d)
folder="$build/$name"
if [ "$os" = Darwin ]; then
  bundle="$folder/Codex WeChat Bridge.app"
  target="$bundle/Contents/Resources"
else
  target="$folder/app"
fi
mkdir -p "$target/runtime" "$target/src" "$target/web"
cp package.json package-lock.json LICENSE THIRD_PARTY_NOTICES.md "$target/"
cp src/*.mjs src/command-embeddings.json "$target/src/"
cp web/index.html web/app.css web/app.js web/i18n.js "$target/web/"
cp scripts/posix/desktop.mjs "$target/"
runtime=$(node -p 'process.execPath')
cp "$runtime" "$target/runtime/node"
cp "$(dirname "$runtime")/../LICENSE" "$target/runtime/LICENSE"
chmod 755 "$target/runtime/node"
npm ci --prefix "$target" --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund
if [ "$os" = Darwin ]; then
  node scripts/icons.mjs darwin "$build/icons"
  iconutil -c icns "$build/icons/Bridge.iconset" -o "$target/Bridge.icns"
  cp "$build/icons"/tray-*.png "$target/"
  cp scripts/posix/install.sh "$folder/Install.command"
  chmod 755 "$folder/Install.command"
  mkdir -p "$bundle/Contents/MacOS"
  clang -arch arm64 -mmacosx-version-min=13.0 -O2 -fobjc-arc -fblocks -framework Cocoa scripts/posix/mac-tray.m -o "$target/CodexWeChatTray"
  codesign --force --sign - --timestamp=none "$target/CodexWeChatTray"
  clang -arch arm64 -mmacosx-version-min=13.0 -O2 scripts/posix/mac-main.c -o "$bundle/Contents/MacOS/CodexWeChatBridge"
  cat > "$bundle/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>CodexWeChatBridge</string>
<key>CFBundleIdentifier</key><string>com.github.softsaishare.codex-wechat-bridge</string>
<key>CFBundleIconFile</key><string>Bridge.icns</string>
<key>CFBundleName</key><string>Codex WeChat Bridge</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>$version</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>LSMinimumSystemVersion</key><string>13.0</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
  plutil -lint "$bundle/Contents/Info.plist"
  codesign --force --sign - --timestamp=none "$bundle"
  codesign --verify --strict "$bundle"
  ditto -c -k --keepParent "$folder" "$out/$name.zip"
else
  node scripts/icons.mjs linux "$target"
  cp scripts/posix/ubuntu-tray.py "$target/"
  cp scripts/posix/install.sh "$folder/install.sh"
  cp scripts/posix/ubuntu-launch.sh "$target/codex-wechat-bridge"
  chmod 755 "$folder/install.sh" "$target/codex-wechat-bridge"
  tar -czf "$out/$name.tar.gz" -C "$build" "$name"
fi
