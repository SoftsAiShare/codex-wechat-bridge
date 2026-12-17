import { connectionAction } from './account.mjs';
import { languageOf } from './language.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, stat } from 'node:fs/promises';
import { launchManaged } from './watchdog.mjs';
import { Store } from './store.mjs';
import { stateDirectory } from './paths.mjs';
import { controlRequest } from './control.mjs';
import { SessionCatalog } from './sessions.mjs';
import { BridgeError } from './wechat.mjs';
import { Bridge, emptyState } from './bridge.mjs';
import { adminOperation } from './settings.mjs';
import { ensureDashboard } from './dashboard-process.mjs';
import { createCliResolver, inspectCli, checkedBin } from './windows-dependencies.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const store = new Store(stateDirectory());
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let offlineResolver;

// While online the worker owns discovery, including any manual change of CLI.
async function cliReport(current, refresh = false) {
  if (current?.cliDiscovery) {
    const report = await controlRequest(store,'cli-check',{refresh});
    if (!report) throw new BridgeError('control-request-failed');
    return report;
  }
  if (current?.cliBin) return inspectCli(current.cliBin,refresh);
  if (!offlineResolver) {
    const cfg = await store.load('config.json',{});
    offlineResolver ??= createCliResolver(cfg.codexBin);
  }
  return offlineResolver.report(refresh);
}

const offlineBin = async () => checkedBin(await cliReport(null));

async function lockAlive(name = 'bridge.lock') {
  try {
    const pid = Number(await readFile(join(store.dir, name), 'utf8'));
    if (!Number.isInteger(pid) || pid < 1) return false;
    process.kill(pid, 0); return true;
  } catch (error) { if (error.code === 'EPERM') return true; return false; }
}

async function serviceBusy() {
  return await lockAlive() || await lockAlive('bridge-watch.lock');
}

// Keep dashboard, CLI and native tray lifecycle changes in the same order.
export async function serviceAction(action, manageFn) {
  if (!['start', 'stop', 'restart', 'exit'].includes(action)) throw new BridgeError('unknown-management-action');
  const status = await manageFn('status');
  if (status.legacyOrLoginProcessRunning) throw new BridgeError('bridge-busy');
  if (action === 'start' && (status.running || status.recovering)) return;
  if (['start','restart'].includes(action) && !status.wechatPaired) throw new BridgeError('login-required');
  if (status.running || status.recovering) {
    if (status.taskRunning || status.activeRun || status.pendingMessages) throw new BridgeError('bridge-task-running-wait-before-stop');
    const result = await manageFn('stop', { forRestart:action==='restart' });
    if (!result?.stopped) throw new BridgeError('bridge-stop-unconfirmed');
  }
  if (action === 'start' || action === 'restart') {
    const started = await manageFn('start');
    if (action === 'restart') return { ready:!!started?.ready, recovering:!!started?.recovering };
  }
}

