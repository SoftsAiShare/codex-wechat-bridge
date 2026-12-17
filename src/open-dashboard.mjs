import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { manage } from './manage.mjs';
import { stateDirectory } from './paths.mjs';
import { Store } from './store.mjs';
import { findCodex } from './windows-dependencies.mjs';

async function prepareWindowsLaunch() {
  const cfg = await new Store(stateDirectory()).load('config.json', {});
  if (!cfg.workspace && !process.env.CODEX_WECHAT_WORKSPACE) {
    await mkdir(fileURLToPath(new URL('../workspace/', import.meta.url)), { recursive: true });
  }
  const { bin } = await findCodex(cfg.codexBin);
  if (bin) process.env.CODEX_WECHAT_AUTO_BIN = bin;
  else process.env.CODEX_WECHAT_CLI_MISSING = '1';
}

try {
  if (process.platform === 'win32') await prepareWindowsLaunch();
  const { dashboardUrl } = await manage('dashboard');
  const url = new URL(dashboardUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Unexpected dashboard URL');
  if (process.argv.includes('--no-browser')) process.exit(0);
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', dashboardUrl] : [dashboardUrl];
  const child = spawn(command, args, { shell: false, detached: true, windowsHide: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  child.unref();
  console.log(`Opened ${dashboardUrl}`);
} catch (error) { console.error('Cannot open dashboard. Run npm run dashboard and open the returned local URL.'); process.exitCode = 1; }
