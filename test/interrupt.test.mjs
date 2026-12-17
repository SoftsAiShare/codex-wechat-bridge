import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { runDueTask } from '../src/tasks.mjs';
import { Store } from '../src/store.mjs';
import { createControl, controlRequest } from '../src/control.mjs';
import { createDashboard } from '../src/dashboard.mjs';

const msg = (id, text, from = 'owner') => ({ message_id: id, message_type: 1, from_user_id: from,
  context_token: 'ctx', item_list: [{ type: 1, text_item: { text } }] });
const waitForAbort = signal => new Promise((resolve, reject) => {
  signal.throwIfAborted();
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});
function fixture() {
  const started = Promise.withResolvers(), sent = [], calls = [], state = { ...emptyState(), threadId: 'original' };
  const bridge = new Bridge({ state, auth: { ownerUserId:'owner' }, workspace: '.', log: () => {},
    api: { send: async (_, item, text) => sent.push(text) }, save: async () => {},
    run: async input => {
      calls.push(input);
      if (calls.length > 1) return { threadId:'original', text:'second answer' };
      started.resolve(input);
      return waitForAbort(input.signal);
    },
  });
  return { bridge, state, sent, calls, started:started.promise };
}

test('owner stop bypasses queued messages, deduplicates, and preserves chat and subsequent work', { timeout: 3000 }, async () => {
  const { bridge, state, sent, calls, started } = fixture();
  const service = new AbortController();
  const batch = Promise.withResolvers();
  let reads = 0;
  bridge.readUpdates = signal => ++reads === 1 ? batch.promise : waitForAbort(signal);
  await bridge.ingest({ msgs:[msg(1,'one')] });
  const drain = bridge.drain(service.signal);
  const input = await started;
  assert.equal(bridge.runStatus().taskId, null);
  await bridge.ingest({msgs:[msg(2,'/stop','other'),msg(1,'/stop')]});
  assert.equal(input.signal.aborted,false);
  batch.resolve({ msgs:[msg(3,'two'),msg(4,'/stop'),msg(4,'/stop')], get_updates_buf:'next' });
  await drain;
  assert.equal(service.signal.aborted,false);
  assert.equal(input.signal.aborted,true);
  assert.equal(state.cursor,'next');
  assert.equal(state.threadId,'original');
  assert.deepEqual(calls.map(x=>x.text),['one','two']);
  assert.equal(bridge.runStatus(),null);
  assert.match(sent[0],/已中断/);
  assert.equal(sent[1],'second answer');
  assert.equal(sent.length,2);
  await bridge.ingest({msgs:[msg(4,'/stop')]});
  assert.equal(state.queue.length,0);
  assert.match(await bridge.command('/stop'),/没有/);
  assert.match(await bridge.command('/help','en'),/\/stop/);
});

test('interrupt during a scheduled run preserves future runs and marks only this occurrence', { timeout:3000 }, async () => {
  const { bridge, state, started, sent } = fixture();
  await bridge.command('/task every 10 minutes test');
  const task = state.taskBook.items[0];
  const now = task.nextAt;
  const tick = runDueTask(bridge,undefined,()=>now);
  await started;
  assert.equal(bridge.runStatus().taskId,1);
  await bridge.ingest({ msgs:[msg(7,'/中断当前任务')] });
  await tick;
  assert.equal(task.history[0].status,'interrupted');
  assert.equal(task.nextAt,now+600000);
  assert.equal(state.queue.length,0);
  assert.match(sent[0],/定时计划未更改/);
  assert.equal(await runDueTask(bridge,undefined,()=>now),false);
  assert.equal(await runDueTask(bridge,undefined,()=>now+600000),true);
  assert.equal(task.history[0].status,'success');
});

test('protected dashboard targets only the displayed run through the control server', { timeout:5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(),'interrupt-'));
  const store = new Store(dir);
  const { bridge, started, sent } = fixture();
  await bridge.ingest({msgs:[msg(1,'hello')]});
  const drain = bridge.drain();
  const input = await started;
  const close = await createControl({ store, snapshot: async()=>({activeRun:bridge.runStatus()}),
    operate: async (action,params) => {
      assert.equal(action,'interrupt');
      return bridge.interrupt(params.runId);
    } });
  const dash = await createDashboard({store,port:0,manageFn:(action,params)=>controlRequest(store,action,params)});
  t.after(async()=>{dash.close();await close();await rm(dir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+dash.port;
  const html=await fetch(origin).then(r=>r.text());
  const token=/name="csrf-token" content="([a-f0-9]+)"/.exec(html)[1];
  const request=(runId,key=token)=>fetch(origin+'/api/interrupt',{method:'POST',
    headers:{origin,'X-CSRF-Token':key,'Content-Type':'application/json'},body:JSON.stringify({runId})});
  const id = (await controlRequest(store)).activeRun.id;
  assert.equal((await request(id,'bad')).status,403);
  assert.deepEqual(await (await request('stale')).json(),{interrupted:false});
  assert.equal(input.signal.aborted,false);
  assert.deepEqual(await (await request(id)).json(),{interrupted:true});
  await drain;
  assert.match(sent[0],/已中断/);
  assert.deepEqual(await (await request(id)).json(),{interrupted:false});
});
