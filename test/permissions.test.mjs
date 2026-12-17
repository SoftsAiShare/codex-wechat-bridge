import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { Store } from '../src/store.mjs';
import { adminOperation, runtimeSettings } from '../src/settings.mjs';
import { codexArgs } from '../src/codex.mjs';
import { parsePermission } from '../src/permissions.mjs';
import { runDueTask } from '../src/tasks.mjs';
import { trayStatus } from '../src/windows-tray.mjs';
import { createDashboard } from '../src/dashboard.mjs';

async function setup(t, sandbox = 'read-only') {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-permission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  await store.save('config.json', { model: 'old', codexBin: 'custom', sandbox });
  const calls = [], replies = [];
  let now = Date.now(), id = 0;
  const create = (state = { ...emptyState(), threadId: 'one' }) => new Bridge({
    state, store, auth: { ownerUserId: 'paired-user' }, workspace: dir, clock: () => now,
    save: data => store.save('state.json', data), log: () => {},
    api: { send: async (_, item, text) => replies.push(text) },
    run: async input => { calls.push(input); return { text: 'done', threadId: input.threadId }; },
  });
  const bridge = create();
  const send = async (text, owner = 'paired-user') => {
    const n = replies.length;
    await bridge.ingest({ msgs: [{ message_id: ++id, message_type: 1, from_user_id: owner,
      item_list: [{ type: 1, text_item: { text } }] }] });
    await bridge.drain();
    return replies[n];
  };
  const request = async (text = '/permission write') => {
    const start = replies.length;
    const warning = await send(text);
    const batch = replies.slice(start);
    assert.equal(batch.length,3);
    assert.match(warning,/2 分钟|2 minutes/);
    assert.doesNotMatch(warning,/\/permission (confirm|cancel)/);
    assert.match(batch[1],/^\/permission confirm \d{6}$/);
    assert.equal(batch[2],'/permission cancel');
    return batch[1];
  };
  const settings = input => adminOperation({ action: 'settings', store, bridge, input });
  return { bridge, calls, send, request, replies, create, store, dir, settings, advance: ms => { now += ms; } };
}

test('the warning precedes both copyable commands, and only the owner reply grants access', async t => {
  const {bridge,request,send,replies,dir,calls} = await setup(t);
  await request('/permission full 24h');
  assert.match(replies[0],/工作区以外[\s\S]*1440 分钟[\s\S]*定时任务[\s\S]*第一条确认授权，第二条取消/);
  assert.ok(replies[0].includes(dir));
  assert.equal((await bridge.getSettings()).sandbox,'read-only');
  assert.match(await send(replies[2]),/已取消/);
  assert.match(await send(replies[1]),/无效/);
  assert.equal(calls.length,0);
});

test('a failed warning never sends a code and a restarted queue cannot disclose it', async t => {
  const {bridge,send,store,create,replies} = await setup(t);
  let attempts = 0, interrupted;
  bridge.api.send = async () => {
    interrupted=await store.load('state.json');
    attempts++;
    throw new Error('delivery uncertain');
  };
  await send('/permission network');
  assert.equal(attempts,1);
  const saved = await store.load('state.json');
  assert.equal(bridge.pendingPermission,null);
  assert.equal(saved.queue.length,0);
  assert.equal(saved.replyCache,undefined);
  assert.equal(interrupted.queue[0].status,'sending');
  assert.doesNotMatch(JSON.stringify(interrupted),/\/permission confirm \d{6}/);
  await create(interrupted).drain();
  assert.equal(interrupted.replyCache,undefined);
  assert.equal(interrupted.queue.length,0);
  assert.equal(replies.length,0);
});

test('an expired request is not offered after a slow warning', async t => {
  const {bridge,send,replies,advance} = await setup(t);
  bridge.api.send = async (_,item,text) => { replies.push(text); advance(120000); };
  await send('/permission write');
  assert.equal(replies.length,2);
  assert.match(replies[1],/申请已失效/);
  assert.equal((await bridge.getSettings()).sandbox,'read-only');
});

