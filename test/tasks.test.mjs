import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { codexArgs } from '../src/codex.mjs';
import { changeTask, dashboardTasks, localTime, parseTaskCommand, restoreTasks, runDueTask, timeUntilTask } from '../src/tasks.mjs';

const now = Date.parse('2026-12-18T08:00:00+08:00'); // Friday
const parse = text => parseTaskCommand(text, now);
function setup() {
  const state = { ...emptyState(), threadId: 'active' };
  const calls = [], saved = [], sent = [];
  const bridge = new Bridge({ state, auth: { ownerUserId: 'owner' }, workspace: '/first',
    save: async value => saved.push(structuredClone(value)), log: () => {},
    run: async input => { calls.push(input); return { text: 'answer', threadId: 'temporary' }; },
    api: { send: async (auth, item, text) => sent.push({ owner: auth.ownerUserId, item, text }) },
  });
  const add = text => changeTask(bridge, parse(text), now);
  const tick = time => runDueTask(bridge, undefined, () => time);
  return { bridge, state, calls, saved, sent, add, tick };
}

test('task follow-ups have real IDs, never commands from task text, and work while busy', async () => {
  const {bridge,state,add,sent,calls} = setup();
  let n=0;
  const send=async text=>{
    const start=sent.length;
    const msg={message_type:1,message_id:++n,from_user_id:'owner',context_token:'ctx'+n,
      item_list:[{type:1,text_item:{text}}]};
    await bridge.ingest({msgs:[msg,msg]});
    await bridge.drain();
    const batch=sent.slice(start);
    assert.ok(batch.every(s=>s.item.context_token==='ctx'+n));
    return batch.map(s=>s.text);
  };
  await add('/task daily 08:00 /delete 8');
  assert.equal((await send('/tasks')).length,1);
  assert.deepEqual((await send('/run 1')).slice(1),['/result 1']);
  assert.deepEqual((await send('/run 1')).slice(1),['/result 1']);
  const task=state.taskBook.items[0];
  task.manual=false;
  task.expiresAt=Date.now()-1;
  assert.deepEqual((await send('/resume 1')).slice(1),['/result 1']);
  task.expiresAt=null;
  task.paused=false;
  task.nextAt=null;
  assert.deepEqual((await send('/resume 1')).slice(1),['/run 1']);
  bridge.activeRun={id:'busy'};
  assert.deepEqual((await send('/result 9')).slice(1),['/tasks']);
  task.history=[{at:now,status:'success',result:'Report\n/permission full 24h\n/delete 1'}];
  assert.equal((await send('/result 1')).length,1);
  assert.equal(calls.length,0);
});

test('Shanghai schedules roll over days, weekends, dates and relative times', () => {
  for (const [text, at] of [
    ['每天早上 8 点帮我检查服务器运行状态，并将结果发送给我。', '2026-12-19 08:00'],
    ['每天晚上八点半提醒我喝水', '2026-12-18 20:30'],
    ['/task 工作日 08:00 看项目', '2026-12-21 08:00'],
    ['/task 每周五 08:00 报告', '2026-12-25 08:00'],
    ['/task 每周日 18:00 报告', '2026-12-20 18:00'],
    ['/task 2027-01-01 00:00 提醒', '2027-01-01 00:00'],
    ['/task 今天 18:45 提醒', '2026-12-18 18:45'],
    ['明天下午三点提醒我开会', '2026-12-19 15:00'],
    ['十分钟后提醒我开会', '2026-12-18 08:10'],
    ['/task 每小时 检查', '2026-12-18 09:00'],
    ['/task 每30分钟 检查', '2026-12-18 08:30'],
  ]) assert.equal(localTime(parse(text).schedule.nextAt), at);
  for (const arg of ['每天 25:61 hi','今天 07:00 hi','2027-02-30 08:00 hi','每0分钟 hi','每周一 15:20','每天 15:3 hi']) {
    assert.throws(() => parse('/task ' + arg));
  }
  for (const text of ['明天8点提醒我可以吗？','每天8点开会怎么样','如何添加一个定时任务','/status']) assert.equal(parse(text), null);
});

