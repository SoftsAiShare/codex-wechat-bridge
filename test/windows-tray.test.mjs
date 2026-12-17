import test from 'node:test';
import assert from 'node:assert/strict';
import { trayAction, trayStatus } from '../src/windows-tray.mjs';
import { createDashboard } from '../src/dashboard.mjs';

test('tray sends only connection, workload and permission flags', () => {
  const state = { running: true, ready: true, wechatPaired: true, taskRunning: true, pendingMessages: 2,
    sandbox: 'workspace-write', workspace: 'private-path', threadId: 'private-session', token: 'private-token' };
  const view = trayStatus(state, 'en');
  assert.equal(view.detail, 'Busy · Queue 2 · Write');
  assert.equal(view.state, 'Connected');
  assert.equal(view.canExit, false);
  assert.doesNotMatch(JSON.stringify(view), /private|[\u4e00-\u9fff]/);
  assert.equal(trayStatus({ ...state, ready: false, connectionError: 'private-error' }).mode, 'reconnecting');
  assert.equal(trayStatus({ wechatPaired: true }).mode, 'stopped');
  assert.equal(trayStatus({ legacyOrLoginProcessRunning: true }).mode, 'login');
  assert.equal(trayStatus({}).state, '微信未绑定');
});

function service(overrides = {}, stopped = true) {
  const calls = [];
  const manage = async action => {
    calls.push(action);
    if (action === 'status') return { running: true, wechatPaired: true, ...overrides };
    if (action === 'stop') return { stopped };
  };
  return { calls, manage };
}

test('restart waits for a confirmed stop and exit never starts another bridge', async () => {
  for (const [action, running, expected] of [
    ['restart', true, ['status', 'stop', 'start']],
    ['stop', true, ['status', 'stop']],
    ['start', true, ['status']],
    ['start', false, ['status', 'start']],
    ['exit', false, ['status']],
    ['exit', true, ['status', 'stop']],
  ]) {
    const { manage, calls } = service({ running });
    await trayAction(action, manage);
    assert.deepEqual(calls, expected);
  }
  const slow = service({}, false);
  await assert.rejects(trayAction('restart', slow.manage), { code: 'bridge-stop-unconfirmed' });
  assert.deepEqual(slow.calls, ['status', 'stop']);
});

test('tray does not interrupt tasks, queued messages or login', async () => {
  for (const flags of [{ taskRunning: true }, { pendingMessages: 1 }, { running: false, legacyOrLoginProcessRunning: true }]) {
    for (const action of ['stop', 'restart', 'exit']) {
      const { manage, calls } = service(flags);
      await assert.rejects(trayAction(action, manage));
      assert.deepEqual(calls, ['status']);
    }
  }
  const unpaired = service({ wechatPaired: false, running: false });
  await assert.rejects(trayAction('start', unpaired.manage), { code: 'login-required' });
  await assert.rejects(trayAction('arbitrary-command', unpaired.manage), { code: 'unknown-management-action' });
  assert.deepEqual(unpaired.calls, ['status']);
});

test('dashboard restart shares the tray guard, waits for stop, and only returns connection flags',async t=>{
  const calls=[];
  const flags={running:true,wechatPaired:true};
  const stopped=Promise.withResolvers(),stopping=Promise.withResolvers();
  const dashboard=await createDashboard({port:0,manageFn:async(action,input)=>{
    calls.push(action);
    if(action==='status')return {...flags};
    if(action==='stop'){
      assert.equal(input.forRestart,true);
      stopping.resolve();
      return stopped.promise;
    }
    if(action==='start')return {ready:true,cliBin:'private'};
    assert.fail(action);
  }});
  t.after(dashboard.close);
  const origin='http://127.0.0.1:'+dashboard.port;
  const html=await fetch(origin).then(r=>r.text());
  assert.match(html,/id="restart" disabled>重启桥接/);
  const token=/name="csrf-token" content="([a-f0-9]+)"/.exec(html)[1];
  const post=(key=token)=>fetch(origin+'/api/restart',{method:'POST',body:'{}',
    headers:{Origin:origin,'X-CSRF-Token':key,'Content-Type':'application/json'}});
  assert.equal((await post('bad')).status,403);
  assert.deepEqual(calls,[]);
  for(const [key,value] of [['taskRunning',true],['pendingMessages',2],['activeRun',{}],['legacyOrLoginProcessRunning',true],['wechatPaired',false]]){
    flags[key]=value;
    assert.equal((await post()).status,409);
    assert.deepEqual(calls.splice(0),['status']);
    delete flags[key];
  }
  flags.wechatPaired=true;
  const first=post();
  await stopping.promise;
  assert.equal((await post()).status,409);
  assert.deepEqual(calls,['status','stop']);
  stopped.resolve({stopped:true});
  assert.deepEqual(await (await first).json(),{ready:true,recovering:false});
  assert.deepEqual(calls,['status','stop','start']);
});

test('dashboard and tray serialize changes and do not expose an HTTP quit action', async t => {
  const dashboard = await createDashboard({ port: 0, manageFn: async () => assert.fail('unexpected call') });
  t.after(dashboard.close);
  const origin = 'http://127.0.0.1:' + dashboard.port;
  const html = await fetch(origin).then(r => r.text());
  const token = /name="csrf-token" content="([a-f0-9]+)"/.exec(html)[1];
  const post = path => fetch(origin + '/api/' + path, { method: 'POST', body: '{}',
    headers: { Origin: origin, 'X-CSRF-Token': token, 'Content-Type': 'application/json' } });
  await dashboard.change(async () => {
    assert.equal((await post('start')).status, 409);
    await assert.rejects(dashboard.change(async () => {}), { code: 'dashboard-busy' });
  });
  assert.equal((await post('exit')).status, 404);
  assert.equal((await dashboard.change(() => 'released')), 'released');
});