test('only the owner may request, confirm or revoke access, without a model call', async t => {
  const { bridge, send, request, store, calls } = await setup(t);
  assert.equal(await send('/permission write', 'other'), undefined);
  assert.match(await send('/查看当前访问权限'), /只读/);
  const confirm = await request('/允许修改当前工作目录中的文件');
  assert.equal(await send(confirm, 'other'), undefined);
  assert.equal((await bridge.getSettings()).sandbox, 'read-only');
  assert.match(await send(confirm), /长期有效/);
  assert.match(await send(confirm), /无效/);
  assert.equal(await send('/permission read', 'other'), undefined);
  assert.equal((await bridge.getSettings()).sandbox, 'workspace-write');
  assert.match(await send('/切换为只读模式'), /只读/);
  assert.equal((await bridge.getSettings()).sandbox, 'read-only');
  const cfg = await store.load('config.json');
  assert.equal(cfg.codexBin, 'custom');
  assert.equal(cfg.model, 'old');
  assert.equal(cfg.chatGrant, undefined);
  assert.deepEqual(cfg.permissionHistory.map(x => x.sandbox), ['workspace-write', 'read-only']);
  assert.deepEqual(Object.keys(cfg.permissionHistory[0]).sort(), ['at', 'expiresAt', 'sandbox', 'source']);
  assert.equal(bridge.state.threadId, 'one');
  assert.equal(calls.length, 0);
});

test('pending confirmations expire, cannot be guessed repeatedly, and do not survive changes', async t => {
  const { send, request, advance, settings, create, bridge } = await setup(t);
  for (const invalidate of [
    () => advance(120000), () => send('/permission cancel'), () => send('/permission confirm 000000'),
    () => send('/new'), () => settings({ model: 'changed' }), () => send('/permission read'),
  ]) {
    const code = await request();
    await invalidate();
    assert.match(await send(code), /无效/);
  }
  assert.match(await create().command(await request()), /无效/);
  const code = await request();
  bridge.state.workspace = join(bridge.workspace, 'elsewhere');
  assert.match(await send(code), /无效/);
  assert.equal((await bridge.getSettings()).sandbox, 'read-only');
});

test('temporary access replaces previous write and expires across restart without a timer', async t => {
  const { bridge, send, request, settings, store, create, advance, dir } = await setup(t, 'workspace-write');
  bridge.getLanguage = async () => 'en';
  assert.match(await send(await request('/allow workspace write for 30 minutes')), /Beijing time/);
  assert.match(await send('/status'), /write until/);
  const expiry = (await bridge.getSettings()).expiresAt;
  await settings({ model: 'changed', workspace: dir });
  const cfg = await store.load('config.json');
  assert.equal(cfg.sandbox, 'read-only');
  assert.equal(cfg.chatGrant.expiresAt, expiry);
  assert.equal(runtimeSettings(cfg, dir, 'other').sandbox, 'read-only');
  assert.equal(runtimeSettings(cfg, join(dir, 'sub'), 'paired-user').sandbox, 'read-only');
  const restart = create(await store.load('state.json'));
  advance(30 * 60000 - 1);
  assert.equal((await restart.getSettings()).sandbox, 'workspace-write');
  advance(1);
  assert.equal((await restart.getSettings()).sandbox, 'read-only');
  assert.equal((await restart.getSettings()).model, 'changed');
});

test('invalid durations and unsupported modes stay local and never enable write', async t => {
  const { bridge, calls, send } = await setup(t);
  for (const arg of ['write 0m', 'write 25h', 'write -5m', 'write 20', 'full 0m', 'network 25h', 'full forever', 'network -3m', 'danger-full-access', 'confirm 123', 'write 2h\nedit']) {
    assert.match(await send('/permission ' + arg), /\/permission/);
    assert.equal(bridge.pendingPermission, undefined);
  }
  assert.equal(parsePermission('/permission write 24h').minutes, 1440);
  assert.equal(parsePermission('允许修改当前工作目录中的文件30分钟').minutes, 30);
  assert.equal(parsePermission('如何切换为只读模式？'), null);
  assert.equal(parsePermission('切换为只读模式？'), null);
  assert.equal(parsePermission('explain /permission write 30m'), null);
  assert.equal(calls.length, 0);
});

test('recheck after session lookup and after waiting, without changing a running turn', async t => {
  const { bridge, request, send, calls, advance, dir } = await setup(t);
  await send(await request('/permission write 1m'));
  bridge.catalog = { usable: async id => { advance(60000); return { id, cwd: dir }; } };
  await send('check');
  assert.equal(calls[0].sandbox, 'read-only');
  await send(await request('/permission write 1m'));
  let waiting = true;
  bridge.catalog = { usable:async id => {
    if (waiting) throw {code:'session-busy'};
    return { id, cwd:dir };
  } };
  bridge.waitForWriter = async () => { advance(60000); waiting = false; };
  await send('check again');
  assert.equal(calls[1].sandbox, 'read-only');
  bridge.catalog = null;
  await send(await request('/permission write 1m'));
  const run = bridge.run;
  bridge.run = input => { advance(60000); return run(input); };
  await send('first');
  await send('second');
  assert.deepEqual(calls.slice(-2).map(c => c.sandbox), ['workspace-write', 'read-only']);
});

