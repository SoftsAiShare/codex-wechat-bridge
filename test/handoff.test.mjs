import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { configureDesktop, desktopEnabled, desktopResult } from '../src/handoff.mjs';
import { adminOperation } from '../src/settings.mjs';
import { createDashboard } from '../src/dashboard.mjs';
import { historyText } from '../src/sessions.mjs';

const id = randomUUID();
const thread = {id,cwd:'/one',modelProvider:'local'};
const input = (n,text) => ({message_type:1,message_id:n,from_user_id:'owner',item_list:[{type:1,text_item:{text}}]});
const user = clientId => ({type:'userMessage',clientId,content:[{type:'text',text:'question'}]});
const answer = text => ({type:'agentMessage',text,phase:'final_answer'});
const turn = clientId => ({status:'completed',items:[user(clientId),answer('correct')]});
const enable = {threadId:id,enabled:true,confirm:true};
function fixture() {
  const state = { ...emptyState(), threadId:id, workspace:'/one', binding:thread };
  const saved=[], sent=[], methods=[];
  let clientId;
  const client = {request:async (method,args) => {
    methods.push(method);
    if (method==='thread/queue/list') return {data:[]};
    if (method==='thread/queue/add') {
      assert.equal(args.threadId,id);
      assert.equal(saved.at(-1).queue[0].desktop.clientId,args.clientUserMessageId);
      clientId=args.clientUserMessageId;
      return {queuedSubmission:{id:'entry',clientUserMessageId:clientId}};
    }
    if (method==='thread/turns/list') return {data:[turn(randomUUID()),turn(clientId)]};
    throw new Error('unexpected request');
  }};
  const catalog = { select:async () => thread, usable:async()=>{throw {code:'session-busy'};},
    withClient:async (fn,cwd,signal,experimental) => {assert.ok(experimental);return fn(client);} };
  const bridge=new Bridge({catalog,state,workspace:'/one',auth:{ownerUserId:'owner'},
    api:{send:async(a,b,text)=>sent.push(text)},save:async s=>saved.push(structuredClone(s)),
    log:()=>{},run:async()=>assert.fail('no local turn')});
  bridge.waitForWriter=async()=>{}; // Simulate an unanswered menu without waiting 30s.
  const enqueue = () => bridge.ingest({msgs:[input(1,'question')]});
  return {bridge,catalog,client,enqueue,state,saved,methods,sent};
}

test('takeover requires explicit dashboard consent for the selected chat and matching workspace/provider', async t => {
  const {bridge,state} = fixture();
  assert.equal(desktopEnabled(state),false);
  const store = {load:async (file,fallback) => file==='state.json'?state:fallback};
  const dashboard = await createDashboard({store,port:0,manageFn:async(action,input)=>
    action==='status'?{running:true,threadId:id}:adminOperation({bridge,action,input,store})});
  t.after(dashboard.close);
  const origin='http://127.0.0.1:'+dashboard.port;
  const token=/name="csrf-token" content="([a-f0-9]+)"/.exec(await fetch(origin).then(r=>r.text()))[1];
  const post=(body,key=token)=>fetch(origin+'/api/desktop',{method:'POST',body:JSON.stringify(body),
    headers:{origin,'Content-Type':'application/json','X-CSRF-Token':key}});
  assert.equal((await post(enable,'bad')).status,403);
  assert.equal((await post({...enable,confirm:false})).status,409);
  assert.equal((await post({...enable,threadId:randomUUID()})).status,409);
  assert.equal((await post(enable)).status,200);
  assert.equal((await fetch(origin+'/api/state').then(r=>r.json())).desktopEnabled,true);
  assert.equal(desktopEnabled({...state,threadId:randomUUID()}),false);
  assert.equal(desktopEnabled(state,{...thread,cwd:'/two'}),false);
  assert.equal(desktopEnabled(state,{...thread,modelProvider:'other'}),false);
  assert.equal((await post({...enable,enabled:false,confirm:false})).status,200);
  assert.equal(desktopEnabled(state),false);
});

