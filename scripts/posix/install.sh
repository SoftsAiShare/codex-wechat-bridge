#!/bin/bash
set -eu
cd "$(dirname "$0")"
if [ "$(uname -s)" = Darwin ]; then
  source_app="Codex WeChat Bridge.app"
  launcher="Contents/MacOS/CodexWeChatBridge"
  dest="$HOME/Applications/$source_app"
  marker="Contents/Resources/package.json"
else
  source_app=app
  launcher=codex-wechat-bridge
  dest="$HOME/.local/opt/codex-wechat-bridge"
  marker=package.json
fi
if [ "$(id -u)" = 0 ]; then
  echo 'Please run this installer as your regular user, without sudo.' >&2
  exit 1
fi
if [ -e "$dest" ] && ! grep -q '"name": "codex-wechat-bridge"' "$dest/$marker"; then
  echo "Installation location is already in use: $dest" >&2
  exit 1
fi
"$source_app/$launcher" --check
mkdir -p "$(dirname "$dest")"
if [ "$(uname -s)" = Darwin ]; then
  /usr/bin/ditto "$source_app" "$dest"
else
  mkdir -p "$dest" "$HOME/.local/bin" "$HOME/.local/share/applications"
  cp -R "$source_app/." "$dest/"
  ln -sfn "$dest/$launcher" "$HOME/.local/bin/codex-wechat-bridge"
  cat > "$HOME/.local/share/applications/codex-wechat-bridge.desktop" <<ENTRY
[Desktop Entry]
Type=Application
Name=Codex WeChat Bridge
Name[zh_CN]=微信桥接管理
Exec="$dest/$launcher"
Icon=$dest/bridge.png
Terminal=false
Categories=Utility;
ENTRY
fi
echo "Installed: $dest"
exec "$dest/$launcher" "$@"
