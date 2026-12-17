import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, cp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Diagnostics } from '../src/diagnostics.mjs';
import { controlRequest } from '../src/control.mjs';
import { Store } from '../src/store.mjs';
import { supervise } from '../src/watchdog.mjs';
import { trayAction, trayStatus } from '../src/windows-tray.mjs';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-watch-'));
  const store = new Store(dir);
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { store, logs: async () => (await new Diagnostics(dir).read()).rows };
}

test('exit without a stop marker is retried even for zero exit, login resumes as start, never re-pairs', async t => {
  const { store, logs } = await setup(t);
  const actions = [];
  await supervise('login', { store, wait: async () => true, run: async (action, notify) => {
    actions.push(action);
    if (actions.length === 1) { notify({ event:'paired' }); return { exitCode:0 }; }
    notify({ event:'ready' });
    notify({ event:'stop' });
    return { exitCode:0 };
  } });
  assert.deepEqual(actions, ['login','start']);
  const rows = await logs();
  assert.deepEqual(rows.map(row => row.event), ['watchExit','watchRetry','watchRestored','watchStopped']);
  assert.equal(rows[1].retryMs, 2000);
  assert.equal(rows[0].service, 'bridge');
});

test('crash loop is bounded, stale failures expire, and logs retain no arbitrary text', async t => {
  const { store, logs } = await setup(t);
  let time = Date.now(), calls = 0;
  await supervise('start', { store, now: () => time, wait: async () => true, run: async (_, notify) => {
    if (++calls === 2) time += 600001;
    if (calls > 7) { notify({event:'stop'}); return {}; }
    if (calls === 1) return { exitCode:3221225786 };
    notify({ event:'failure', code:'private-error-text' });
    return { signal:'private-signal' };
  } });
  assert.equal(calls, 7);
  const rows = await logs();
  assert.deepEqual(rows.filter(r => r.event === 'watchRetry').map(r => r.retryMs),[2000,2000,5000,10000,30000,60000]);
  assert.equal(rows[0].code,'control-exit');
  assert.equal(rows.at(-1).code,'retry-limit');
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});

test('a legacy uncertain delivery exit allows the upgraded worker to restart',async t=>{
  const {store,logs}=await setup(t);
  let attempts=0;
  await supervise('start',{store,wait:async()=>true,run:async(_,notify)=>{
    if (++attempts===1) return {exitCode:1,code:'delivery-uncertain-use-ack-delivery'};
    notify({event:'ready'});
    notify({event:'stop'});
    return {exitCode:0};
  }});
  assert.equal(attempts,2);
  assert.deepEqual((await logs()).map(r=>r.event),['watchExit','watchRetry','watchRestored','watchStopped']);
});

test('authentication, duplicate service and pre-pairing failures need intervention', async t => {
  const { store, logs } = await setup(t);
  for (const [action,code] of [['start','login-expired'],
    ['start','bridge-already-running'],['start','state-file-invalid'],['login','wechat-network'],['dashboard','EADDRINUSE']]) {
    await supervise(action, { store, run: async (_, notify) => {
      notify({event:'failure',code}); return {exitCode:1};
    }, wait: () => assert.fail('must not retry') });
    assert.equal((await logs()).at(-1).code,code);
  }
  assert.equal((await logs()).filter(row => row.event === 'watchPaused').length,5);
  await supervise('dashboard', { store, run: async (_, notify) => { notify({event:'stop'}); return {exitCode:0}; } });
  assert.equal((await logs()).at(-1).event,'watchStopped');
});

async function until(fn) {
  for (let i = 0; i < 160; i++) {
    const result = await fn();
    if (result) return result;
    await sleep(60);
  }
  assert.fail('Timed out waiting for service');
}

test('tray quit during backoff cancels through authenticated control and releases the lock', async t => {
  const { store, logs } = await setup(t);
  let calls = 0;
  const done = supervise('start', { store, run: async () => ({exitCode: ++calls}) });
  const status = await until(() => controlRequest(store));
  assert.equal(status.recovering, true);
  assert.equal(status.running, false);
  assert.equal(trayStatus(status).canStop, true);
  await assert.rejects(store.lock(), { code:'bridge-already-running' });
  await trayAction('exit', async action => {
    if (action === 'status') return status;
    assert.equal(action,'stop');
    assert.equal((await controlRequest(store,'stop')).stopping,true);
    await done;
    return { stopped:true };
  });
  assert.equal(calls,1);
  assert.equal(await controlRequest(store), null);
  await (await store.lock())();
  assert.equal((await logs()).at(-1).event,'watchStopped');
});

