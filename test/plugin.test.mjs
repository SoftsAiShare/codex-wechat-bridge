import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readFile } from 'node:fs/promises';
import { Store } from '../src/store.mjs';
import { createControl, controlRequest } from '../src/control.mjs';
import { handle, validateArguments, tools } from '../plugin/mcp/server.mjs';
import { codexArgs } from '../src/codex.mjs';

test('plugin metadata references a real MCP adapter and marketplace entry', async () => {
  const manifest = JSON.parse(await readFile(new URL('../plugin/.codex-plugin/plugin.json', import.meta.url), 'utf8'));
  const marketplace = JSON.parse(await readFile(new URL('../.agents/plugins/marketplace.json', import.meta.url), 'utf8'));
  assert.equal(manifest.name, 'codex-wechat');
  assert.equal(manifest.mcpServers, './.mcp.json');
  assert.equal(marketplace.plugins[0].source.path, './plugin');
});

test('MCP initialization and tool discovery return valid protocol responses', async () => {
  const init = await handle({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  const list = await handle({ id: 2, method: 'tools/list' });
  assert.equal(list.result.tools.length, 6);
  assert.ok(tools.some(x => x.name === 'wechat_stop'));
  assert.equal(await handle({ method: 'notifications/initialized' }), null);
});

test('MCP rejects arbitrary commands, paths and unexpected arguments', async () => {
  assert.throws(() => validateArguments('shell', { command: 'anything' }));
  assert.throws(() => validateArguments('wechat_start', { command: 'anything' }));
  assert.throws(() => validateArguments('wechat_sessions', { search: 42 }));
  assert.doesNotThrow(() => validateArguments('wechat_sessions', { search: 'project' }));
  let called = false;
  const response = await handle({ id: 3, method: 'tools/call', params: { name: 'shell', arguments: {} } }, () => { called = true; });
  assert.equal(response.result.isError, true); assert.equal(called, false);
});

test('MCP routes calls and does not expose raw exceptions', async () => {
  const result = await handle({ id: 4, method: 'tools/call', params: { name: 'wechat_status' } }, async () => ({ content: [{ type: 'text', text: '{"running":true}' }] }));
  assert.match(result.result.content[0].text, /running/);
  const failure = await handle({ id: 5, method: 'tools/call', params: { name: 'wechat_status' } }, async () => { throw new Error('private value in stack'); });
  assert.equal(failure.result.content[0].text, 'wechat-tool-failed');
});

test('local lifecycle server authenticates requests and stops only after an explicit request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-wechat-control-'));
  const store = new Store(dir); await store.init();
  let stopRequested = false;
  const close = await createControl({ store, snapshot: () => ({ ready: true }), stop: () => { stopRequested = true; } });
  try {
    const descriptor = await store.load('control.json');
    const denied = await fetch(`http://127.0.0.1:${descriptor.port}/status`);
    assert.equal(denied.status, 403);
    const status = await controlRequest(store);
    assert.equal(status.ready, true); assert.equal(status.pid, process.pid);
    assert.equal(stopRequested, false);
    await controlRequest(store, 'stop');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopRequested, true);
  } finally { await close(); await rm(dir, { recursive: true, force: true }); }
});

test('bridge model calls cannot recursively manage their own WeChat service', () => {
  assert.ok(codexArgs({ workspace: '/work' }).includes('plugins."codex-wechat@codex-wechat-local".enabled=false'));
});
