import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createControl } from './control.mjs';
import { Diagnostics } from './diagnostics.mjs';
import { stateDirectory } from './paths.mjs';
import { Store } from './store.mjs';

const file = fileURLToPath(import.meta.url);
const root = dirname(dirname(file));
const delays = [2000, 5000, 10000, 30000, 60000];
const terminal = new Set([
  'login-required', 'login-expired', 'credentials-protection-failed', 'credentials-protection-invalid',
  'state-file-invalid', 'lock-invalid', 'lock-failed',
  'dashboard-port-invalid',
  'wechat-http-401', 'wechat-http-403', 'untrusted-wechat-url',
]);

// The detached parent outlives the launcher. Its only child is the managed service,
// never a Codex turn. A foreground CLI keeps its usual terminal/signal behavior.
export async function launchManaged(store, action) {
  const prefix = action === 'dashboard' ? 'dashboard' : 'bridge-managed';
  const handles = [];
  try {
    for (const stream of ['stdout', 'stderr']) {
      handles.push(await open(join(store.dir, prefix + '.' + stream + '.log'), 'a', 0o600));
    }
    const child = spawn(process.execPath, [file, action], {
      cwd: root, detached: true, windowsHide: true, stdio: ['ignore', ...handles.map(h => h.fd)],
      env: { ...process.env, CODEX_WECHAT_STATE_DIR: store.dir },
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    return child;
  } finally { await Promise.all(handles.map(h => h.close())); }
}

// IPC carries only lifecycle markers and short error categories. Losing the
// parent must not take down a still healthy worker.
export function monitorWorker() {
  if (!process.connected) return;
  process.on('uncaughtExceptionMonitor', (_, origin) => {
    reportLifecycle('failure', origin === 'unhandledRejection' ? 'unhandled-rejection' : 'uncaught-exception');
  });
}

export function reportLifecycle(event, code) {
  if (process.connected) process.send({ event, code }, () => {});
}

function runWorker(action, notify) {
  const args = action === 'dashboard' ? [join(root, 'src/dashboard.mjs')] :
    [join(root, 'src/cli.mjs'), action, ...(action === 'login' ? ['--start'] : [])];
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, {
      cwd: root, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    child.on('message', notify);
    child.once('error', error => resolve({ code: error.code || 'spawn-failed' }));
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal, pid: child.pid }));
  });
}

// While no bridge is alive, temporarily own its existing lock and authenticated
// stop endpoint. A stop or tray quit during backoff must cancel the next spawn.
async function waitForRetry(store, retryAt, attempt) {
  const unlock = await store.lock();
  const abort = new AbortController();
  let close;
  try {
    close = await createControl({ store, stop: () => abort.abort(), snapshot: async () => ({
      running: false, ready: false, recovering: true, supervised: true, retryAt, attempt,
    }) });
    try { await sleep(Math.max(0, retryAt - Date.now()), undefined, { signal: abort.signal }); }
    catch (error) { if (!abort.signal.aborted) throw error; }
    return !abort.signal.aborted;
  } finally {
    try { await close?.(); } finally { await unlock(); }
  }
}

export async function supervise(action, { store = new Store(stateDirectory()), run = runWorker,
  now = Date.now, wait = waitForRetry } = {}) {
  if (!['dashboard', 'start', 'login'].includes(action)) throw new Error('Invalid service');
  const dashboard = action === 'dashboard';
  const log = new Diagnostics(store.dir);
  const record = (event, fields) => log.record(event, { service: dashboard ? 'dashboard' : 'bridge', ...fields });
  // Prevent a second launcher racing the restart timer or a worker handoff.
  const guardLock = dashboard ? 'dashboard-watch.lock' : 'bridge-watch.lock';
  let unlock;
  try { unlock = await store.lock(guardLock); }
  catch (error) {
    if (error.code !== 'bridge-already-running') throw error;
    return;
  }
  let failures = [];
  try {
    for (;;) {
      const started = now();
      let stopped = false, reason, ready = false;
      const result = await run(action, message => {
        if (message?.event === 'stop') stopped = true;
        if (message?.event === 'failure') reason = message.code;
        if (message?.event === 'paired') action = 'start';
        if (message?.event === 'ready' && !ready) {
          ready = true;
          if (failures.length) record('watchRestored', { attempt: failures.length });
        }
      });
      const ended = now();
      const { exitCode, signal, pid } = result;
      const fields = { exitCode, signal, pid, runMs: Math.max(0, ended - started) };
      if (stopped) { record('watchStopped', fields); return; }
      const code = reason || result.code || ((exitCode >>> 0) === 0xc000013a ? 'control-exit' :
        signal ? 'signal' : 'unexpected-exit');
      if (code === 'bridge-already-running' || code === 'EADDRINUSE') {
        record('watchPaused', { ...fields, code }); return;
      }
      record('watchExit', { ...fields, code });
      failures = failures.filter(at => ended - at < 600000);
      if (action === 'login' || terminal.has(code) || failures.length >= delays.length) {
        record('watchPaused', { code: failures.length >= delays.length ? 'retry-limit' : code });
        return;
      }
      const retryMs = delays[failures.length];
      failures.push(ended);
      record('watchRetry', { retryMs, attempt: failures.length });
      if (dashboard) await sleep(retryMs);
      else if (!await wait(store, ended + retryMs, failures.length)) {
        record('watchStopped'); return;
      }
    }
  } catch (error) {
    record('watchPaused', { code: error.code || 'unknown' });
    process.exitCode = 1;
  } finally { await unlock(); await log.pending; }
}

if (process.argv[1] && resolve(process.argv[1]) === file) await supervise(process.argv[2]);