test('detached watchdog replaces a killed child and respects intentional stop, with no WeChat or Codex access', async t => {
  const { store, logs } = await setup(t);
  // Use the actual launcher, IPC, lock, authenticated controls and a disposable worker.
  const src = join(store.dir,'src');
  await cp(new URL('../src/',import.meta.url), src, { recursive:true });
  await writeFile(join(src,'cli.mjs'), `
    import { Store } from './store.mjs';
    import { stateDirectory } from './paths.mjs';
    import { createControl } from './control.mjs';
    import { reportLifecycle } from './watchdog.mjs';
    const store = new Store(stateDirectory());
    const unlock = await store.lock();
    const close = await createControl({ store, snapshot: async () => ({ready:true}),
      stop: async () => { reportLifecycle('stop'); await close(); await unlock(); } });
    reportLifecycle('ready');
    setTimeout(() => process.exit(2), 20000).unref();
  `);
  const { launchManaged } = await import(pathToFileURL(join(src,'watchdog.mjs')));
  const guard = await launchManaged(store,'start');
  t.after(async () => {
    if (guard.exitCode === null && !guard.signalCode) {
      guard.kill('SIGKILL');
      await controlRequest(store,'stop').catch(() => {});
    }
  });
  const running = () => until(async () => {
    const status = await controlRequest(store);
    if (status?.ready) return status;
  });
  const first = await running();
  assert.equal(String(first.pid), await readFile(join(store.dir,'bridge.lock'),'utf8'));
  assert.notEqual(first.pid,guard.pid);
  process.kill(first.pid, 'SIGKILL');
  const second = await running();
  assert.notEqual(first.pid, second.pid);
  assert.equal((await controlRequest(store,'stop')).stopping,true);
  await until(() => guard.exitCode !== null);
  assert.equal(guard.exitCode, 0);
  assert.equal(await controlRequest(store), null);
  const rows = await logs();
  assert.deepEqual(rows.map(row => row.event), ['watchExit','watchRetry','watchRestored','watchStopped']);
  assert.equal(rows[0].pid,first.pid);
  assert.ok(rows[0].exitCode != null || rows[0].signal === 'SIGKILL');
});

test('a dashboard crash restores its tray, a normal dashboard close ends supervision', async t => {
  const { store, logs } = await setup(t);
  const src = join(store.dir,'src');
  await cp(new URL('../src/', import.meta.url), src, { recursive:true });
  // Exercise the actual dashboard server and shutdown code without a visible tray or a fixed port.
  const dashboard = join(src,'dashboard.mjs');
  await writeFile(dashboard, (await readFile(dashboard,'utf8')).replace(
    'createDashboard({ store, port });', 'createDashboard({ store, port: 0 });'));
  await writeFile(join(src,'windows-tray.mjs'), `
    import { existsSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    export function attachTray({dashboard,root}) {
      const marker = join(root,'test-tray');
      if (existsSync(marker)) {
        setTimeout(() => dashboard.close(), 50);
      } else {
        writeFileSync(marker, String(process.pid));
        setTimeout(() => process.exit(3), 50);
      }
    }
  `);
  const { launchManaged } = await import(pathToFileURL(join(src,'watchdog.mjs')));
  const guard = await launchManaged(store,'dashboard');
  t.after(() => { if (guard.exitCode === null) guard.kill('SIGKILL'); });
  await until(() => guard.exitCode !== null);
  assert.equal(guard.exitCode,0);
  const rows = await logs();
  assert.deepEqual(rows.map(r => r.event), ['watchExit','watchRetry','watchRestored','watchStopped']);
  assert.ok(rows.every(row => row.service === 'dashboard'));
  assert.equal(rows[0].exitCode,3);
  assert.notEqual(rows[0].pid,rows.at(-1).pid);
});
