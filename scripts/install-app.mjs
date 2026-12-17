import { cp, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { writeIcons } from './icons.mjs';
import { Store } from '../src/store.mjs';
import { stateDirectory } from '../src/paths.mjs';
import { checkWindowsDependencies } from '../src/windows-dependencies.mjs';

// Install only application files. User state stays in its existing private directory.
const source = resolve(dirname(fileURLToPath(import.meta.url)), '..');
try {
  if (process.platform !== 'win32') throw new Error('Windows installer only; on macOS/Linux use npm run open:dashboard.');
  if (!process.env.LOCALAPPDATA || !process.env.npm_execpath) throw new Error('Run npm run install:app on Windows.');
  const { code, bin: codexBin } = await checkWindowsDependencies();
  if (code) throw new Error(code === 14 ? 'Windows PowerShell or DPAPI unavailable.' :
    'Codex CLI unavailable or incomplete. Check CODEX_BIN, exec resume and app-server --stdio.');
  const store = new Store(stateDirectory()); await store.init();
  const cfg = await store.load('config.json', {});
  const target = join(process.env.LOCALAPPDATA, 'Programs', 'CodexWeChatBridge');
  if (resolve(source).toLowerCase() !== resolve(target).toLowerCase()) {
    await mkdir(target, { recursive: true });
    writeIcons('win32', target);
    const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const tray = spawnSync(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001',
      '/r:System.Web.Extensions.dll', '/win32icon:' + join(target, 'bridge.ico'), '/out:' + join(target, 'CodexWeChatTray.exe'), join(source, 'scripts', 'windows', 'Tray.cs')],
      { windowsHide: true, timeout: 30000 });
    if (tray.status !== 0) throw new Error('Cannot build Windows tray. Exit the tray app before upgrading and check .NET Framework.');
    for (const entry of ['src', 'web', 'package.json', 'package-lock.json', '.npmrc', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
      await cp(join(source, entry), join(target, entry), { recursive: true });
    }
    await mkdir(join(target, 'scripts'), { recursive: true });
    for (const entry of ['open-dashboard.ps1', 'install-desktop-shortcut.ps1']) {
      await cp(join(source, 'scripts', entry), join(target, 'scripts', entry));
    }
    const deps = spawnSync(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: target, windowsHide: true, stdio: 'inherit', timeout: 120000,
    });
    if (deps.status !== 0) throw new Error('Dependency installation failed; existing account settings were preserved.');
  }
  const shortcut = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    join(target, 'scripts', 'install-desktop-shortcut.ps1'), '-NodePath', process.execPath, '-Quiet'], {
    windowsHide: true, encoding: 'utf8', timeout: 15000,
  });
  if (shortcut.status !== 0) throw new Error('Desktop shortcut installation failed.');
  await store.save('config.json', { ...cfg, engineRoot: target, codexBin });
  console.log(JSON.stringify({ installed: true, applicationDirectory: target, desktopShortcut: true,
    dashboardUrl: 'http://127.0.0.1:8788', autostart: false }));
} catch (error) { console.error(error.message); process.exitCode = 1; }
