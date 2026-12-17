import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, appendFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { runCodex } from '../src/codex.mjs';
import { Diagnostics } from '../src/diagnostics.mjs';
import { createDashboard } from '../src/dashboard.mjs';
import { Store } from '../src/store.mjs';
import { runDueTask } from '../src/tasks.mjs';
import { timeoutError } from '../src/timeouts.mjs';
import { historyText } from '../src/sessions.mjs';

async function setup(t, ...options) {
  const dir = await mkdtemp(join(tmpdir(),'bridge-logs-'));
  const log = new Diagnostics(dir,...options);
  const sent = [];
  const bridge = new Bridge({ state:emptyState(), auth:{ownerUserId:'owner'}, diagnostics:log, workspace:'.',
    log:()=>{}, save:async()=>{}, api:{ send:async (_,item,text)=>sent.push(text) } });
  t.after(async () => { await log.pending; await rm(dir,{ recursive:true, force:true }); });
  return { log, bridge, sent, dir };
}
const message = (id,text,owner='owner') => ({ message_id:id, message_type:1, from_user_id:owner,
  context_token:'private-context',item_list:[{ type:1,text_item:{text} }] });

test('only fixed fields survive storage and dashboard reads, including invalid records',async t => {
  const {log,dir} = await setup(t);
  log.record('failed',{ trace:'private', code:'private', text:'private', exitCode:'private', tool:'private' });
  log.record('private');
  const file = join(log.dir,(await log.days())[0] + '.jsonl');
  assert.doesNotMatch(await readFile(file,'utf8'),/private/);
  await appendFile(file,'{"event":"online","at":1,"payload":"private","level":"private"}\n{"broken":');
  const dash = await createDashboard({store:new Store(dir),port:0});
  t.after(dash.close);
  const origin = 'http://127.0.0.1:' + dash.port;
  const csrf = /name="csrf-token" content="([a-f0-9]+)"/.exec(await fetch(origin).then(r=>r.text()))[1];
  const url = origin + '/api/logs?day=../state';
  assert.equal((await fetch(url)).status,403);
  const headers = { 'X-CSRF-Token':csrf };
  assert.equal((await fetch(url,{headers:{...headers,Origin:'https://example.org'}})).status,403);
  const data = await fetch(url,{headers}).then(r=>r.json());
  assert.doesNotMatch(JSON.stringify(data),/private/);
  assert.deepEqual(data.rows.map(row=>row.level),['ERROR','INFO']);
  assert.equal((await fetch(url+'&revision='+encodeURIComponent(data.revision),{headers}).then(r=>r.json())).rows,undefined);
});

test('UTC+8 rotation bounds segments and prunes only old diagnostic files',async t => {
  let now = Date.parse('2026-01-01T15:59:59Z');
  const {log} = await setup(t,()=>now,1);
  for (const type of ['online','received','queued','done']) log.record(type);
  assert.deepEqual((await log.read()).rows.map(x=>x.event),['queued','done']);
  await appendFile(join(log.dir,'unrelated.txt'),'keep');
  now += 1000;
  log.record('offline');
  assert.deepEqual(await log.days(),['2026-01-02','2026-01-01']);
  now += 6 * 86400000;
  log.record('online');
  assert.deepEqual(await log.days(),['2026-01-08','2026-01-02']);
  assert.equal((await readdir(log.dir)).length,3);
});

test('owner diagnostic commands bypass a busy CLI, deduplicate, and leave queued work untouched',async t => {
  const {bridge,log,sent} = await setup(t);
  const done = Promise.withResolvers();
  let calls = 0;
  bridge.run = async input => { calls++; input.onEvent('turn'); return done.promise; };
  const run = bridge.runInterruptible({});
  const msgs = [message(1,'/progress'),message(2,'/diagnose'),message(3,'/logs'),message(4,'/errors'),
    message(5,'/logs','stranger'),message(6,'private')];
  await bridge.ingest({msgs,get_updates_buf:'next'});
  await bridge.ingest({msgs});
  assert.equal(calls,1);
  assert.equal(sent.length,4);
  assert.match(sent[0],/轮次开始/);
  assert.match(sent[1],/桥接在线/);
  assert.match(sent[2],/调用 Codex CLI/);
  assert.match(sent[3],/没有匹配/);
  assert.equal(bridge.state.queue.length,1);
  assert.equal(bridge.state.cursor,'next');
  assert.doesNotMatch(JSON.stringify((await log.read()).rows),/private/);
  done.resolve({});
  await run;
});