test('previous schedules inherit permissions when claimed, not when created or queued', async t => {
  const { bridge, request, send, calls, dir, settings } = await setup(t);
  await send('/task daily 08:00 first');
  const book = () => bridge.state.taskBook.items;
  assert.equal(book()[0].sandbox, undefined);
  book()[0].sandbox = 'read-only'; // legacy schedule
  await send('/run 1');
  await send(await request('/permission write 1h'));
  await runDueTask(bridge);
  assert.equal(calls[0].sandbox, 'workspace-write');
  assert.equal(book()[0].history[0].access, 'workspace-write');
  await send('/task daily 09:00 second');
  await send('/run 2');
  await send('/permission read');
  await runDueTask(bridge);
  assert.equal(calls[1].sandbox, 'read-only');
  await settings({ sandbox: 'workspace-write' });
  await send('/run 1');
  await runDueTask(bridge);
  assert.equal(calls[2].sandbox, 'workspace-write');
  await send(await request('/permission full 1h'));
  book()[0].workspace = join(dir, 'other');
  await send('/run 1');
  await runDueTask(bridge);
  assert.equal(calls[3].sandbox, 'read-only');
  assert.equal(calls[3].chatAccess, undefined);
  assert.equal(book()[0].history[0].access, 'read-only');
});

test('dashboard and tray display a scoped grant, and explicit dashboard read revokes it', async t => {
  const { bridge, send, request, store, settings, dir } = await setup(t);
  await send(await request('/permission write 30m'));
  const state = async () => ({ running: true, ready: true, workspace: dir, wechatPaired: true, ...await bridge.getSettings() });
  const dash = await createDashboard({ store, port: 0, manageFn: state });
  try {
    const read = () => fetch('http://127.0.0.1:' + dash.port + '/api/state').then(r => r.json());
    const data = await read();
    assert.equal(data.settings.expiresAt, data.status.expiresAt);
    assert.equal(data.settings.expiresAt - data.settings.grantedAt, 30 * 60000);
    assert.equal(data.settings.chatWrite, true);
    assert.doesNotMatch(JSON.stringify(data), /chatGrant|permissionHistory|paired-user/);
    assert.match(trayStatus(data.status).detail, /可写至/);
    await settings({ sandbox: 'read-only' });
    assert.equal((await read()).settings.sandbox, 'read-only');
    assert.match(trayStatus(await state(), 'en').detail, /Read-only/);
    assert.equal((await store.load('config.json')).chatGrant, undefined);
  } finally { dash.close(); }
});

test('dashboard distinguishes access for the next run from access used in history', async t => {
  const { bridge, send, request, store, dir, advance } = await setup(t);
  await send('/task daily 08:00 check');
  await send(await request('/permission full 30m'));
  await send('/run 1');
  await runDueTask(bridge);
  const state = async () => ({ running: true, ready: true, workspace: dir, wechatPaired: true, ...await bridge.getSettings() });
  const dash = await createDashboard({ store, port: 0, manageFn: state });
  try {
    const origin = 'http://127.0.0.1:' + dash.port;
    const html = await (await fetch(origin)).text();
    const headers = { 'x-csrf-token': html.match(/name="csrf-token" content="([a-f0-9]+)"/)[1] };
    const read = () => fetch(origin + '/api/state', { headers }).then(r => r.json()).then(data => data.tasks[0]);
    assert.equal((await read()).access, 'full');
    advance(31 * 60000);
    const expired = await read();
    assert.equal(expired.access, 'read-only');
    assert.equal(expired.history[0].access, 'full');
  } finally { dash.close(); }
});

test('network and full requests are explicit, timed and cannot use a write-only confirmation', async t => {
  const { send, request, bridge, calls, replies } = await setup(t);
  for (const [command, action, minutes] of [
    ['/permission network', 'network', 30], ['允许联网2小时', 'network', 120],
    ['enable full access for 5 minutes', 'full', 5], ['开启完全访问', 'full', 30],
  ]) assert.deepEqual(parsePermission(command), { action, minutes });
  assert.equal(parsePermission('如何开启完全访问？'), null);
  assert.match(await send('/help'), /\/permission network/);
  assert.match(await send('/permission'), /\/permission full/);
  const confirm = await request('/permission full');
  const warning = replies.at(-3);
  assert.match(warning, /工作区以外/);
  assert.match(warning, /30 分钟/);
  assert.match(await send('/确认可写 ' + confirm.slice(-6)), /无效/);
  assert.match(await send(confirm), /无效/);
  assert.equal((await bridge.getSettings()).sandbox, 'read-only');
  const next = await request('/permission network');
  assert.equal(await send(next, 'stranger'), undefined);
  assert.equal((await bridge.getSettings()).sandbox, 'read-only');
  assert.match(await send(next), /工作区可写并联网/);
  assert.match(await send('/status'), /工作区可写并联网/);
  assert.equal(calls.length, 0);
});