export async function manage(action, input = {}) {
  await store.init();
  if (action === 'dashboard') return ensureDashboard({ store });
  if (action === 'restart') return serviceAction('restart',manage);
  const current = await controlRequest(store);
  if (action === 'cli-check') return cliReport(current,input?.refresh === true);
  if (action === 'status') {
    const authExists = Boolean(await store.load('credentials.json', null));
    return { ...(current || { running: false }), wechatPaired: authExists,
      ...(current ? {} : { legacyOrLoginProcessRunning: await serviceBusy() }) };
  }
  if (action === 'interrupt' || action === 'background') {
    const foreground=current?.activeRun && current.activeRun.id===input?.runId;
    if (action==='background' && !foreground) return {number:null};
    if (!foreground && !current?.backgroundJobs?.some(job=>job.id===input?.runId)) return { interrupted: false };
    const result = await controlRequest(store, action, { runId: input.runId });
    if (!result) throw new BridgeError('control-request-failed');
    return result;
  }
  if (action === 'stop') {
    if (!current) return { stopped: false, message: 'No managed bridge is running.' };
    if (current.taskRunning || current.pendingMessages > 0) throw new BridgeError('bridge-task-running-wait-before-stop');
    if (!(await controlRequest(store, 'stop'))?.stopping) throw new BridgeError('bridge-stop-unconfirmed');
    // During restart, also wait for the supervisor to finish draining its worker.
    // A normal stop may return early while the network poll unwinds.
    const attempts = input?.forRestart === true ? 180 : 12;
    for (let i = 0; i < attempts; i++) {
      await sleep(500);
      if (!await serviceBusy()) return { stopped: true };
    }
    return { stopping: true, message: 'Waiting for the current network poll to stop.' };
  }
  if (current?.recovering && action !== 'sessions') throw new BridgeError('bridge-recovering');
  if (action === 'sessions') {
    const cfg = await store.load('config.json', {});
    const workspace = resolve(process.env.CODEX_WECHAT_WORKSPACE || cfg.workspace || join(root, 'workspace'));
    const state = await store.load('state.json', {});
    const catalog = new SessionCatalog({ bin:async()=>checkedBin(await cliReport(current)), workspace, connection:state.connection });
    return catalog.list({ search: input.search || null, cursor: input.cursor || null });
  }
  if (['settings', 'desktop', 'switch', 'new', 'tasks', 'account', 'connection', 'model-test', 'repair'].includes(action)) {
    if (current) {
      if (current.controlsVersion !== 2) throw new BridgeError('bridge-upgrade-restart-required');
      const result = await controlRequest(store, action, input);
      if (!result) throw new BridgeError('bridge-upgrade-restart-required');
      return result;
    }
    if (action === 'account') {
      const cfg = await store.load('config.json',{});
      const state = await store.load('state.json',emptyState());
      const workspace = resolve(state.workspace || process.env.CODEX_WECHAT_WORKSPACE || cfg.workspace || join(root,'workspace'));
      const bin = offlineBin;
      return connectionAction({ state,currentWorkspace:()=>workspace,catalog:new SessionCatalog({ bin,workspace,connection:state.connection }) },action);
    }
    if (await serviceBusy()) throw new BridgeError('bridge-busy');
    const unlock = await store.lock();
    try {
      const cfg = await store.load('config.json', {});
      const state = await store.load('state.json', emptyState());
      const workspace = resolve(process.env.CODEX_WECHAT_WORKSPACE || cfg.workspace || join(root, 'workspace'));
      const bin = offlineBin;
      const auth = action === 'tasks' ? await store.auth() : undefined;
      const bridge = new Bridge({ state, auth, getLanguage: () => languageOf(store), workspace, bin, catalog: new SessionCatalog({ bin, workspace, connection:state.connection }),
        store,
        save: value => store.save('state.json', value), log: () => {},
      });
      if (['account','connection','model-test','repair'].includes(action)) return await connectionAction(bridge,action,input);
      return await adminOperation({ action, input, store, bridge });
    } finally { await unlock(); }
  }
  if (!['start', 'login'].includes(action)) throw new BridgeError('unknown-management-action');
  if (current) return { ...current, message: 'Bridge is already running; existing pairing preserved.' };
  if (await serviceBusy()) return { running: true, message: 'A login or older bridge process is already running; do not start a duplicate.' };
  if (action === 'start' && !await store.load('credentials.json', null)) throw new BridgeError('login-required');
  if (action === 'login') {
    try { await stat(join(root, 'node_modules', 'qrcode')); }
    catch { throw new BridgeError('dependencies-missing-run-npm-ci'); }
  }
  const child = await launchManaged(store, action);
  for (let i = 0; i < 15; i++) {
    await sleep(300);
    const online = await controlRequest(store);
    if (online?.ready || online?.recovering) return online;
    if (action === 'login') {
      const port = Number(process.env.CODEX_WECHAT_LOGIN_PORT || 8787);
      try {
        const status = await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1000) });
        if (status.ok) return { loginRequired: true, loginUrl: `http://127.0.0.1:${port}`, pid: child.pid };
      } catch { /* QR generation is still in progress. */ }
    }
  }
  if (!await serviceBusy()) throw new BridgeError('bridge-start-failed-check-local-log');
  return { starting: true, pid: child.pid, ...(action === 'login' ? {
    loginUrl: `http://127.0.0.1:${process.env.CODEX_WECHAT_LOGIN_PORT || 8787}`,
  } : {}) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const action = process.argv[2];
    const input = process.argv[3] ? JSON.parse(process.argv[3]) : {};
    console.log(JSON.stringify(await manage(action, input)));
  } catch (error) {
    console.log(JSON.stringify({ error: error instanceof BridgeError ? error.code : 'management-failed' }));
    process.exitCode = 1;
  }
}
