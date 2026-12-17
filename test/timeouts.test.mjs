import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { runCodex } from '../src/codex.mjs';
import { runtimeSettings, validateSettings } from '../src/settings.mjs';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { runDueTask } from '../src/tasks.mjs';
import { timeoutError } from '../src/timeouts.mjs';

const minute = 60000;
function simulate(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const result = runCodex({ text:'test', threadId:'existing', workspace:'.', spawnImpl:()=>child, ...options });
  const event = (type, extra={}) => child.stdout.write(JSON.stringify({ type, ...extra }) + '\n');
  return { child, result, event, tick: minutes => t.mock.timers.tick(minutes * minute) };
}

test('a turn can exceed ten minutes and CLI progress extends the idle deadline', async t => {
  let events = 0;
  const {child, result, event, tick} = simulate(t,{ onProgress: () => events++ });
  event('turn.started');
  tick(14);
  event('item.started');
  tick(14);
  event('item.updated');
  tick(14);
  event('item.completed',{ item:{ type:'agent_message', text:'finished' } });
  event('turn.completed');
  child.emit('close',0);
  assert.equal((await result).text,'finished');
  assert.equal(events,5);
});

test('a terminal CLI failure with no process exit gives the queue back after two seconds', {timeout:3000}, async t => {
  const {result,event}=simulate(t);
  event('turn.started');
  event('turn.failed',{error:{message:'stream disconnected before completion: error sending request'}});
  t.mock.timers.tick(2000);
  await assert.rejects(result,{code:'codex-turn-failed',failureCode:'stream-send'});
});

test('a transient connection error can still recover after the terminal failure grace period', async t => {
  const {child,result,event,tick}=simulate(t);
  event('turn.started');
  event('error',{message:'Reconnecting'});
  tick(1);
  event('item.completed',{item:{type:'agent_message',text:'ok'}});
  event('turn.completed');
  child.emit('close',0);
  assert.equal((await result).text,'ok');
});

test('reconnect errors and stderr chatter cannot extend the 15 minute idle timeout', async t => {
  const { child, result, event, tick } = simulate(t);
  tick(14);
  event('error',{message:'Reconnecting'});
  child.stderr.write('diagnostics');
  tick(1);
  await assert.rejects(result,{code:'codex-idle-timeout', minutes:15});
});

test('progress cannot extend the two hour run deadline', async t => {
  const { result, event, tick } = simulate(t);
  for (let i=0; i<12; i++) {
    event('item.completed',{item:{type:'reasoning'}});
    tick(10);
  }
  await assert.rejects(result,{code:'codex-run-timeout', minutes:120});
});

test('validate timeout inputs and preserve safe defaults on missing or invalid stored settings', async () => {
  assert.equal(runtimeSettings().maxRunMinutes,120);
  assert.equal(runtimeSettings({idleTimeoutMinutes:-5}).idleTimeoutMinutes,15);
  for (const key of ['maxRunMinutes','idleTimeoutMinutes']) {
    for (const value of [0,-1,1.2,'10',null,1441]) {
      await assert.rejects(validateSettings({[key]:value}),{code:'invalid-timeout'});
    }
    assert.equal((await validateSettings({[key]:1440}))[key],1440);
  }
});

test('each chat and schedule picks up new limits and reports the reason for timeout', async () => {
  let limits={maxRunMinutes:45,idleTimeoutMinutes:8};
  const calls=[], sent=[];
  const bridge=new Bridge({state:emptyState(),workspace:'.',auth:{ownerUserId:'owner'},save:async()=>{},log:()=>{},
    getSettings:async()=>runtimeSettings(limits),api:{send:async(_,item,text)=>sent.push(text)},
    run: async input=>{
      calls.push([input.timeoutMs,input.idleTimeoutMs]);
      throw input.ephemeral ? timeoutError('codex-run-timeout',input.timeoutMs) : timeoutError('codex-idle-timeout',input.idleTimeoutMs);
    }});
  await bridge.command('/task every 10 minutes test');
  bridge.state.queue.push({id:'1',text:'hello',status:'pending'});
  await bridge.drain();
  assert.match(sent[0],/连续 8 分钟/);
  limits={maxRunMinutes:65,idleTimeoutMinutes:12};
  await bridge.command('/run 1');
  await runDueTask(bridge);
  assert.match(sent[1],/65 分钟的执行时限/);
  assert.deepEqual(calls,[[45*minute,8*minute],[65*minute,12*minute]]);
  assert.equal(bridge.runStatus(),null);
});