test('continuous desktop turns share a receipt until 30 minutes of inactivity', async()=>{
  const {bridge,methods,sent}=fixture();
  let now=0;
  bridge.clock=()=>now;
  await configureDesktop(bridge,enable);
  bridge.state.desktopThreads[id].always=true;
  for (const [i,at] of [0,1000,1500000,3300000].entries()) {
    now=at;
    await bridge.ingest({msgs:[input(i+1,'question')]});
    await bridge.drain();
  }
  assert.equal(methods.filter(m=>m==='thread/queue/add').length,4);
  assert.equal(sent.filter(s=>s.includes('已排入电脑端')).length,2);
  assert.equal(sent.filter(s=>s==='correct').length,4);
  await configureDesktop(bridge,{...enable,enabled:false});
  assert.equal(bridge.desktopNotice,null);
});

test('desktop handles only an opted-in chat once and recovery only observes the saved submission', async () => {
  const {bridge,state,enqueue,methods,saved,sent}=fixture();
  await configureDesktop(bridge,enable);
  await enqueue();
  await bridge.drain();
  assert.equal(state.threadId,id);
  assert.equal(sent.at(-1),'correct');
  assert.equal(state.previousBindings,undefined);
  const snapshot=saved.find(s=>s.queue[0]?.status==='desktop');
  assert.ok(snapshot);
  Object.assign(state,snapshot);
  await bridge.drain();
  assert.equal(sent.at(-1),'correct');
  assert.deepEqual(methods,['thread/queue/list','thread/queue/list','thread/queue/add','thread/turns/list','thread/turns/list']);
});

