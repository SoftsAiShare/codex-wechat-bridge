import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDirectory } from './paths.mjs';
import { AppServerClient } from './sessions.mjs';
import { Store } from './store.mjs';
import { BridgeError } from './wechat.mjs';

// The installer and launcher must choose the same executable. Never search the download directory.
export async function candidates(env, saved) {
  if (env.CODEX_BIN) return [env.CODEX_BIN];
  const paths = new Set(saved ? [saved] : []);
  for (const entry of (env.PATH || '').split(delimiter)) {
    const dir = entry.replace(/^"|"$/g, '');
    if (isAbsolute(dir)) paths.add(join(dir, 'codex.exe'));
  }
  if (env.LOCALAPPDATA) {
    const desktop = join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
    const versions = await readdir(desktop, { withFileTypes: true }).catch(() => []);
    for (const entry of versions) {
      if (entry.isDirectory()) paths.add(join(desktop, entry.name, 'codex.exe'));
    }
    paths.add(join(desktop, 'codex.exe'));
  }
  return [...paths];
}

function output(bin, args) {
  const result = spawnSync(bin, args, {
    cwd: homedir(), windowsHide: true, shell: false, encoding: 'utf8', timeout: 5000,
  });
  return result.status === 0 ? result.stdout : '';
}

const execute = promisify(execFile);
const options = { cwd:homedir(), windowsHide:true, timeout:8000, maxBuffer:2*1024*1024 };
async function textOutput(bin, args) {
  try { return (await execute(bin,args,options)).stdout; } catch { return ''; }
}

export function schemaFeatures(request, turns) {
  if (!Array.isArray(request?.oneOf)) return null;
  const methods = new Set(request.oneOf.flatMap(entry => entry.properties?.method?.enum ?? []));
  if (!methods.has('thread/read')) return null;
  const history = methods.has('thread/turns/list');
  const user = turns?.definitions?.ThreadItem?.oneOf?.find(item => item.properties?.type?.enum?.includes('userMessage'));
  return { history, models:methods.has('model/list'), usage:methods.has('account/rateLimits/read'),
    desktop:history && !!user?.properties?.clientId && ['add','list','delete'].every(name => methods.has('thread/queue/'+name)) };
}

// Read the CLI's own protocol description. No login, model turn or queue write.
async function protocol(bin) {
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(),'codex-wechat-schema-'));
    await execute(bin,['app-server','generate-json-schema','--experimental','--out',dir],options);
    const json = async path => JSON.parse(await readFile(join(dir,path),'utf8'));
    return schemaFeatures(await json('ClientRequest.json'),await json('v2/ThreadTurnsListResponse.json').catch(()=>null));
  } catch { return null; }
  finally { if (dir) await rm(dir,{recursive:true,force:true,maxRetries:2}).catch(()=>{}); }
}

async function inspect(bin) {
  const version = /^codex-cli\s+(\d+\.\d+\.\d+[\w.+-]*)/m.exec(await textOutput(bin,['--version']))?.[1] ?? null;
  const result = { bin, version, code:11, features:null };
  if (!version) return result;
  const help = await textOutput(bin,['--no-daemon','exec','--help']);
  result.code = 12;
  if (!help.includes('--json') || !help.includes('--skip-git-repo-check') ||
      !(await textOutput(bin,['--no-daemon','exec','resume','--help'])).includes('codex exec resume')) return result;
  const client = new AppServerClient({ bin, cwd:homedir(), timeoutMs:8000 });
  result.code = 13;
  try {
    await client.connect();
    const loaded = await client.request('thread/loaded/list',{ limit:1 });
    if (!Array.isArray(loaded?.data)) return result;
  } catch { return result; }
  finally { client.close(); }
  result.code = 0;
  result.features = await protocol(bin);
  return result;
}

const cache = new Map();
export async function inspectCli(bin, refresh = false) {
  if (!bin) return { code:10, bin:null, version:null, features:null };
  const info = await stat(bin).catch(()=>null);
  if (!info && isAbsolute(bin)) return { code:10, bin, version:null, features:null };
  const stamp = [info?.size,info?.mtimeMs,info?.ino].join('/');
  const entry = cache.get(bin);
  if (entry?.stamp === stamp && (entry.running || (!refresh && entry.until > Date.now()))) return entry.promise;
  const next = { stamp, running:true };
  next.promise = inspect(bin).then(result => {
    next.running = false;
    next.until = Date.now() + (result.code || !result.features ? 30000 : 600000);
    return result;
  });
  cache.set(bin,next);
  return next.promise;
}