test('CLI timeline links tool and exit diagnostics without prompt, stderr, output or ID',async t => {
  const {bridge,log} = await setup(t);
  const child = Object.assign(new EventEmitter(),{
    stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
  });
  bridge.run = input => {
    const result = runCodex({...input,spawnImpl:()=>child});
    child.stderr.write('private: connection reset\n');
    for (const event of [{type:'thread.started',thread_id:'private'},{type:'turn.started'},
      {type:'item.started',item:{type:'command_execution',command:'private'}},
      {type:'item.completed',item:{type:'command_execution',exit_code:2,aggregated_output:'private'}},
      {type:'item.completed',item:{type:'agent_message',text:'private'}},{type:'turn.completed'}]) {
      child.stdout.write(JSON.stringify(event)+'\n');
    }
    child.emit('close',0);
    return result;
  };
  await bridge.ingest({msgs:[message(1,'private')]});
  await bridge.drain();
  const {rows} = await log.read();
  assert.equal(new Set(rows.map(r=>r.trace)).size,1);
  assert.equal(rows.find(r=>r.event==='warning').code,'network');
  assert.equal(rows.find(r=>r.event==='toolError').exitCode,2);
  assert.equal(rows.find(r=>r.event==='exit').exitCode,0);
  for (const key of ['queueMs','firstMs','runMs','totalMs','deliveryMs']) assert.ok(rows.some(r=>r[key]>=0));
  assert.equal(rows.at(-1).event,'sent');
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});

test('timeout reason, schedule ID and delivery uncertainty survive a failed scheduled run',async t => {
  const {bridge,log} = await setup(t);
  bridge.run = async () => { throw timeoutError('codex-idle-timeout',900000); };
  bridge.api.send = async () => { throw new Error('private'); };
  await bridge.command('/task every 10 minutes private');
  await bridge.command('/run 1');
  assert.ok(await runDueTask(bridge));
  const {rows} = await log.read();
  assert.ok(rows.every(row=>row.taskId===1 && row.trace===rows[0].trace));
  assert.equal(rows.find(r=>r.code==='codex-idle-timeout').limitMs,900000);
  assert.equal(rows.at(-1).event,'delivery');
  assert.match(await bridge.command('/errors','en'),/codex-idle-timeout/);
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});

test('installer extracts the transitive local modules needed for dependency checks',async () => {
  const setup = await readFile(new URL('../scripts/windows/Setup.iss',import.meta.url),'utf8');
  const files = new Set(['windows-dependencies.mjs']);
  for (const file of files) {
    assert.ok(setup.includes("ExtractTemporaryFile('"+file+"')"),file);
    const source = await readFile(new URL('../src/'+file,import.meta.url),'utf8');
    for (const [,name] of source.matchAll(/from '\.\/([^']+\.mjs)'/g)) files.add(name);
  }
});

test('CLI and scheduled failures include the terminal error only, never raw provider data',async t=>{
  const {bridge,sent,log}=await setup(t);
  const error={message:'stream disconnected before completion: error sending request for url https://private.invalid',
    additionalDetails:'private'};
  bridge.run=input=>{
    const child=Object.assign(new EventEmitter(),{
      stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
    });
    const result=runCodex({...input,spawnImpl:()=>child});
    child.stdout.write(JSON.stringify({type:'error',message:'Reconnecting... private'})+'\n');
    child.stdout.write(JSON.stringify({type:'turn.failed',error})+'\n');
    child.emit('close',1);
    return result;
  };
  await bridge.ingest({msgs:[message(1,'private')]});
  await bridge.drain();
  assert.match(sent[0],/Codex 执行失败/);
  await bridge.command('/task every 10 minutes private');
  await bridge.command('/run 1');
  await runDueTask(bridge);
  assert.deepEqual(sent.slice(1,3),['/history 1','/errors']);
  assert.match(sent[3],/定时任务执行失败/);
  assert.deepEqual(sent.slice(4),['/errors']);
  const errors=await bridge.command('/errors');
  const {rows}=await log.read();
  assert.equal(rows.filter(row=>row.event==='failed' && row.code==='stream-send').length,2);
  for(const reply of [sent[0],sent[3]]){
    assert.match(reply,/error sending request/);
    assert.ok(errors.includes(reply.match(/[a-f0-9]{12}/)[0]));
  }
  const history=historyText([{status:'failed',error,items:[]}],'en');
  assert.match(history,/error sending request/);
  assert.doesNotMatch(JSON.stringify([sent,history,rows,errors]),/private/);
});