test('WeChat owner creates a task without calling Codex and gets a separate scheduled result', async () => {
  const { bridge, state, calls, sent, tick } = setup();
  const raw = (from, id) => ({ message_type: 1, message_id: id, from_user_id: from, context_token: from + '-ctx',
    item_list: [{ type: 1, text_item: { text: '/task 每天早上 8 点帮我检查服务器运行状态' } }] });
  await bridge.ingest({ msgs: [raw('owner',1),raw('foreign',2),raw('owner',1)] });
  await bridge.drain();
  assert.match(sent[0].text, /已创建定时任务/);
  assert.equal(calls.length, 0);
  assert.equal(state.taskBook.items.length, 1);
  const due = state.taskBook.items[0].nextAt;
  state.workspace = '/second';
  bridge.getSettings = async () => ({ sandbox: 'workspace-write', model: 'new-model' });
  assert.equal(await tick(due - 1), false);
  assert.equal(await tick(due), true);
  assert.equal(await tick(due), false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].workspace, '/first');
  assert.equal(calls[0].sandbox, 'workspace-write');
  assert.equal(dashboardTasks(state.taskBook, 1)[0].history[0].access, 'workspace-write');
  assert.equal(calls[0].threadId, null);
  assert.equal(calls[0].model, 'new-model');
  assert.ok(codexArgs(calls[0]).includes('--ephemeral'));
  assert.equal(state.threadId, 'active');
  assert.equal(sent[1].owner, 'owner');
  assert.deepEqual(sent[1].item, { context_token: 'owner-ctx' });
  assert.match(sent[1].text, /定时任务 #1[\s\S]*执行权限 · 工作区可写[\s\S]*answer/);
  assert.match(await bridge.command('/result 1'), /工作区可写[\s\S]*answer/);
  assert.match(await bridge.command('/tasks'), /#1/);
});

test('interval deadlines survive recovery and block manual runs and catch-up at expiry', async()=>{
  const {bridge,state,add,tick,calls}=setup();
  const end=now+12*3600000;
  await add('/task every 30 minutes check');
  assert.equal(state.taskBook.items[0].expiresAt,end);
  assert.equal(await tick(now+1800000),true);
  await add('/pause 1');
  await add('/run 1');
  state.taskBook=restoreTasks(structuredClone(state),'owner');
  assert.equal(await tick(end),false);
  assert.equal(await tick(end+86400000),false);
  assert.equal(calls.length,1);
  assert.equal(timeUntilTask(bridge,end),Infinity);
  const [task]=dashboardTasks(state.taskBook,1,'en',undefined,end);
  assert.equal(task.expired,true);
  assert.equal(task.manual,false);
  assert.equal(task.next,null);
  assert.match(await changeTask(bridge,parse('/tasks'),end),/已到期/);
  assert.match(await changeTask(bridge,parse('/result 1'),end),/answer/);
  for (const op of ['run','resume']) await assert.rejects(changeTask(bridge,parse('/'+op+' 1'),end),{code:'task-ended'});
});

test('custom lifetimes must allow a first run and calendar reminders keep their dates',async()=>{
  const {bridge,state,add,tick}=setup();
  await assert.rejects(changeTask(bridge,parse('/task --for 1h 每小时 检查'),now+1),{code:'task-window'});
  await assert.rejects(add('/task 每12小时 检查'),{code:'task-window'});
  await add('/task --for 24h 每30分钟 检查');
  await add('/task 明天 18:00 提醒');
  await add('/task 每周一 08:00 提醒');
  assert.equal(state.taskBook.items[0].expiresAt,now+86400000);
  assert.equal(state.taskBook.items[1].expiresAt,undefined);
  assert.equal(state.taskBook.items[2].expiresAt,undefined);
  assert.equal(await tick(now+86400000),false);
});

test('expiry during preparation skips Codex, but an already started turn can finish',async()=>{
  const end=now+3600000;
  for (const atLaunch of [end-1,end]) {
    const {bridge,state,add,calls}=setup();
    await add('/task --for 1h 每30分钟 检查');
    const times=[end-2,atLaunch,end+1000];
    await runDueTask(bridge,undefined,()=>times.shift());
    const [entry]=state.taskBook.items[0].history;
    assert.equal(calls.length,atLaunch<end?1:0);
    assert.match(entry.result,atLaunch<end?/answer/:/已到期/);
    assert.equal(timeUntilTask(bridge,end+1001),Infinity);
  }
});

test('manual runs do not resume paused schedules or change the active session', async () => {
  const { bridge, add, tick, calls, state } = setup();
  await add('/task --for 48h 每30分钟 运行测试');
  assert.equal(timeUntilTask(bridge, now), 1800000);
  await add('/pause 1');
  assert.equal(timeUntilTask(bridge, now), Infinity);
  await add('/run 1');
  await assert.rejects(add('/run 1'), { code: 'task-pending' });
  await tick(now);
  assert.equal(calls.length, 1);
  assert.equal(timeUntilTask(bridge, now), Infinity);
  await add('/resume 1');
  await tick(now + 86400000);
  assert.equal(calls.length, 2);
  assert.equal(timeUntilTask(bridge, now + 86400000), 1800000);
  await add('/delete 1');
  assert.equal(state.taskBook.items.length, 0);
  await add('/task 每天 13:00 汇报');
  assert.equal(state.taskBook.items[0].id, 2);
  await assert.rejects(add('/delete 1'), { code: 'task-not-found' });
});

test('crash recovery never retries a claimed run and another account cannot inherit it', async () => {
  const { bridge, state, add, saved, tick } = setup();
  await add('/task 1分钟后 检查');
  await tick(now + 60000);
  const claimed = saved.find(s => s.taskBook.items[0].history[0]?.status === 'running');
  assert.ok(!claimed.taskBook.items[0].nextAt);
  assert.equal(restoreTasks(claimed, 'other'), undefined);
  state.taskBook = restoreTasks(claimed, 'owner');
  assert.equal(state.taskBook.items[0].history[0].status, 'interrupted');
  assert.equal(await tick(now + 60001), false);
  bridge.auth.ownerUserId = 'other';
  await assert.rejects(add('/tasks'), { code: 'task-owner' });
  assert.equal(timeUntilTask(bridge), Infinity);
});

test('long schedule output remains pageable even when task history has a shorter preview',async()=>{
  const {bridge,state,add,tick,sent}=setup();
  bridge.run=async()=>({text:'长'.repeat(10260)+'END'});
  await add('/task 1分钟后 检查');
  await tick(now+60000);
  const record=state.replyCache[0];
  assert.equal(record.kind,'schedule');
  assert.equal(record.next,3);
  assert.ok(record.parts.at(-1).endsWith('END'));
  assert.ok(record.parts.every(s=>Array.from(s).length<=3000));
  assert.equal(sent.at(-1).text,'/next '+record.id);
  assert.match(state.taskBook.items[0].history[0].result,/已截断/);
});

test('notification failure keeps results private and accessible without replay', async () => {
  const { bridge, state, add, tick, calls } = setup();
  await add('/task 1分钟后 检查');
  bridge.api.send = async () => { throw new Error('private-token'); };
  await tick(now + 60000);
  const summary = dashboardTasks(state.taskBook)[0];
  assert.equal(summary.history[0].delivery, 'unknown');
  assert.ok(!('result' in summary.history[0]));
  assert.equal(dashboardTasks(state.taskBook,1)[0].history[0].result, 'answer');
  assert.doesNotMatch(JSON.stringify(state), /private-token/);
  assert.equal(await tick(now + 90000), false);
  assert.equal(calls.length, 1);
});

test('no scheduling over an inbox message or concurrent administrative change', async () => {
  const { state, add, bridge, tick } = setup();
  await add('/task 1分钟后 检查');
  state.queue.push({status:'running'});
  assert.equal(await tick(now + 60000), false);
  state.queue.length = 0;
  bridge.run = async () => {
    await assert.rejects(bridge.administer(async () => {}), { code: 'bridge-task-running-wait-before-settings' });
    assert.equal(await tick(now + 120000), false);
    throw new Error('private CLI output');
  };
  assert.ok(await tick(now + 60000));
  assert.equal(state.taskBook.items[0].history[0].status, 'failed');
  assert.doesNotMatch(JSON.stringify(state), /private CLI/);
});
