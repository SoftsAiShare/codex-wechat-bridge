#!/bin/bash
set -euo pipefail
repo="$PWD"
version=$(node -p 'require("./package.json").version')
testdir=$(mktemp -d)
export CODEX_WECHAT_STATE_DIR="$testdir/state"
export CODEX_HOME="$testdir/codex-home"
mkdir -p "$CODEX_HOME"
export CODEX_WECHAT_DASHBOARD_PORT=18788
cd "$testdir"
if [ "$(uname -s)" = Darwin ]; then
  name="CodexWeChatBridge-$version-macos-arm64"
  ditto -x -k "$repo/dist/$name.zip" .
  install="$testdir/$name/Install.command"
  app="$HOME/Applications/Codex WeChat Bridge.app"
  target="$app/Contents/Resources"
else
  name="CodexWeChatBridge-$version-ubuntu-x64"
  tar -xzf "$repo/dist/$name.tar.gz"
  install="$testdir/$name/install.sh"
  app="$HOME/.local/opt/codex-wechat-bridge"
  target="$app"
fi
test ! -e "$app"
if CODEX_BIN="$testdir/missing" "$install" --no-browser; then
  echo 'Expected missing dependency failure' >&2
  exit 1
fi
test ! -e "$app"
cat > "$testdir/old-cli" <<'EOF'
#!/bin/sh
if [ "$1" = --version ]; then echo "codex-cli 0.114.0"; else exit 1; fi
EOF
chmod +x "$testdir/old-cli"
if CODEX_BIN="$testdir/old-cli" "$install" --no-browser; then
  echo 'Expected incompatible CLI failure' >&2
  exit 1
fi
test ! -e "$app"
npm install --prefix "$testdir/check" --ignore-scripts --no-audit --no-fund @openai/codex@0.177.4
export CODEX_BIN="$testdir/check/node_modules/.bin/codex"
"$CODEX_BIN" --version
"$install" --no-browser
if [ "$(uname -s)" = Darwin ]; then
  test -s "$target/Bridge.icns"
  test "$(plutil -extract CFBundleIconFile raw "$app/Contents/Info.plist")" = Bridge.icns
  iconutil -c iconset "$target/Bridge.icns" -o "$testdir/test.iconset"
  test -s "$testdir/test.iconset/icon_512x512@2x.png"
  codesign --verify --strict "$app"
  "$app/Contents/MacOS/CodexWeChatBridge" --no-browser
else
  test -s "$target/bridge.png"
  grep -Fx "Icon=$target/bridge.png" "$HOME/.local/share/applications/codex-wechat-bridge.desktop"
  "$HOME/.local/bin/codex-wechat-bridge" --no-browser
fi
cd "$target"
"$target/runtime/node" "$repo/scripts/verify-desktop.mjs"
emit_models() {
  "$target/runtime/node" --input-type=module -e "import {trayStatus} from './src/windows-tray.mjs'; for(const lang of ['zh-CN','en']) console.log(JSON.stringify(trayStatus({running:true,ready:true,taskRunning:lang==='en'},lang)))"
}
if [ "$(uname -s)" = Darwin ]; then
  codesign --verify --strict ./CodexWeChatTray
  test "$(emit_models | ./CodexWeChatTray --self-test | grep -c '^verified$')" = 2
else
  emit_models | timeout 20 dbus-run-session -- /usr/bin/python3 "$repo/scripts/posix/test-tray.py" "$target/ubuntu-tray.py"
fi
"$target/runtime/node" --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
const origin = 'http://127.0.0.1:18788';
const {status,settings} = await (await fetch(origin+'/api/state')).json();
assert.equal(status.wechatPaired,false);
assert.equal(settings.sandbox,'read-only');
const html = await (await fetch(origin)).text();
const csrf = /name="csrf-token" content="([a-f0-9]+)"/.exec(html)[1];
assert.ok((await fetch(origin+'/i18n.js')).ok);
assert.match(html,/id="logs"/);
assert.match(html,/id="account"/);
assert.equal((await fetch(origin+'/api/account')).status,403);
const account = await fetch(origin+'/api/account',{ headers:{ 'X-CSRF-Token':csrf } });
assert.ok(account.ok);
const report = await account.json();
assert.equal(report.cli,true);
assert.equal(report.credential,'missing');
assert.ok(report.providers.includes('openai'));
assert.equal((await fetch(origin+'/api/model-test',{method:'POST'})).status,403);
assert.equal((await fetch(origin+'/api/logs')).status,403);
const logs = await fetch(origin+'/api/logs',{ headers:{ 'X-CSRF-Token':csrf } });
assert.ok(logs.ok);
assert.ok(Array.isArray((await logs.json()).rows));
const { Bridge, emptyState } = await import('./src/bridge.mjs');
const bridge = new Bridge({ state:emptyState() });
for (const language of ['zh-CN','en']) {
  assert.equal((await bridge.command('/h',language)).split('\n').length,6);
  assert.ok((await bridge.command('/help',language)).includes('/permission confirm'));
}
for (const language of ['en','zh-CN']) {
  const response = await fetch(origin+'/api/language', { method:'POST', headers:{ Origin:origin, 'Content-Type':'application/json', 'X-CSRF-Token':csrf }, body:JSON.stringify({language}) });
  assert.ok(response.ok);
  assert.equal((await (await fetch(origin+'/api/state')).json()).language,language);
}
assert.ok((await fetch(origin)).ok);
assert.ok(Array.isArray((await (await fetch(origin+'/api/sessions')).json()).items));
assert.ok((await QRCode.toBuffer('local-test')).length > 100);
console.log(process.platform, process.arch, process.version, 'packaged dashboard, sessions and QR OK');
NODE
