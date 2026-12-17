import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { currentCycle, predict, relayUsage, headerSample } from '../src/meter.mjs';
import { localUsage } from '../src/local-usage.mjs';
import { readUsage, usageText } from '../src/usage.mjs';
import { Store } from '../src/store.mjs';

const hour = 3600000;
const now = Date.now();
const row = { name: '', key: 'primary', reset: now + 96 * hour, minutes: 10080 };
const point = (h, used) => ({ ...row, at: now - h * hour, used });

test('use only the current cycle, rejecting jumps, stale points, duplicate events and other windows', () => {
  const points = currentCycle([point(9,72), point(8,20), point(6,22), point(6,22),
    { ...point(4,77), reset: now + hour }, { ...point(3,45), key:'secondary' },
    point(2,26), point(0,28)], row, now);
  assert.deepEqual(points.map(p => p.used), [20,22,26,28]);
  const f = predict(points, row.reset, now);
  assert.equal(f.mode,'exhaust');
  assert.equal(f.rate,1);
  assert.equal(f.eta,now + 72*hour);
  assert.equal(predict(points,now + 24*hour,now).atReset,52);
  assert.equal(predict(points,row.reset,now + 2*hour), null);
  assert.equal(predict(points.slice(-2),row.reset,now), null);
  assert.equal(predict([point(11,38),point(7,38),point(0,38)],row.reset,now).mode,'flat');
  assert.equal(predict([point(0,100)],row.reset,now).mode,'full');
});

async function disk(t) {
  const dir = await mkdtemp(join(tmpdir(), 'meter-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return new Store(dir);
}

test('relay requires matching provider, endpoint and key reference, validates headers, never follows redirects', async t => {
  const store = await disk(t);
  const keyFile = join(store.dir, 'demo');
  await writeFile(keyFile,'test-only');
  const base = 'https://example.invalid/v1';
  const settings = { provider:'sample', keyFile, endpoint:base+'/responses', model:'test',historyFile:join(store.dir,'widget.json') };
  const config = { model_provider: 'sample', model_providers:{ sample:{ base_url:base, requires_openai_auth:false, auth:{args:[keyFile]} } } };
  await store.save('usage-relay.json', settings);
  const reset = Math.floor(row.reset/1000);
  const records = [point(5,40),point(3,42),point(1,44)].map(p=>({ T:new Date(p.at), U:p.used, R:new Date(p.reset), W:p.minutes }));
  await writeFile(settings.historyFile, JSON.stringify(records));
  let requests=0;
  const fetchFn = async (url, init) => {
    requests++;
    assert.equal(url,settings.endpoint);
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.Authorization,'Bearer test-only');
    assert.equal(JSON.parse(init.body).store,false);
    return new Response('',{headers:{'X-Codex-Primary-Used-Percent':'45','X-Codex-Primary-Window-Minutes':'10080',
      'X-Codex-Primary-Reset-At':String(reset),'X-Codex-Secondary-Window-Minutes':'0','X-Codex-Credits-Balance':'1234.500000'}});
  };
  assert.throws(()=>headerSample(new Headers(),now));
  assert.equal((await relayUsage(store,config,false,fetchFn)).source,'widget');
  const failed = await relayUsage(store,config,true,async()=>new Response('',{status:503}));
  assert.equal(failed.failed,true);
  assert.match(usageText(failed,'zh-CN'),/探测失败/);
  const data = await relayUsage(store,config,true,fetchFn);
  assert.equal(data.source,'relay');
  assert.equal(data.rows.length,1);
  assert.equal(data.rows[0].forecast.mode,'exhaust');
  assert.doesNotMatch(JSON.stringify(data),/test-only|example.invalid/);
  const cached = await relayUsage(store,config,true,fetchFn);
  assert.equal(cached.source,'relay-cache');
  assert.equal(cached.balance,'1,234.5');
  config.model_providers.sample.base_url = 'https://elsewhere.invalid';
  assert.equal(await relayUsage(store,config,true,fetchFn),null);
  assert.equal(requests,1);
});

test('direct account reads via CLI keep history separate per account', async t => {
  const store = await disk(t);
  let id = 'one';
  const client = { request:async method => {
    if (method === 'config/read') return {config:{model_provider:'openai'}};
    if (method === 'account/rateLimits/read') return {accountId:id,rateLimits:{primary:{
      usedPercent:id==='one'?20:40,windowDurationMins:10080,resetsAt:Math.floor(row.reset/1000)}}};
    return {};
  } };
  const read = () => readUsage(client,store.dir,store.dir,{store, background:true});
  await read();
  id = 'two';
  assert.equal((await read()).rows[0].points.length,1);
  assert.doesNotMatch(JSON.stringify(await read()),/accountId|two/);
  const names = await import('node:fs/promises').then(fs=>fs.readdir(store.dir));
  assert.equal(names.filter(n=>n.startsWith('usage-')).length,2);
});

test('local token buckets skip repeated fork history and pick up appended events', async t => {
  const store = await disk(t);
  const dir = join(store.dir,'sessions'); await mkdir(dir);
  const event = (total,last) => JSON.stringify({timestamp:new Date(now), type:'event_msg',payload:{
    type:'token_count', info:{total_token_usage:{total_tokens:total},last_token_usage:{total_tokens:last}}}})+'\n';
  const file = join(dir,'rollout-a.jsonl');
  await writeFile(file,event(100000,27)+event(100000,27));
  await writeFile(join(dir,'rollout-b.jsonl'),event(100000,27));
  assert.equal((await localUsage(store.dir,now)).daily.at(-1).tokens,27);
  await appendFile(file,event(100020,20));
  const data = await localUsage(store.dir,now);
  assert.equal(data.hourly.at(-1).tokens,47);
  assert.equal(data.daily.at(-1).tokens,47);
});
