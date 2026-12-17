import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setImmediate as turn} from 'node:timers/promises';
import {Bridge,emptyState} from '../src/bridge.mjs';
import {runDueTask,timeUntilTask} from '../src/tasks.mjs';
import {adminOperation} from '../src/settings.mjs';
import {createDashboard} from '../src/dashboard.mjs';

const threads=['Alpha','Beta','Gamma','Delta'].map(title=>({title,id:randomUUID(),cwd:'/'+title,source:'cli'}));
const msg=(n,text,owner='owner')=>({message_type:1,message_id:n,from_user_id:owner,context_token:'ctx'+n,
  item_list:[{type:1,text_item:{text}}]});
function fixture() {
  const state={...emptyState(),threadId:threads[0].id,binding:threads[0],workspace:threads[0].cwd};
  const sent=[],calls=[],saved=[],typing=[];
  const select=async id=>threads.find(t=>t.id===id);
  const bridge=new Bridge({state,auth:{ownerUserId:'owner'},workspace:'/default',log:()=>{},
    save:async s=>saved.push(structuredClone(s)),
    catalog:{select,usable:select,list:async()=>({items:threads})},
    api:{send:async(a,item,text)=>sent.push({text,ctx:item.context_token}),
      startTyping:(a,item)=>{typing.push(item.id);return ()=>typing.push('-'+item.id);}},
    run:async input=>{
      const done=Promise.withResolvers();
      calls.push({input,...done});
      input.signal.addEventListener('abort',()=>done.reject(input.signal.reason),{once:true});
      return done.promise;
    }});
  let n=0;
  const ingest=async(...texts)=>bridge.ingest({msgs:texts.map(t=>msg(++n,t))});
  const send=async(...texts)=>{await ingest(...texts);await bridge.drain();};
  const start=async text=>{
    await ingest(text);
    const draining=bridge.drain();
    await turn();
    assert.equal(bridge.runStatus()?.canBackground,true);
    return {draining};
  };
  const detach=async draining=>{
    await ingest('/bg');
    await draining;
    const slot=bridge.jobs.running.get(state.jobSequence);
    assert.ok(slot?.completion);
    return slot;
  };
  return {bridge,state,ingest,send,sent,calls,saved,typing,start,detach};
}

