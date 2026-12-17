import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { stateDirectory } from '../src/paths.mjs';
import { manage } from '../src/manage.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = process.env.CODEX_BIN || 'codex';
const run = args => {
  const result = spawnSync(bin, args, { cwd: root, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30000 });
  if (result.status !== 0) throw new Error(`Codex plugin command failed: ${args.slice(0, 3).join(' ')}`);
  return JSON.parse(result.stdout);
};

try {
  const store = new Store(stateDirectory()); await store.init();
  const cfg = await store.load('config.json', {});
  let codexBin = process.env.CODEX_BIN || cfg.codexBin;
  if (!codexBin && process.platform === 'win32') {
    const found = spawnSync('where.exe', ['codex'], { encoding: 'utf8', windowsHide: true });
    codexBin = found.stdout?.split(/\r?\n/).find(path => /\.exe$/i.test(path.trim()))?.trim();
  }
  await store.save('config.json', { ...cfg, engineRoot: root, ...(codexBin ? { codexBin } : {}) });
  const registered = run(['plugin', 'marketplace', 'list', '--json']);
  const existing = registered.marketplaces?.find(x => x.name === 'codex-wechat-local');
  if (existing && resolve(existing.root).toLowerCase() !== root.toLowerCase()) throw new Error('Marketplace name is already used by another directory');
  if (!existing) run(['plugin', 'marketplace', 'add', root, '--json']);
  const result = run(['plugin', 'add', 'codex-wechat@codex-wechat-local', '--json']);
  const dashboard = await manage('dashboard');
  let desktopShortcut = false;
  if (process.platform === 'win32') {
    const shortcut = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', 'install-desktop-shortcut.ps1'), '-Quiet'], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    desktopShortcut = shortcut.status === 0;
  }
  console.log(JSON.stringify({ installed: true, plugin: 'codex-wechat@codex-wechat-local', dashboardUrl: dashboard.dashboardUrl, desktopShortcut, result }));
} catch (error) { console.error(error.message); process.exitCode = 1; }