export async function probe(bin) { return (await inspectCli(bin)).code; }

function score(report) {
  const features = report.features;
  return features ? Object.values(features).filter(Boolean).length : -1;
}

function compare(a,b) {
  const capability = score(a)-score(b) || Number(!!a.features?.desktop)-Number(!!b.features?.desktop);
  if (capability) return capability;
  const [left,preA] = a.version.split('-'), [right,preB] = b.version.split('-');
  return left.localeCompare(right,'en',{numeric:true}) || Number(!preA)-Number(!preB) ||
    a.version.localeCompare(b.version,'en',{numeric:true});
}

export async function chooseCodex(paths, check = inspectCli) {
  let best, failure = {code:10};
  for (const bin of new Set(paths)) {
    if (typeof bin !== 'string' || !isAbsolute(bin)) continue;
    const report = await check(bin);
    if (report.code) {
      if (report.code > failure.code) failure = report;
      continue;
    }
    if (!best || compare(report,best) > 0) best = report;
  }
  return best ?? {code:failure.code, failedBin:failure.bin};
}

export async function checkWindowsDependencies() {
  // Windows credential storage needs DPAPI in Windows PowerShell.
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const dpapi = output(shell, ['-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -AssemblyName System.Security -ErrorAction Stop; [Security.Cryptography.ProtectedData]::Protect([byte[]](1),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser).Length']);
  if (!(Number(dpapi) > 0)) return { code: 14 };
  const cfg = await new Store(stateDirectory()).load('config.json', {});
  return findCodex(cfg.codexBin);
}

export async function findCodex(saved, {env=process.env,platform=process.platform,check=inspectCli,current} = {}) {
  const windows = platform === 'win32';
  const paths = windows ? await candidates(env,saved) : env.CODEX_BIN ? [env.CODEX_BIN] : [
    saved, ...(env.PATH || '').split(delimiter).filter(isAbsolute).map(dir=>join(dir,'codex')),
    ...(platform === 'darwin' ? ['/Applications/Codex.app/Contents/Resources/codex',
      '/Applications/ChatGPT.app/Contents/Resources/codex'] : []),
  ];
  if (current && !env.CODEX_BIN) paths.unshift(current);
  return chooseCodex(paths.filter(bin => typeof bin === 'string' && isAbsolute(bin) &&
    (!windows || /\.exe$/i.test(bin)) && existsSync(bin)),check);
}

export function checkedBin(report) {
  if (report.code || !report.bin) throw new BridgeError('codex-start-failed');
  return report.bin;
}

// The launcher passes a hint, never an override. Desktop updates can replace
// the versioned directory while the watchdog and bridge are still running.
export function createCliResolver(saved, {env=process.env, platform=process.platform, check=inspectCli} = {}) {
  const pinned = env.CODEX_BIN;
  let current = pinned || env.CODEX_WECHAT_AUTO_BIN || saved;
  let scan, selected = false;
  async function search(refresh) {
    if (pinned) return { ...await check(pinned,refresh), pinned:true };
    const cached = selected && !refresh ? await check(current) : null;
    if (cached?.code === 0) return cached;
    const reports = new Map();
    const best = await findCodex(saved,{env,platform,current,check:async bin=>{
      const report = bin===current && cached ? cached : await check(bin,refresh);
      reports.set(bin,report);
      return report;
    }});
    if (!best.code) {
      current = best.bin;
      selected = true;
      return best;
    }
    selected = false;
    return reports.get(best.failedBin) || {bin:null,version:null,code:10,features:null};
  }
  function report(refresh=false) {
    // A manual rescan arriving during a regular check must still run once.
    if (scan && (!refresh || scan.refresh)) return scan.promise;
    const previous = scan?.promise;
    const entry = scan = {refresh};
    entry.promise = Promise.resolve(previous).then(()=>search(refresh)).finally(()=>{
      if (scan===entry) scan=null;
    });
    return entry.promise;
  }
  return {
    get current() { return current; },
    report,
    async bin() { return checkedBin(await report()); },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = (await checkWindowsDependencies()).code; }
  catch { process.exitCode = 15; }
}
