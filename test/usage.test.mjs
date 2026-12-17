import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveUsage, readUsage, usageText, usageView } from '../src/usage.mjs';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { createDashboard } from '../src/dashboard.mjs';

const now = Date.parse('2026-01-01T00:00:00Z');
const main = { limitId: 'codex', planType: 'plus', credits: { balance: '0.00', unlimited: false },
  primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now / 1000 + 3600 },
  secondary: { usedPercent: 80.5, windowDurationMins: 10080, resetsAt: null } };

test('account API shows distinct windows and token counters without identity or raw payloads', async () => {
  const data = await readUsage({ request: async method => {
    if (method === 'account/read') return { account: { type: 'chatgpt', email: 'private' } };
    if (method === 'account/usage/read') return { summary: { lifetimeTokens: 50000, peakDailyTokens: 5000 } };
    assert.equal(method, 'account/rateLimits/read');
    return { rateLimits: main, rateLimitsByLimitId: { codex: main,
      extra: { primary: { usedPercent: 100 } } }, accountId: 'private', rateLimitUpsell: 'private' };
  } });
  assert.equal(data.source, 'live');
  assert.doesNotMatch(JSON.stringify(data), /private/);
  const view = usageView(data, 'zh-CN');
  assert.equal(view.rows.length, 3);
  assert.equal(view.rows[0].label, '5 小时');
  assert.match(view.rows[0].reset, /2026-01-01 09:00/);
  assert.equal(view.rows[1].reset, '');
  const text = usageText(data, 'en');
  assert.match(text, /Weekly · Used 80.5% · Remaining 19.5%/);
  assert.match(text, /Credits remaining 0.00/);
  assert.match(text, /Lifetime tokens 50,000/);
});

test('unavailable data is not reported as zero or silently replaced with another signed-in account', async () => {
  assert.equal(liveUsage({ rateLimits: { primary: { usedPercent: null } } }, {}, now), null);
  const methods = [];
  const data = await readUsage({ request: async method => {
    methods.push(method);
    if (method === 'account/read') return { account: { type: 'chatgpt' } };
    throw Error('unavailable');
  } });
  assert.equal(data.source, 'unavailable');
  assert.ok(!methods.includes('thread/list'));
  assert.doesNotMatch(usageText(data, 'zh-CN'), /0%/);
});

test('relay fallback reads only recent matching provider events inside the session directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'usage-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'sessions'));
  const threads = [];
  const at = Date.now();
  for (const [id, modelProvider, offset, reset] of [
    ['aa','relay',-6000,3600], ['bb','relay',-4000,3600], ['cc','other',-3000,3600],
    ['dd','relay',-2000,-10], ['ee','relay',-1000,3600],
  ]) {
    const path = join(dir, id === 'ee' ? '' : 'sessions', 'rollout-' + id + '.jsonl');
    threads.push({ id, path, modelProvider });
    await writeFile(path, JSON.stringify({ timestamp: new Date(at + offset).toISOString(), type: 'event_msg',
      payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: {
        used_percent: 43, window_minutes: 10080, resets_at: Math.floor(at / 1000) + reset,
      } } } }) + '\n{"partial":');
  }
  const client = { request: async method => {
    if (method === 'account/read') return { account: null, requiresOpenaiAuth: false };
    if (method === 'config/read') return { config: { model_provider: 'relay', model_providers: { relay: { requires_openai_auth: false } } } };
    if (method === 'thread/list') return { data: threads };
    throw Error('unsupported');
  } };
  const result = await readUsage(client, dir, dir);
  assert.equal(result.source, 'snapshot');
  assert.equal(result.at, at - 4000);
  assert.match(usageText(result, 'zh-CN'), /无法核实.*当前账号[\s\S]*剩余 57%/);
  assert.doesNotMatch(JSON.stringify(result), /rollout|relay/);
});

test('WeChat usage queries do not create a turn and the dashboard protects account data', async t => {
  const bridge = new Bridge({ state: emptyState(), catalog: { usage: async () => liveUsage({ rateLimits: main }, null, now) } });
  for (const phrase of ['/usage', '/quota', '/查看当前账号用量', '/查询剩余额度']) {
    assert.match(await bridge.command(phrase), /每周/);
  }
  assert.equal(bridge.state.threadId, null);
  const dash = await createDashboard({ port: 0, store: {} });
  t.after(() => dash.close());
  const res = await fetch('http://127.0.0.1:' + dash.port + '/api/usage');
  assert.equal(res.status, 403);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});
