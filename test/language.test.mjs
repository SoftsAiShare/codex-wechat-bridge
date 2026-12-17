import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { languageOf } from '../src/language.mjs';
import { createDashboard } from '../src/dashboard.mjs';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { dashboardTasks, parseTaskCommand } from '../src/tasks.mjs';

test('language persists across dashboard restarts without editing credentials or task data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-language-'));
  const store = new Store(dir);
  const start = () => createDashboard({ store, port: 0, manageFn: async () => ({ running: false }) });
  let dashboard = await start();
  t.after(async () => { dashboard.close(); await rm(dir, {recursive:true,force:true}); });
  const origin = 'http://127.0.0.1:' + dashboard.port;
  const html = await fetch(origin).then(r => r.text());
  const token = /name="csrf-token" content="([a-f0-9]+)"/.exec(html)[1];
  assert.match(html, /lang="zh-CN"/);
  assert.ok((await fetch(origin + '/i18n.js')).ok);
  const save = (language, key) => fetch(origin+'/api/language', {
    method:'POST', headers:{ Origin: origin, 'Content-Type':'application/json', 'X-CSRF-Token':key },
    body:JSON.stringify({language}),
  });
  assert.equal((await save('en', '')).status, 403);
  assert.equal((await save('bad', token)).status, 400);
  assert.equal(await languageOf(store), 'zh-CN');
  assert.ok((await save('en', token)).ok);
  dashboard.close();
  dashboard = await start();
  const url = 'http://127.0.0.1:' + dashboard.port;
  assert.match(await fetch(url).then(r => r.text()), /lang="en"/);
  assert.equal((await fetch(url+'/api/state').then(r=>r.json())).language, 'en');
  assert.equal(await store.load('state.json', null), null);
  assert.equal(await store.load('config.json', null), null);
});

test('changing language keeps the same schedule, prompt and conversation', async () => {
  let lang = 'en';
  const state = {...emptyState(), threadId:'original'};
  const bridge = new Bridge({ state, auth:{ownerUserId:'owner'}, workspace:'/demo', save:async()=>{}, getLanguage:async()=>lang });
  assert.match(await bridge.command('/help'), /daily/);
  assert.match(await bridge.command('/status'), /WeChat Bridge/);
  assert.match(await bridge.command('/task weekdays 13:00 检查项目'), /Task created/);
  const saved = structuredClone(state);
  assert.match(await bridge.command('/tasks'), /Weekdays 13:00/);
  assert.equal(dashboardTasks(state.taskBook,null,'en')[0].prompt, '检查项目');
  assert.match(await bridge.command('/run 99'), /not found/);
  lang = 'zh-CN';
  assert.match(await bridge.command('/tasks'), /工作日 13:00/);
  assert.match(await bridge.command('/status'), /微信桥接在线/);
  assert.deepEqual(state, saved);
  for (const [en, zh] of [['every 30 minutes','每30分钟'],['in 10 minutes','10分钟后'],['monday 08:30','每周一 08:30']]) {
    assert.deepEqual(parseTaskCommand('/task '+en+' check',123456789), parseTaskCommand('/task '+zh+' check',123456789));
  }
});