test('confirmed desktop submission can finish in the background without taking the new binding',async()=>{
  const {bridge,client,state,enqueue,sent,methods}=fixture();
  await configureDesktop(bridge,enable);
  state.desktopThreads[id].always=true;
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  const original=client.request;
  client.request=async(method,args)=>{
    if (method==='thread/turns/list') { started.resolve(); await finish.promise; }
    return original(method,args);
  };
  await enqueue();
  const draining=bridge.drain();
  await started.promise;
  await bridge.ingest({msgs:[input(2,'/bg')]});
  await draining;
  const slot=bridge.jobs.running.get(1);
  assert.ok(slot.job.desktop);
  await bridge.ingest({msgs:[input(3,'/new')]});
  await bridge.drain();
  finish.resolve();
  await slot.completion;
  assert.match(sent.at(-1),/后台任务 #1[\s\S]*correct/);
  assert.equal(methods.filter(m=>m==='thread/queue/add').length,1);
  assert.equal(state.threadId,null);
});

test('a delegated job can return to the foreground without another desktop submission',async()=>{
  const {bridge,client,state,enqueue,sent,methods}=fixture();
  await configureDesktop(bridge,enable);
  state.desktopThreads[id].always=true;
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  const original=client.request;
  client.request=async(method,args)=>{
    if (method==='thread/turns/list') { started.resolve(); await finish.promise; }
    return original(method,args);
  };
  await enqueue();
  const draining=bridge.drain();
  await started.promise;
  await bridge.ingest({msgs:[input(2,'/bg')]});
  await draining;
  const slot=bridge.jobs.running.get(1);
  await bridge.ingest({msgs:[input(3,'/fg 1')]});
  await bridge.drain();
  assert.equal(bridge.runStatus().id,slot.job.id);
  assert.equal(bridge.runStatus().stage,'desktopQueued');
  assert.deepEqual(bridge.jobs.list(),[]);
  finish.resolve();
  await slot.completion;
  assert.equal(sent.at(-1),'correct');
  assert.equal(bridge.runStatus(),null);
  assert.equal(methods.filter(m=>m==='thread/queue/add').length,1);
});

test('history only claims an interruption with a terminal record, including while tracking another turn',()=>{
  const tracking={clientId:id,background:true,number:8};
  const incomplete={status:'interrupted',completedAt:null,items:[user(id)]};
  assert.match(historyText([incomplete],'zh-CN',tracking),/后台 #8.*等待结果/);
  assert.match(historyText([incomplete],'en',tracking),/Background #8.*Tracking desktop/);
  for (const items of [[user(randomUUID())],[],[user(id),user(randomUUID())]]) {
    const value=historyText([{...incomplete,items}],'zh-CN',tracking);
    assert.match(value,/状态未确认/);
    assert.doesNotMatch(value,/后台|interrupted|中断/);
  }
  assert.match(historyText([incomplete],'en'),/Status unconfirmed/);
  for (const status of ['completed','failed','interrupted']) {
    const value=historyText([{...incomplete,status,completedAt:9}],'en',tracking);
    assert.ok(value.startsWith('['+status+']'));
  }
});

for (const stop of [false,true]) test('live desktop history across /bg and /fg, then '+(stop?'stop tracking':'finish once'),async()=>{
  const {bridge,client,catalog,state,enqueue,sent,methods}=fixture();
  await configureDesktop(bridge,enable);
  state.desktopThreads[id].always=true;
  const started=Promise.withResolvers(), original=client.request;
  let live;
  client.request=async(method,args)=>{
    const result=await original(method,args);
    if (method==='thread/turns/list' && !live) {
      live={status:'interrupted',completedAt:null,items:[result.data[1].items[0]]};
      started.resolve();
      return {data:[live]};
    }
    return result;
  };
  catalog.turns=async()=>[live];
  await enqueue();
  const draining=bridge.drain();
  await started.promise;
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(bridge.runStatus().stage,'desktopRunning');
  assert.match(await bridge.command('/history 1'),/前台 · 正在跟踪/);
  await bridge.ingest({msgs:[input(2,'/bg')]});
  await draining;
  const slot=bridge.jobs.running.get(1);
  await bridge.ingest({msgs:[input(3,'/history 1')]});
  await bridge.drain();
  assert.equal(state.threadId,null);
  assert.equal(state.binding,null);
  assert.match(sent.at(-2),/未连接对话/);
  assert.equal(sent.at(-1),'/fg 1');
  assert.match(historyText([live],'zh-CN',bridge.jobs.desktopTracking(id)),/后台 #1.*正在跟踪/);
  const progress=await bridge.command('/progress');
  assert.match(progress,/后台 #1.*跟踪结果/);
  assert.doesNotMatch(progress,/距上次进展/);
  assert.equal(bridge.jobs.desktopTracking(randomUUID()),undefined);
  assert.equal(slot.job.controller.signal.aborted,false);
  if (stop) {
    await bridge.command('/stop 1');
  } else {
    await bridge.ingest({msgs:[input(4,'/fg 1')]});
    await bridge.drain();
    assert.match(await bridge.command('/history'),/前台 #1.*正在跟踪/);
  }
  await slot.completion;
  assert.equal(methods.filter(m=>m==='thread/queue/add').length,1);
  assert.ok(!methods.includes('turn/interrupt'));
  assert.equal(bridge.runStatus(),null);
  assert.equal(bridge.jobs.list().length,0);
  assert.equal(bridge.jobs.desktopTracking(id),undefined);
  if (stop) {
    assert.match(sent.at(-1),/后台任务 #1 · 已停止跟踪/);
    assert.doesNotMatch(sent.at(-1),/已中断/);
    assert.equal(state.jobHistory[0].status,'untracked');
  } else {
    assert.equal(sent.filter(x=>x==='correct').length,1);
    assert.equal(state.jobHistory[0].status,'done');
  }
});

test('no unrelated answers, changed input, merged submissions or partial desktop output', () => {
  const other=turn(randomUUID());
  assert.equal(desktopResult([other],id,'question'),undefined);
  assert.deepEqual(desktopResult([turn(id)],id,'changed'),{uncertain:true});
  assert.deepEqual(desktopResult([{...turn(id),items:[user(id),user('other'),answer('wrong')]}],id,'question'),{uncertain:true});
  assert.deepEqual(desktopResult([{...turn(id),status:'interrupted',completedAt:null}],id,'question'),{running:true});
  assert.deepEqual(desktopResult([other,turn(id)],id,'question'),{answer:'correct'});
});

test('a failed desktop turn reports its safe error to WeChat and /errors without replay',async()=>{
  const {bridge,client,enqueue,sent,methods,state}=fixture();
  const records=[];
  bridge.diagnostics={record:(event,data)=>records.push({event,...data})};
  const request=client.request;
  const message='stream disconnected before completion: error sending request';
  client.request=async(method,args)=>{
    const result=await request(method,args);
    if(method==='thread/turns/list'){
      result.data[0].status='failed';
      result.data[0].error={message:'private unrelated error 401'};
      Object.assign(result.data[1],{status:'failed',error:{message:message+' for url https://private.invalid/?token=private',
        additionalDetails:'private credentials'}});
    }
    return result;
  };
  await configureDesktop(bridge,enable);
  await enqueue();
  await bridge.drain();
  const failure=records.find(row=>row.event==='failed');
  assert.equal(failure.code,'stream-send');
  assert.deepEqual(sent.slice(-2),['/history 1','/errors']);
  assert.ok(sent.at(-3).includes(failure.trace));
  assert.match(sent.at(-3),/电脑端接管执行失败.*\n.*回复流/);
  assert.ok(sent.at(-3).includes(message));
  assert.doesNotMatch(JSON.stringify([sent,records]),/private|401|correct/);
  assert.equal(methods.filter(m=>m==='thread/queue/add').length,1);
  assert.equal(records.filter(row=>row.event==='failed').length,1);
  assert.equal(state.queue.length,0);
});

test('confirmed interruptions and unknown failures never reveal untrusted details',async()=>{
  const broken={...turn(id),status:'failed',error:{message:'unrecognized private payload'}};
  assert.deepEqual(desktopResult([broken],id,'question'),{failed:true,code:'unknown'});
  assert.deepEqual(desktopResult([{...broken,status:'interrupted',completedAt:10}],id,'question'),{interrupted:true});
  assert.deepEqual(desktopResult([broken],randomUUID(),'question'),undefined);
});

test('uncertain native submission never falls through to another submit or a fork', async () => {
  const {bridge,state,client,enqueue,sent}=fixture();
  await configureDesktop(bridge,enable);
  let calls=0;
  client.request=async method=>{ if(method==='thread/queue/list') return {data:[]}; calls++; throw new Error('private'); };
  await enqueue();
  await bridge.drain();
  assert.equal(calls,1);
  assert.equal(state.threadId,id);
  assert.match(sent.at(-2),/不要直接重发/);
  assert.equal(sent.at(-1),'/history 1');
  assert.doesNotMatch(sent.join(''),/private/);
});

test('cancelling a native wait only removes our queued item, never interrupts a desktop turn',async()=>{
  const {bridge,client,enqueue,state,sent}=fixture();
  await configureDesktop(bridge,enable);
  const methods=[];
  client.request=async(method,args)=>{
    methods.push(method);
    if(method==='thread/queue/add')return {queuedSubmission:{id:'ours',clientUserMessageId:args.clientUserMessageId}};
    if(method==='thread/turns/list'){
      await bridge.ingest({msgs:[input(2,'/stop')]});
      throw new Error('stopped');
    }
    if(method==='thread/queue/list'&&!state.queue[0].desktop)return {data:[]};
    if(method==='thread/queue/list')return {data:[{id:'other',clientUserMessageId:'other'},
      {id:'ours',clientUserMessageId:state.queue[0].desktop.clientId}]};
    assert.equal(args.queuedSubmissionId,'ours');
    return {deleted:true};
  };
  await enqueue();
  await bridge.drain();
  assert.deepEqual(methods,['thread/queue/list','thread/queue/add','thread/turns/list','thread/queue/list','thread/queue/delete']);
  assert.match(sent.at(-1),/未中断其他任务/);
});

test('a default wait is cancellable, responds to progress, and never uses the desktop queue',async()=>{
  const {bridge,enqueue,state,sent,methods}=fixture();
  bridge.waitForWriter=async (_,signal)=>{
    assert.equal(bridge.runStatus().stage,'waiting');
    await bridge.ingest({msgs:[input(2,'/progress')]});
    await bridge.ingest({msgs:[input(3,'/stop')]});
    signal.throwIfAborted();
  };
  await enqueue();
  await bridge.drain();
  assert.equal(sent[1],'/stop');
  assert.match(sent[2],/等待原对话/);
  assert.match(sent.at(-1),/已取消本条排队/);
  assert.equal(state.queue.length,0);
  assert.equal(state.threadId,id);
  assert.deepEqual(methods,[]);
});

test('a verified wait can be delegated once without a second CLI attempt or a resend', async () => {
  const {bridge,state,catalog,enqueue,sent,methods}=fixture();
  let attempts=0;
  catalog.usable=async()=>thread;
  const withClient=catalog.withClient;
  delete catalog.withClient;
  bridge.run=async()=>{ attempts++; catalog.withClient=withClient; throw {code:'session-writer-conflict'}; };
  let request;
  bridge.waitForWriter=async(_,signal)=>{
    const {waitId,waitUntil}=bridge.runStatus();
    assert.ok(waitId && waitUntil > Date.now());
    request={...enable,waitId};
    assert.match(await bridge.command('/status'),/尚未提交/);
    assert.match(await bridge.command('/progress'),/剩余等待/);
    await assert.rejects(bridge.administer(async()=>{}),{code:'bridge-task-running-wait-before-settings'});
    for (const invalid of [{waitId:randomUUID()},{confirm:false},{enabled:false},{threadId:randomUUID()}]) {
      await assert.rejects(bridge.enableDuringWait({...request,...invalid}),{code:'desktop-confirm-required'});
    }
    assert.equal(desktopEnabled(state),false);
    const consent=bridge.enableDuringWait(request);
    await assert.rejects(bridge.enableDuringWait(request));
    await consent;
    assert.ok(signal.aborted);
    signal.throwIfAborted();
  };
  await enqueue();
  await bridge.drain();
  assert.equal(attempts,1);
  assert.equal(state.threadId,id);
  assert.equal(sent.at(-1),'correct');
  assert.equal(methods.filter(m=>m==='thread/queue/add').length,1);
  await assert.rejects(bridge.enableDuringWait(request),{code:'desktop-confirm-required'});
  await assert.rejects(configureDesktop(bridge,request),{code:'desktop-confirm-required'});
});

for (const reason of ['cancel','expire','unsupported']) {
  test('no delegation when consent races '+reason,async()=>{
    const {bridge,client,enqueue,state,sent,methods}=fixture();
    const request=client.request;
    client.request=async(method,args)=>{
      if(reason==='cancel') bridge.interrupt(bridge.runStatus().id);
      if(reason==='expire') state.queue[0].waitUntil=Date.now()-1;
      if(reason==='unsupported') throw new Error('unavailable');
      return request(method,args);
    };
    bridge.waitForWriter=async()=>{
      await assert.rejects(bridge.enableDuringWait({...enable,waitId:bridge.runStatus().waitId}),
        {code:reason==='unsupported'?'desktop-queue-unavailable':'desktop-confirm-required'});
      if(reason==='unsupported') bridge.interrupt(bridge.runStatus().id);
    };
    await enqueue();
    await bridge.drain();
    assert.equal(desktopEnabled(state),false);
    assert.equal(methods.includes('thread/queue/add'),false);
    assert.equal(state.queue.length,0);
    assert.match(sent.at(-1),reason==='expire'?/等待超时/:/已取消本条排队/);
  });
}

for (const unavailable of ['thread/queue/list','thread/queue/add']) {
  test('a previously enabled chat falls back before submission when unsupported: '+unavailable, async () => {
    const {bridge,catalog,state,client,enqueue,sent} = fixture();
    await configureDesktop(bridge,enable);
    const calls=[];
    client.request=async method=>{
      calls.push(method);
      if(method===unavailable)throw Object.assign(new Error('not supported'),{methodMissing:true});
      return {data:[]};
    };
    bridge.waitForWriter=async()=>{
      if (!state.queue[0].localWait) return;
      assert.equal(state.queue[0].status,'waiting');
      assert.equal(state.queue[0].desktop,undefined);
      assert.equal(bridge.runStatus().stage,'waiting');
      catalog.usable=async()=>thread;
      delete catalog.withClient;
    };
    bridge.run=async input=>{
      assert.equal(input.threadId,id);
      calls.push('run');
      return {threadId:id,text:'local reply'};
    };
    await enqueue();
    await bridge.drain();
    assert.deepEqual(calls,unavailable.endsWith('list')?[unavailable,'run']:['thread/queue/list',unavailable,'run']);
    assert.match(sent[1],/升级 Codex CLI/);
    assert.equal(sent.at(-1),'local reply');
    assert.equal(state.threadId,id);
    assert.equal(desktopEnabled(state),true);
  });
}

test('1 overrides a persistent desktop default for this message, ordinary numbers remain chat input', async()=>{
  const {bridge,state,catalog,enqueue,sent,methods}=fixture();
  await configureDesktop(bridge,enable);
  delete catalog.withClient; // Local turn stub does not implement account inspection.
  const prompts=[];
  bridge.waitForWriter=async(ms,signal)=>{
    assert.ok(ms>0 && ms<=30000);
    await bridge.ingest({msgs:[input(2,'1'),input(3,'2')]});
    assert.ok(signal.aborted);
    catalog.usable=async()=>thread;
  };
  bridge.run=async({threadId,text})=>{prompts.push(text);return {threadId,text:'ok'};};
  await enqueue();
  await bridge.drain();
  assert.match(sent[0],/1 等待.*\n2 电脑接管.*\n3 .*_WX/);
  assert.equal(sent[1],'/stop');
  assert.match(sent[2],/已选择等待/);
  assert.equal(sent.filter(s=>s==='/stop').length,1);
  assert.deepEqual(methods,['thread/queue/list']);
  assert.equal(desktopEnabled(state),true);
  await bridge.ingest({msgs:[input(4,'2'),input(5,'3')]});
  await bridge.drain();
  assert.deepEqual(prompts,['question','2','3']);
});

test('2 from the owner wakes the real reader and delegates once, including after recovery', {timeout:4000}, async()=>{
  const {bridge,state,enqueue,saved,sent,methods}=fixture();
  delete bridge.waitForWriter;
  let calls=0;
  bridge.readUpdates=async signal=>{
    if (++calls===1) return {msgs:[{...input(2,'3'),from_user_id:'other'},
      {...input(3,'3'),create_time_ms:Date.now()-60000},input(4,'/2'),input(4,'/2')]};
    return new Promise(resolve=>signal.addEventListener('abort',()=>resolve({msgs:[]}),{once:true}));
  };
  await enqueue();
  await bridge.drain();
  assert.equal(sent.at(-1),'correct');
  assert.equal(desktopEnabled(state),false);
  const ticket = saved.find(s=>s.queue[0]?.status==='desktop');
  assert.equal(ticket.queue[0].choice,'2');
  assert.ok(ticket.seen.includes('4'));
  Object.assign(state,ticket);
  await bridge.drain();
  assert.equal(sent.at(-1),'correct');
  assert.equal(methods.filter(m=>m==='thread/queue/add').length,1);
  assert.equal(desktopEnabled(state),false);
});

test('one-time desktop consent cannot follow a different provider or workspace',async()=>{
  for (const change of [{cwd:'/other'},{modelProvider:'other'}]) {
    const {bridge,catalog,enqueue,methods}=fixture();
    bridge.waitForWriter=async()=>{
      catalog.select=async()=>({...thread,...change});
      await bridge.ingest({msgs:[input(2,'2')]});
    };
    await enqueue();
    await bridge.drain();
    assert.deepEqual(methods,[]);
  }
});

test('3 forks the original request once and /back restores its parent',async()=>{
  const {bridge,catalog,enqueue,state,methods,sent,saved}=fixture();
  const branch={...thread,id:randomUUID(),forkedFromId:id,title:'demo_WX20261215210000'};
  let forks=0;
  catalog.fork=async parent=>{
    assert.equal(parent.id,id);
    assert.equal(saved.at(-1).queue[0].status,'running');
    forks++;
    return branch;
  };
  bridge.waitForWriter=async()=>bridge.ingest({msgs:[input(2,'3'),input(2,'3')]});
  delete catalog.withClient; // Local turn stub does not implement account inspection.
  const prompts=[];
  bridge.run=async({threadId,text,sandbox})=>{
    prompts.push([threadId,text,sandbox]);
    return {threadId,text:'answer'};
  };
  await enqueue();
  await bridge.drain();
  assert.equal(forks,1);
  assert.deepEqual(prompts,[[branch.id,'question','read-only']]);
  assert.match(sent[2],/_WX\d{14}.*\/back/);
  assert.equal(sent[3],'/back');
  assert.equal(state.threadId,branch.id);
  await bridge.command('/back');
  assert.equal(state.threadId,id);
  assert.deepEqual(methods,[]);
});

test('unsupported one-time takeover allows a fork, missing fork point keeps the parent',async()=>{
  const {bridge,catalog,client,enqueue,state,sent}=fixture();
  client.request=async()=>{throw {methodMissing:true};};
  let calls=0;
  bridge.waitForWriter=async()=>bridge.ingest({msgs:[input(++calls+1,calls===1?'2':'3')]});
  catalog.fork=async()=>{throw {code:'session-no-fork-point'};};
  await enqueue();
  await bridge.drain();
  assert.equal(calls,2);
  assert.match(sent[2],/升级 Codex CLI/);
  assert.match(sent.at(-1),/消息未提交/);
  assert.equal(state.threadId,id);
  assert.equal(desktopEnabled(state),false);
});

test('explicit always takeover is saved for one chat after acknowledgement, skips the next prompt and can be revoked',async()=>{
  const {bridge,enqueue,state,methods,saved,sent}=fixture();
  let menus=0;
  bridge.waitForWriter=async()=>{
    menus++;
    await bridge.ingest({msgs:[input(2,'永远接管')]});
  };
  await enqueue();
  await bridge.drain();
  assert.match(sent[0],/永远接管/);
  assert.match(sent[2],/取消永远接管/);
  assert.equal(sent[3],'/取消永远接管');
  assert.equal(sent.filter(s=>s==='/stop').length,1);
  assert.equal(desktopEnabled(saved.find(s=>s.queue[0]?.status==='desktop')),false);
  assert.equal(state.desktopThreads[id].always,true);
  assert.match(await bridge.command('/status'),/已开启永远接管/);
  assert.equal(desktopEnabled({...state,threadId:randomUUID()}),false);
  await bridge.ingest({msgs:[input(3,'question')]});
  await bridge.drain();
  assert.equal(menus,1);
  assert.equal(methods.filter(m=>m==='thread/queue/add').length,2);
  await bridge.ingest({msgs:[input(4,'/取消永远接管')]});
  await bridge.drain();
  assert.equal(desktopEnabled(state),false);
  assert.match(sent.at(-1),/已关闭/);
});

test('no persistent permission from an uncertain acknowledgement, ordinary text or expired choice',async()=>{
  const {bridge,enqueue,state,client,sent}=fixture();
  assert.equal(await bridge.command('永远接管'),null);
  client.request=async method=>method==='thread/queue/list'?{data:[]}:Promise.reject(new Error('unknown'));
  bridge.waitForWriter=async()=>bridge.ingest({msgs:[input(2,'always take over')]});
  await enqueue();
  await bridge.drain();
  assert.match(sent.at(-2),/不要直接重发/);
  assert.equal(sent.at(-1),'/history 1');
  assert.equal(desktopEnabled(state),false);
  bridge.waitForWriter=async()=>{
    state.queue[0].menu.until=Date.now()-1;
    await bridge.ingest({msgs:[input(4,'永远接管'),input(5,'/stop')]});
  };
  await bridge.ingest({msgs:[input(3,'question')]});
  await bridge.drain();
  assert.match(sent.at(-1),/已取消/);
  assert.equal(desktopEnabled(state),false);
});
