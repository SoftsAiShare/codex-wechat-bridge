import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, readFile, writeFile, rename, unlink, open } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { BridgeError } from './wechat.mjs';

export async function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  // On Windows a concurrent dashboard read can briefly block replacement.
  for (let attempt = 0; ; attempt++) {
    try { await rename(temp, file); return; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 5) throw error;
      await delay(15 * 2 ** attempt);
    }
  }
}

function dpapi(value, decrypt = false) {
  const expression = decrypt
    ? '[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($v),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))'
    : '[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($v),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))';
  const script = `Add-Type -AssemblyName System.Security; $v=[Console]::In.ReadToEnd(); ${expression}`;
  const result = spawnSync(join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: value, encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  if (result.status !== 0 || !result.stdout.trim()) throw new BridgeError('credentials-protection-failed');
  return result.stdout.trim();
}

export class Store {
  constructor(dir) { this.dir = dir; }
  async init() { await mkdir(this.dir, { recursive: true, mode: 0o700 }); }
  async load(name, fallback) {
    try { return JSON.parse(await readFile(join(this.dir, name), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return fallback; throw new BridgeError('state-file-invalid'); }
  }
  save(name, value) { return writeJson(join(this.dir, name), value); }
  async saveAuth(auth) {
    const encoded = process.platform === 'win32'
      ? { protection: 'windows-dpapi', data: dpapi(JSON.stringify(auth)) }
      : { protection: 'file-permissions', data: auth };
    await this.save('credentials.json', encoded);
  }
  async auth() {
    const data = await this.load('credentials.json', null);
    if (!data) throw new BridgeError('login-required');
    if (data.protection === 'windows-dpapi') return JSON.parse(dpapi(data.data, true));
    if (process.platform === 'win32') throw new BridgeError('credentials-protection-invalid');
    return data.data;
  }
  async lock(name = 'bridge.lock') {
    const file = join(this.dir, name);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(file, 'wx', 0o600);
        await handle.writeFile(String(process.pid)); await handle.close();
        return async () => { await unlink(file).catch(() => {}); };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const pid = Number(await readFile(file, 'utf8'));
        if (!Number.isInteger(pid) || pid <= 0) throw new BridgeError('lock-invalid');
        try { process.kill(pid, 0); throw new BridgeError('bridge-already-running'); }
        catch (check) { if (check.code !== 'ESRCH') throw check; }
        await unlink(file);
      }
    }
    throw new BridgeError('lock-failed');
  }
}
