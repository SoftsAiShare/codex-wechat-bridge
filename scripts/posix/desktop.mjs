// Installed next to src/ in the app resources. Never write inside the signed app.
import { dirname, join, isAbsolute, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { Store } from './src/store.mjs';
import { stateDirectory } from './src/paths.mjs';
import { findCodex } from './src/windows-dependencies.mjs';

function fail(message) {
  console.error(message);
  if (!process.argv.includes('--check') && !process.argv.includes('--no-browser')) {
    if (process.platform === 'darwin') {
      spawnSync('/usr/bin/osascript', ['-e', 'display alert "Codex WeChat Bridge" message ' + JSON.stringify(message)]);
    } else if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
      spawnSync('notify-send', ['Codex WeChat Bridge', message]);
    }
  }
  process.exit(1);
}

const store = new Store(stateDirectory());
const cfg = await store.load('config.json', {});
const paths = new Set([...(process.env.PATH || '').split(delimiter).filter(isAbsolute),
  join(homedir(), '.local/bin'), join(homedir(), '.npm-global/bin'),
  '/opt/homebrew/bin', '/usr/local/bin', '/snap/bin', '/usr/bin', '/bin']);
process.env.PATH = [...paths, dirname(process.execPath)].join(delimiter);
const { bin } = await findCodex(cfg.codexBin);
if (!bin && process.argv.includes('--check')) fail('找不到可用的 Codex CLI。请安装或更新 codex，确认支持 exec resume 和 app-server，也可用 CODEX_BIN 指定完整路径。');
if (process.argv.includes('--check')) process.exit(0);

await store.init();
const workspace = cfg.workspace || join(homedir(), 'CodexWeChatWorkspace');
if (!cfg.workspace) await mkdir(workspace, { recursive: true, mode: 0o700 });
if ((bin && cfg.codexBin !== bin) || !cfg.workspace) {
  await store.save('config.json', { ...cfg, ...(bin ? {codexBin:bin} : {}), workspace });
}
if (bin) process.env.CODEX_WECHAT_AUTO_BIN = bin;
else process.env.CODEX_WECHAT_CLI_MISSING = '1';
if (process.platform === 'linux' && (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY ||
    ![...paths].some(dir => existsSync(join(dir, 'xdg-open'))))) process.argv.push('--no-browser');
if (process.argv.includes('--no-browser')) {
  const { manage } = await import('./src/manage.mjs');
  const result = await manage('dashboard');
  console.log(result.dashboardUrl);
} else {
  await import('./src/open-dashboard.mjs');
}