for (const mode of ['network', 'full']) {
  test(mode + ' is owner and workspace scoped, is inherited by manual and timed runs and expires across restarts', async t => {
    const { bridge, send, request, store, settings, create, advance, calls, dir } = await setup(t, 'workspace-write');
    await send('/task daily 08:00 test schedule');
    bridge.getLanguage = async () => 'en';
    const start = bridge.clock();
    const confirm = await request('/permission ' + mode + ' 2h');
    await send(confirm);
    const access = await bridge.getSettings();
    assert.equal(access.chatAccess, mode);
    assert.equal(access.expiresAt, start + 7200000);
    assert.match(await send('/status'), mode === 'full' ? /full access/ : /network/);
    assert.match(trayStatus({ running: true, ...access }).detail, mode === 'full' ? /完全访问/ : /联网/);
    const cfg = await store.load('config.json');
    assert.equal(cfg.sandbox, 'read-only');
    assert.equal(runtimeSettings(cfg, dir, 'someone-else').sandbox, 'read-only');
    assert.equal(runtimeSettings(cfg, join(dir, 'elsewhere'), 'paired-user').sandbox, 'read-only');
    for (const change of [{ expiresAt: null }, { mode: 'unknown' }]) {
      const bad = { ...cfg, chatGrant: { ...cfg.chatGrant, ...change } };
      assert.equal(runtimeSettings(bad, dir, 'paired-user').sandbox, 'read-only');
    }
    await send('interactive');
    const args = codexArgs(calls[0]);
    assert.equal(args[args.indexOf('-s') + 1], mode === 'full' ? 'danger-full-access' : 'workspace-write');
    assert.equal(args.includes('sandbox_workspace_write.network_access=true'), mode === 'network');
    bridge.state.taskBook.items[0].sandbox = 'read-only';
    await send('/run 1');
    await runDueTask(bridge);
    assert.equal(calls[1].sandbox, access.sandbox);
    assert.equal(calls[1].chatAccess, mode);
    const scheduledArgs = codexArgs(calls[1]);
    assert.ok(scheduledArgs.includes('--ephemeral'));
    assert.equal(scheduledArgs.includes('resume'), false);
    assert.equal(scheduledArgs.includes('danger-full-access'), mode === 'full');
    assert.equal(scheduledArgs.includes('sandbox_workspace_write.network_access=true'), mode === 'network');
    const restart = create(await store.load('state.json'));
    assert.equal((await restart.getSettings()).chatAccess, mode);
    const task = restart.state.taskBook.items[0];
    task.nextAt = restart.clock() - 1;
    await runDueTask(restart, undefined, restart.clock);
    assert.equal(calls[2].chatAccess, mode);
    assert.equal(task.history[0].manual, false);
    assert.equal(task.history[0].access, mode);
    advance(7200000);
    assert.equal((await restart.getSettings()).sandbox, 'read-only');
    task.nextAt = restart.clock() - 1;
    await runDueTask(restart, undefined, restart.clock);
    assert.equal(calls[3].sandbox, 'read-only');
    assert.equal(calls[3].chatAccess, undefined);
    assert.equal(task.history[0].access, 'read-only');
    assert.equal(task.history[1].access, mode);
    await assert.rejects(settings({ chatAccess: mode }), { code: 'invalid-settings' });
    await assert.rejects(settings({ sandbox: mode }), { code: 'sandbox-not-supported' });
  });
}

test('a busy chat rechecks the workspace after release', async t => {
  const { bridge, send, request, calls, dir } = await setup(t);
  await send(await request('/permission full 1m'));
  let waiting = true;
  bridge.catalog = { usable:async id => {
    if (waiting) throw {code:'session-busy'};
    return { id, cwd:join(dir,'other') };
  } };
  bridge.waitForWriter = async () => { waiting=false; };
  await send('busy');
  assert.equal(calls[0].sandbox, 'read-only');
  assert.equal(calls[0].chatAccess, undefined);
});

test('legacy write grants and normal writes cannot inherit network access', async t => {
  const { send, request, dir, store } = await setup(t);
  await send(await request());
  const cfg = await store.load('config.json');
  delete cfg.chatGrant.mode;
  const runtime = runtimeSettings(cfg, dir, 'paired-user');
  assert.equal(runtime.chatAccess, 'write');
  assert.ok(codexArgs(runtime).includes('sandbox_workspace_write.network_access=false'));
  assert.throws(() => codexArgs({ sandbox: 'read-only', chatAccess: 'full' }));
});
