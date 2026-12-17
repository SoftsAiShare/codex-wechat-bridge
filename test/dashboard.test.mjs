import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { Store } from '../src/store.mjs';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { codexArgs } from '../src/codex.mjs';
import { runtimeSettings, validateSettings, adminOperation } from '../src/settings.mjs';
import { createDashboard } from '../src/dashboard.mjs';

test('permission selection defaults to read-only and rejects full access', async () => {
  assert.equal(runtimeSettings().sandbox, 'read-only');
  assert.ok(codexArgs({ workspace: '/work', sandbox: 'workspace-write' }).includes('workspace-write'));
  assert.throws(() => codexArgs({ workspace: '/work', sandbox: 'danger-full-access' }));
  await assert.rejects(validateSettings({ sandbox: 'danger-full-access' }), { code: 'sandbox-not-supported' });
  await assert.rejects(validateSettings({ token: 'not-allowed' }), { code: 'invalid-settings' });
  await assert.rejects(validateSettings({ model: 'model\n-c malicious' }), { code: 'invalid-model' });
});

test('saving permissions preserves account configuration and existing conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-wechat-settings-'));
  try {
    const store = new Store(dir); await store.init();
    await store.save('config.json', { engineRoot: 'engine-marker', codexBin: 'codex', sandbox: 'read-only' });
    const state = { ...emptyState(), threadId: 'existing-thread', workspace: dir };
    const bridge = new Bridge({ state, workspace: dir, save: value => store.save('state.json', value) });
    const result = await adminOperation({ action: 'settings', input: { sandbox: 'workspace-write', model: 'chosen-model', workspace: dir }, store, bridge });
    assert.equal(result.newConversation, false); assert.equal(state.threadId, 'existing-thread');
    const cfg = await store.load('config.json');
    assert.equal(cfg.engineRoot, 'engine-marker'); assert.equal(cfg.sandbox, 'workspace-write');
    assert.equal(cfg.model, 'chosen-model');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('changing the workspace detaches but retains the previous conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-wechat-workspace-'));
  try {
    const store = new Store(dir); await store.init();
    const next = join(dir, 'next'); await mkdir(next);
    const state = { ...emptyState(), threadId: 'old-thread', workspace: dir };
    const bridge = new Bridge({ state, workspace: dir, save: value => store.save('state.json', value) });
    const result = await adminOperation({ action: 'settings', input: { workspace: next }, store, bridge });
    assert.equal(result.newConversation, true); assert.equal(state.threadId, null);
    assert.equal(state.previousBindings[0].id, 'old-thread'); assert.equal(state.workspace, next);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('busy bridge refuses changes and inbox waits for an in-progress settings transaction', async () => {
  const state = emptyState(); let release;
  const bridge = new Bridge({ state, save: async () => {} });
  const administration = bridge.administer(() => new Promise(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(bridge.administer(async () => {}), { code: 'bridge-task-running-wait-before-settings' });
  let ingested = false;
  const ingest = bridge.ingest({ msgs: [], get_updates_buf: 'new-cursor' }).then(() => { ingested = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(ingested, false);
  release(); await administration; await ingest;
  assert.equal(state.cursor, 'new-cursor');
  state.queue.push({ status: 'running' });
  await assert.rejects(bridge.administer(async () => {}), { code: 'bridge-task-running-wait-before-settings' });
});

test('permissions and model changes are read again for each model task', async () => {
  let settings = { sandbox: 'read-only', model: null }; const calls = [];
  const bridge = new Bridge({ auth: { ownerUserId: 'owner' }, state: emptyState(), workspace: '/work', save: async () => {},
    getSettings: async () => settings, run: async input => { calls.push(input); return { threadId: 'thread', text: 'answer' }; },
    api: { send: async () => {} }, log: () => {},
  });
  const send = async id => {
    await bridge.ingest({ msgs: [{ message_type: 1, from_user_id: 'owner', message_id: id, item_list: [{ type: 1, text_item: { text: 'hello' } }] }] });
    await bridge.drain();
  };
  await send(1); settings = { sandbox: 'workspace-write', model: 'selected-model' }; await send(2);
  assert.equal(calls[0].sandbox, 'read-only'); assert.equal(calls[1].sandbox, 'workspace-write');
  assert.equal(calls[1].model, 'selected-model');
});

test('dashboard protects mutations with Origin and CSRF and redacts private state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-wechat-dashboard-'));
  const store = new Store(dir); await store.init();
  await store.save('config.json', { engineRoot: 'private-engine', token: 'private-config-marker' });
  await store.save('state.json', { queue: [{ text: 'private-message-marker' }], workspace: dir });
  const calls = [];
  const dashboard = await createDashboard({ store, port: 0, manageFn: async (action, input) => {
    calls.push({ action, input });
    return action === 'status' ? { running: false, wechatPaired: true } : { saved: true };
  } });
  const origin = `http://127.0.0.1:${dashboard.port}`;
  try {
    const html = await fetch(origin).then(r => r.text());
    const token = /name="csrf-token" content="([a-f0-9]+)"/.exec(html)[1];
    const status = await fetch(origin + '/api/state').then(r => r.text());
    assert.ok(!status.includes('private-engine')); assert.ok(!status.includes('private-config-marker'));
    assert.ok(!status.includes('private-message-marker'));
    const post = headers => fetch(origin + '/api/settings', { method: 'POST', headers, body: '{"sandbox":"workspace-write"}' });
    assert.equal((await post({ 'Content-Type': 'application/json', Origin: origin })).status, 403);
    assert.equal((await post({ 'Content-Type': 'application/json', Origin: 'https://evil.example', 'X-CSRF-Token': token })).status, 403);
    assert.equal((await post({ 'Content-Type': 'application/json', Origin: origin, 'X-CSRF-Token': token })).status, 200);
    assert.equal(calls.filter(x => x.action === 'settings').length, 1);
    const wrongHostStatus = await new Promise((resolve, reject) => {
      const req = request(origin + '/api/state', { headers: { Host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(wrongHostStatus, 403);
    assert.equal((await fetch(origin + '/api/state', { headers: { Origin: 'https://evil.example' } })).status, 403);
  } finally { dashboard.close(); await rm(dir, { recursive: true, force: true }); }
});

test('open dashboard tabs receive a refresh event without private config data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-wechat-events-'));
  const store = new Store(dir);
  const dash = await createDashboard({ store, port: 0, manageFn: async () => ({ running: false }) });
  const controller = new AbortController();
  t.after(async () => { controller.abort(); dash.close(); await rm(dir, { recursive: true, force: true }); });
  const url = 'http://127.0.0.1:' + dash.port;
  const stream = await fetch(url + '/api/permission-events', {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
  });
  assert.match(stream.headers.get('content-type'), /text\/event-stream/);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value, /listening/);
  await store.save('config.json', { sandbox: 'workspace-write', engineRoot: 'private-marker' });
  assert.equal((await reader.read()).value, 'data: refresh\n\n');
  const state = await fetch(url + '/api/state').then(r => r.json());
  assert.equal(state.settings.sandbox, 'workspace-write');
  assert.ok(Number.isFinite(state.serverTime));
  assert.doesNotMatch(JSON.stringify(state), /private-marker/);
});