test('detaching releases the reader, keeps the original reply context and never replaces a new foreground',async()=>{
  const {bridge,state,start,detach,send,sent,typing,calls,ingest}=fixture();
  let readers=0;
  bridge.readUpdates=signal=>new Promise((resolve,reject)=>{
    readers++;
    signal.addEventListener('abort',()=>{readers--;reject(signal.reason);},{once:true});
  });
  const {draining}=await start('first');
  assert.equal(readers,1);
  await bridge.ingest({msgs:[msg(75,'/bg','stranger')]});
  assert.ok(bridge.activeRun);
  const slot=await detach(draining);
  assert.equal(readers,0);
  assert.deepEqual(typing,['1','-1']);
  assert.equal(state.queue.length,0);
  assert.equal(bridge.runStatus(),null);
  await send('/sessions','/switch 2');
  const next=await start('second');
  assert.equal(readers,1);
  assert.equal(calls[1].input.threadId,threads[1].id);
  assert.equal(calls[1].input.workspace,'/Beta');
  const id=bridge.runStatus().id;
  await ingest('/jobs');
  assert.match(sent.at(-1).text,/#1.*Alpha/);
  await calls[0].input.onThread(threads[0].id);
  calls[0].resolve({threadId:threads[0].id,text:'one'});
  await slot.completion;
  assert.equal(state.threadId,threads[1].id);
  assert.equal(bridge.runStatus().id,id);
  assert.equal(await bridge.command('/jobs'),'暂无后台任务。');
  assert.equal(sent.at(-1).ctx,'ctx1');
  assert.match(sent.at(-1).text,/后台任务 #1.*已完成 · \d+:\d\d\nAlpha\none/);
  assert.equal(readers,1);
  calls[1].resolve({threadId:threads[1].id,text:'two'});
  await next.draining;
  assert.equal(readers,0);
  assert.equal(sent.at(-1).text,'two');
  await send('/fg 1');
  assert.equal(state.threadId,threads[0].id);
  await bridge.ingest({msgs:[msg(1,'first'),msg(2,'/bg')]});
  assert.equal(state.queue.length,0);
});

test('backgrounding unbinds the chat and the next prompt starts a new chat in the same workspace',async()=>{
  const {bridge,state,start,detach,calls,sent,saved}=fixture();
  const {draining}=await start('long');
  bridge.pendingPermission={id:'old'};
  const slot=await detach(draining);
  assert.equal(state.binding,null);
  assert.equal(state.threadId,null);
  assert.equal(saved.at(-1).threadId,null);
  assert.equal(bridge.pendingPermission,null);
  assert.equal(state.previousBindings.at(-1).id,threads[0].id);
  assert.equal(slot.meta.threadId,threads[0].id);
  assert.match(sent.at(-4).text,/当前未连接对话/);
  assert.match(await bridge.command('/status'),/未连接对话.*新建对话/);
  assert.match(await bridge.command('/status','en'),/No chat connected/);
  assert.match(await bridge.command('/history'),/未连接对话.*\/fg 1/);
  const next=await start('fresh');
  assert.equal(calls[1].input.threadId,null);
  assert.equal(calls[1].input.workspace,threads[0].cwd);
  await calls[1].input.onThread(threads[1].id);
  calls[0].resolve({threadId:threads[0].id,text:'old reply'});
  await slot.completion;
  assert.equal(state.threadId,threads[1].id);
  assert.equal(bridge.jobs.list().length,0);
  calls[1].resolve({threadId:threads[1].id,text:'new reply'});
  await next.draining;
  assert.equal(state.threadId,threads[1].id);
});

test('pending follow-ups are not silently redirected when detaching or detaching again',async()=>{
  const {bridge,state,start,detach,calls,send,ingest,sent}=fixture();
  const {draining}=await start('long');
  await ingest('follow-up');
  const slot=await detach(draining);
  assert.equal(calls.length,1);
  assert.match(sent.at(-2).text,/排队消息未提交/);
  assert.equal(sent.at(-1).text,'/fg 1');
  await send('/back');
  assert.equal(bridge.activeRun,slot.job);
  await ingest('/chat follow-up');
  await send('/bg');
  assert.equal(state.threadId,null);
  assert.equal(state.binding,null);
  assert.equal(state.previousBindings.at(-1).id,threads[0].id);
  assert.equal(calls.length,1);
  assert.match(sent.at(-2).text,/排队消息未提交/);
  assert.equal(bridge.jobs.list()[0].number,1);
  calls[0].resolve({threadId:threads[0].id,text:'done'});
  await slot.completion;
  assert.equal(state.threadId,null);
});

test('a new message following /bg in the same batch starts a fresh chat',async()=>{
  const {bridge,start,calls,ingest}=fixture();
  const {draining}=await start('long');
  await ingest('/bg','fresh');
  await turn();
  const slot=bridge.jobs.running.get(1);
  assert.equal(calls.length,2);
  assert.equal(calls[1].input.threadId,null);
  assert.equal(calls[1].input.text,'fresh');
  calls[1].resolve({threadId:threads[1].id,text:'ok'});
  await draining;
  calls[0].resolve({threadId:threads[0].id,text:'done'});
  await slot.completion;
});

test('job numbers advance across restarts and stale stop commands cannot target a new job',async()=>{
  const {bridge,state,start,detach,calls,send}=fixture();
  state.jobSequence=41;
  const slot=await detach((await start('long')).draining);
  assert.equal(slot.meta.number,42);
  await send('/stop 41');
  assert.equal(calls[0].input.signal.aborted,false);
  await send('/fg 42');
  assert.equal(bridge.activeRun,slot.job);
  await send('/bg');
  assert.equal(state.jobSequence,42);
  assert.equal(state.threadId,null);
  assert.equal(state.previousBindings.length,1);
  calls[0].resolve({threadId:threads[0].id,text:'ok'});
  await slot.completion;
});

test('failure after switching chats suggests the original job before checking history',async()=>{
  const {start,detach,calls,send,sent}=fixture();
  const slot=await detach((await start('first')).draining);
  assert.deepEqual(sent.slice(-3).map(x=>x.text),['/fg 1','/sessions','/jobs']);
  await send('/sessions','/switch 2');
  calls[0].reject({code:'codex-turn-failed',failureCode:'network'});
  await slot.completion;
  assert.match(sent.at(-3).text,/请先返回本任务的对话/);
  assert.deepEqual(sent.slice(-2).map(x=>x.text),['/fg 1','/errors']);
  assert.ok(sent.slice(-3).every(x=>x.ctx==='ctx1'));
});

test('returning a live job queues follow-ups, keeps one writer and sends the answer once',async()=>{
  const {bridge,state,start,detach,send,calls,sent}=fixture();
  const slot=await detach((await start('first')).draining);
  const limit=slot.job.timeoutMs;
  let wakes=0;
  bridge.jobs.wakePoll=()=>wakes++;
  await send('/new','/fg 1','follow-up');
  assert.equal(state.threadId,threads[0].id);
  assert.equal(bridge.runStatus().id,slot.job.id);
  assert.equal(bridge.runStatus().canBackground,true);
  assert.equal(bridge.runStatus().timeoutMs,limit);
  assert.deepEqual(bridge.jobs.list(),[]);
  assert.equal(await bridge.command('/jobs','en'),'No background jobs.');
  assert.doesNotMatch(await bridge.command('/progress'),/后台任务/);
  assert.match(sent.at(-2).text,/已返回前台/);
  assert.equal(sent.at(-1).text,'/bg');
  assert.equal(calls.length,1);
  assert.deepEqual(state.queue.map(x=>x.text),['follow-up']);
  calls[0].resolve({threadId:threads[0].id,text:'original answer'});
  await slot.completion;
  assert.equal(wakes,1);
  assert.equal(bridge.runStatus(),null);
  assert.equal(bridge.jobs.inFlight.size,0);
  assert.equal(sent.filter(s=>s.text.includes('original answer')).length,1);
  assert.deepEqual(sent.at(-1),{text:'original answer',ctx:'ctx1'});
  const drain=bridge.drain();
  await turn();
  assert.equal(calls[1].input.text,'follow-up');
  assert.equal(calls[1].input.threadId,threads[0].id);
  calls[1].resolve({threadId:threads[0].id,text:'ok'});
  await drain;
  assert.equal(state.queue.length,0);
});

test('completed background work leaves the list before delivery and cannot return as a live job',async()=>{
  const {bridge,start,detach,calls,send}=fixture();
  const slot=await detach((await start('first')).draining);
  const wait=Promise.withResolvers(), sending=Promise.withResolvers();
  const original=bridge.api.send;
  bridge.api.send=async(...args)=>{
    if (args[2].includes('done')) {sending.resolve();await wait.promise;}
    return original(...args);
  };
  calls[0].resolve({threadId:threads[0].id,text:'done'});
  await sending.promise;
  assert.equal(bridge.jobs.inFlight.size,1);
  assert.deepEqual(bridge.jobs.list(),[]);
  assert.equal(await bridge.command('/jobs'),'暂无后台任务。');
  await send('/fg 1');
  assert.equal(bridge.runStatus(),null);
  wait.resolve();
  await slot.completion;
  assert.equal(bridge.jobs.inFlight.size,0);
  assert.equal(await bridge.command('/jobs'),'暂无后台任务。');
});

test('return and detach reuse the job number, pending inbox, timeout and original stop controller',async()=>{
  const {bridge,state,start,detach,calls,send,ingest,sent}=fixture();
  const slot=await detach((await start('long')).draining);
  await send('/fg 1','/new');
  assert.equal(bridge.runStatus().id,slot.job.id);
  assert.equal(state.queue[0].text,'/new');
  await ingest('/bg');
  assert.equal(state.queue[0].text,'/new');
  await bridge.drain();
  assert.equal(state.threadId,null);
  assert.equal(state.jobSequence,1);
  assert.equal(state.jobHistory.length,1);
  assert.deepEqual(bridge.jobs.list().map(x=>x.number),[1]);
  await send('/switch '+threads[0].id);
  assert.equal(bridge.runStatus().id,slot.job.id);
  await ingest('/stop 1');
  assert.equal(calls[0].input.signal.aborted,false);
  await ingest('/stop');
  await slot.completion;
  assert.equal(calls[0].input.signal.aborted,true);
  assert.equal(bridge.runStatus(),null);
  assert.equal(await bridge.command('/jobs'),'暂无后台任务。');
  assert.equal(calls.length,1);
  assert.match(sent.at(-1).text,/已中断/);
  assert.doesNotMatch(sent.at(-1).text,/后台任务/);
});

test('numbered interrupts are isolated, /fg cannot start a concurrent writer, and three is the total limit',async()=>{
  const {bridge,state,send,start,detach,calls,sent}=fixture();
  const slots=[];
  await send('/sessions');
  for(let i=0;i<3;i++){
    await send('/switch '+(i+1));
    slots.push(await detach((await start('long')).draining));
  }
  assert.equal(state.threadId,null);
  await send('new thread over limit');
  assert.match(sent.at(-2).text,/3 个任务/);
  assert.equal(sent.at(-1).text,'/jobs');
  await send('/fg 1');
  assert.equal(state.threadId,threads[0].id);
  assert.deepEqual(bridge.jobs.list().map(x=>x.number),[2,3]);
  assert.doesNotMatch(await bridge.command('/jobs'),/#1 /);
  assert.equal(bridge.runStatus().id,slots[0].job.id);
  await send('/bg');
  await send('/switch 4','over limit');
  assert.match(sent.at(-2).text,/3 个任务/);
  assert.equal(sent.at(-1).text,'/jobs');
  assert.equal(calls.length,3);
  await send('/stop 2');
  await slots[1].completion;
  assert.deepEqual(calls.map(x=>x.input.signal.aborted),[false,true,false]);
  assert.equal(bridge.interrupt(slots[1].job.id).interrupted,false);
  const {draining}=await start('available');
  await bridge.ingest({msgs:[msg(65,'/stop 1')]});
  await slots[0].completion;
  assert.equal(bridge.activeRun.id!==slots[0].job.id,true);
  assert.equal(calls[3].input.signal.aborted,false);
  await bridge.ingest({msgs:[msg(66,'/stop')]});
  await draining;
  assert.equal(calls[2].input.signal.aborted,false);
  assert.equal(bridge.interrupt(slots[2].job.id).interrupted,true);
  await slots[2].completion;
  assert.equal(bridge.jobs.running.size,0);
});

test('late thread events and /new keep separate chat identities and recovery never replays work',async()=>{
  const {bridge,state,start,detach,send,sent,calls,saved}=fixture();
  await send('/new');
  const slot=await detach((await start('new question')).draining);
  const restored=structuredClone(saved.at(-1));
  const recovery=new Bridge({state:restored,save:async()=>{},auth:{ownerUserId:'owner'}});
  await recovery.jobs.recover();
  assert.equal(await recovery.command('/jobs'),'暂无后台任务。');
  assert.equal(restored.jobHistory[0].status,'unknown');
  assert.equal(restored.queue.length,0);
  await send('/switch '+threads[2].id);
  await calls[0].input.onThread(threads[1].id);
  calls[0].resolve({threadId:threads[1].id,text:'x'.repeat(4000)});
  await slot.completion;
  assert.equal(state.threadId,threads[2].id);
  assert.equal(slot.meta.threadId,threads[1].id);
  assert.ok(sent.slice(-2).every(s=>s.text.startsWith('后台任务 #1')&&Array.from(s.text).length<=3000));
  assert.ok(!JSON.stringify(state.jobHistory).includes('new question'));
});

test('three-minute reminder is sent once and detaching does not extend the original timeout',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {bridge,start,detach,sent,calls}=fixture();
  const {draining}=await start('long');
  const limit=calls[0].input.timeoutMs;
  t.mock.timers.tick(179999);
  await turn();
  assert.equal(sent.length,0);
  t.mock.timers.tick(1);
  await turn();
  assert.equal(sent.length,2);
  assert.equal(sent[1].text,'/bg');
  assert.match(sent[0].text,/3 分钟.*\/bg/);
  const slot=await detach(draining);
  t.mock.timers.tick(180000);
  await turn();
  assert.equal(sent.filter(m=>m.text.includes('3 分钟')).length,1);
  assert.equal(slot.job.timeoutMs,limit);
  bridge.interrupt(slot.job.id);
  await slot.completion;
});

test('a late /bg cannot move a different foreground run, failed delivery does not replay',async()=>{
  const {bridge,start,detach,calls,state,send}=fixture();
  const {draining}=await start('long');
  const id=bridge.runStatus().id;
  const slot=await detach(draining);
  await send('/new');
  const next=await start('second');
  assert.equal(bridge.jobs.detach(id),null);
  assert.notEqual(bridge.runStatus().id,id);
  const sendMessage=bridge.api.send;
  bridge.api.send=async()=>{throw new Error('network');};
  calls[0].resolve({threadId:threads[0].id,text:'private answer'});
  await slot.completion;
  assert.equal(state.jobHistory[0].status,'unknown');
  assert.doesNotMatch(JSON.stringify(state.jobHistory),/private answer/);
  bridge.api.send=sendMessage;
  calls[1].resolve({threadId:threads[1].id,text:'done'});
  await next.draining;
  await bridge.drain();
  assert.equal(calls.length,2);
});

test('scheduled runs can detach and keep their own history and schedule',async()=>{
  const {bridge,state,ingest,send,calls,sent}=fixture();
  await send('/task 每30分钟 进度');
  const task=state.taskBook.items[0];
  const now=task.nextAt;
  const run=runDueTask(bridge,undefined,()=>now);
  await turn();
  await ingest('/bg');
  await run;
  const slot=bridge.jobs.running.get(1);
  assert.equal(timeUntilTask(bridge,now),Infinity);
  assert.equal(state.threadId,threads[0].id);
  assert.equal(state.binding.id,threads[0].id);
  assert.match(sent.at(-2).text,/当前对话保持不变/);
  await send('/fg 1');
  assert.match(sent.at(-2).text,/定时任务/);
  assert.equal(sent.at(-1).text,'/result 1');
  await send('/new');
  calls[0].resolve({text:'report'});
  await slot.completion;
  assert.equal(state.threadId,null);
  assert.match(sent.at(-1).text,/后台任务 #1.*定时任务 #1/);
  assert.equal(task.history[0].result,'report');
  assert.equal(timeUntilTask(bridge,now),1800000);
});

test('dashboard backgrounds only the displayed run and can switch chats and stop the selected job',async t=>{
  const {bridge,state,start,calls}=fixture();
  const store={load:async (f,d)=>f==='state.json'?state:d};
  const dash=await createDashboard({store,port:0,manageFn:async(action,input)=>{
    if(action==='status')return {running:true,activeRun:bridge.runStatus(),backgroundJobs:bridge.jobs.list()};
    if(action==='background')return {number:bridge.jobs.detach(input.runId)};
    if(action==='interrupt')return bridge.interrupt(input.runId);
    return bridge.administer(()=>adminOperation({bridge,action,input,store}),undefined,true);
  }});
  t.after(dash.close);
  const origin='http://127.0.0.1:'+dash.port;
  const key=/name="csrf-token" content="([a-f0-9]+)"/.exec(await fetch(origin).then(r=>r.text()))[1];
  const post=(op,data,csrf=key)=>fetch(origin+'/api/'+op,{method:'POST',headers:{origin,'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify(data)});
  const {draining}=await start('hello');
  const runId=bridge.runStatus().id;
  assert.equal((await post('background',{runId},'invalid')).status,403);
  assert.deepEqual(await (await post('background',{runId:'stale'})).json(),{number:null});
  assert.equal(state.threadId,threads[0].id);
  assert.deepEqual(await (await post('background',{runId})).json(),{number:1});
  await draining;
  const slot=bridge.jobs.running.get(1);
  const detached=await fetch(origin+'/api/state').then(r=>r.json());
  assert.equal(detached.status.backgroundJobs[0].id,runId);
  assert.equal(detached.binding,null);
  assert.equal(state.threadId,null);
  assert.equal((await post('switch',{threadId:threads[1].id})).status,200);
  assert.equal(state.threadId,threads[1].id);
  assert.equal((await post('switch',{threadId:threads[0].id})).status,200);
  const status=(await fetch(origin+'/api/state').then(r=>r.json())).status;
  assert.deepEqual(status.backgroundJobs,[]);
  assert.equal(status.activeRun.id,runId);
  assert.equal((await (await post('interrupt',{runId})).json()).interrupted,true);
  await slot.completion;
  assert.equal(calls[0].input.signal.aborted,true);
});
