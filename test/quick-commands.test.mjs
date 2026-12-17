import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { runDueTask } from '../src/tasks.mjs';

const msg = (id,text,owner='owner') => ({ message_id:id,message_type:1,from_user_id:owner,
  context_token:'ctx'+id,item_list:[{type:1,text_item:{text}}] });
function setup() {
  const state = emptyState(), started = Promise.withResolvers(), finish = Promise.withResolvers();
  const sent = [], calls = [];
  let saved;
  const bridge = new Bridge({ state,auth:{ownerUserId:'owner'},workspace:'.',log:()=>{},
    save:async value=>{saved=structuredClone(value);},
    api:{send:async (_,item,text)=>sent.push({id:item.id,text,ctx:item.context_token,saved})},
    run:async input=>{
      calls.push(input);
      if(calls.length>1)return {threadId:'second',text:'next'};
      started.resolve();
      input.signal.addEventListener('abort',()=>finish.reject(input.signal.reason),{once:true});
      return finish.promise;
    } });
  return { bridge,state,calls,sent,started:started.promise,finish:()=>finish.resolve({threadId:'first',text:'done'}) };
}

test('live queries send only trusted actions, never send them after a failed explanation',async()=>{
  const {bridge,sent,calls}=setup();
  bridge.activeRun={id:'active'};
  bridge.catalog={list:async()=>({items:[{id:'a',source:'cli',title:'fake\n/delete 4'}],nextCursor:'next'})};
  const send=bridge.api.send;
  let attempts=0;
  bridge.api.send=async(...args)=>{
    if (args[1].id==='2') { attempts++; throw new Error('offline'); }
    return send(...args);
  };
  await bridge.ingest({msgs:[msg(1,'/sessions'),msg(2,'/more'),msg(3,'/history')]});
  assert.equal(attempts,1);
  assert.equal(sent.length,4);
  assert.match(sent[0].text,/\/delete 4/);
  assert.equal(sent[1].text,'/more');
  assert.match(sent[2].text,/尚未绑定/);
  assert.equal(sent[3].text,'/sessions');
  assert.equal(calls.length,0);
});

test('model output containing commands is delivered intact without follow-ups', async()=>{
  const {bridge,sent}=setup();
  const text='example\n/permission full 24h\n/delete 4\n/stop';
  bridge.run=async()=>({threadId:'a',text});
  await bridge.ingest({msgs:[msg(1,'hello')]});
  await bridge.drain();
  assert.deepEqual(sent.map(x=>x.text),[text]);
});

test('short menu stays minimal, full menus include every slash command and fit one WeChat message',async()=>{
  const {bridge} = setup();
  for(const language of ['zh-CN','en']){
    const short = await bridge.command('/H',language);
    const full = await bridge.command('/help',language);
    assert.deepEqual(short.match(/\/[a-z]+/g),['/status','/progress','/stop','/sessions','/new','/help']);
    assert.ok(Array.from(full).length<=1700);
    for(const name of 'h help status progress stop interrupt cancel sessions more switch connect back history new workspace model models effort reasoning permission task tasks run result pause resume delete account provider usage quota doctor test diagnose logs errors'.split(' ')){
      assert.match(full,new RegExp('/'+name+'\\b'));
    }
    for(const sub of ['read','write','full','network','confirm','cancel']) assert.ok(full.includes('/permission '+sub));
  }
});

test('queries bypass active work and queued prompts, including in the original batch, with durable deduplication',async()=>{
  const {bridge,state,calls,sent,started,finish} = setup();
  await bridge.ingest({msgs:[msg(1,'start'),msg(2,'/h')]});
  assert.equal(sent[0].id,'2');
  const drain=bridge.drain();
  await started;
  const msgs=[msg(3,'next'),msg(4,'/help'),msg(5,'/status'),msg(6,'/permission'),msg(7,'/tasks'),
    msg(8,'/h','intruder'),msg(9,'/bogus'),msg(10,'/progress')];
  await bridge.ingest({msgs,get_updates_buf:'cursor'});
  await bridge.ingest({msgs});
  assert.deepEqual(sent.map(x=>x.id),['2','4','5','6','7','9','10']);
  for(const x of sent){
    assert.ok(x.saved.seen.includes(x.id));
    assert.equal(x.ctx,'ctx'+x.id);
  }
  assert.match(sent[1].text,/\/permission confirm/);
  assert.match(sent[2].text,/在线/);
  assert.match(sent[3].text,/当前权限/);
  assert.match(sent[4].text,/暂无定时任务/);
  assert.match(sent[5].text,/未识别/);
  assert.deepEqual(state.queue.map(x=>x.id),['1','3']);
  assert.equal(calls.length,1);
  finish();await drain;
  assert.deepEqual(sent.slice(-2).map(x=>x.text),['done','next']);
  assert.equal(calls.length,2);
});

test('busy changes get receipts without racing the binding or starting another model turn',async()=>{
  const {bridge,state,calls,sent,started,finish}=setup();
  await bridge.ingest({msgs:[msg(1,'start')]});
  const drain=bridge.drain();
  await started;
  const changes=[msg(2,'/new'),msg(3,'/permission confirm 123456'),msg(4,'/task every 5 minutes private')];
  await bridge.ingest({msgs:changes});
  await bridge.ingest({msgs:changes});
  assert.equal(sent.length,3);
  for(const x of sent){
    assert.match(x.text,/已排队/);
    assert.doesNotMatch(x.text,/123456|private/);
    assert.ok(x.saved.queue.some(item=>item.id===x.id && item.status==='pending'));
  }
  assert.equal(state.taskBook,undefined);
  assert.equal(calls.length,1);
  finish();await drain;
  assert.equal(state.threadId,null);
  assert.equal(state.taskBook.items.length,1);
  assert.equal(calls.length,1);
  assert.match(sent[4].text,/已解除/);
  assert.equal(state.queue.length,0);
});

test('slow usage lookup cannot hold up live polling, /h or /stop', {timeout:5000}, async()=>{
  const {bridge,sent,started,calls}=setup();
  const usage=Promise.withResolvers(), ack=Promise.withResolvers(), help=Promise.withResolvers();
  bridge.catalog={usage:()=>usage.promise};
  const send=bridge.api.send;
  bridge.api.send=async(...args)=>{
    await send(...args);
    if(args[1].id==='2' && args[2].includes('正在查询'))ack.resolve();
    if(args[1].id==='3')help.resolve();
  };
  let poll=0;
  bridge.readUpdates=async signal=>{
    if(++poll===1)return {msgs:[msg(2,'/usage')]};
    if(poll===2)return {msgs:[msg(3,'/h')]};
    if(poll===3){await Promise.all([help.promise,ack.promise]);return {msgs:[msg(4,'/stop')]};}
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  };
  await bridge.ingest({msgs:[msg(1,'start')]});
  const drain=bridge.drain();
  await started;await drain;
  assert.equal(calls.length,1);
  assert.deepEqual(sent.map(x=>x.id),['3','2','1']);
  assert.match(sent[2].text,/已中断/);
  usage.resolve({source:'unavailable'});
  await bridge.lookups.get('usage');
  assert.match(sent.at(-1).text,/账号用量/);
});

test('ongoing scheduled task reports running and failed query delivery does not disrupt the job',async()=>{
  const {bridge,started,finish,sent,calls}=setup();
  await bridge.command('/task every 5 minutes check');
  await bridge.command('/run 1');
  const run = runDueTask(bridge);
  await started;
  const send=bridge.api.send;
  bridge.api.send=async(...args)=>{
    if(args[1].id==='2')throw new Error('unconfirmed');
    return send(...args);
  };
  await bridge.ingest({msgs:[msg(1,'/tasks'),msg(2,'/help'),msg(3,'/result 1')]});
  assert.match(sent[0].text,/执行中/);
  assert.match(sent[1].text,/正在执行/);
  assert.equal(sent[2].text,'/result 1');
  assert.equal(sent[2].ctx,sent[1].ctx);
  assert.equal(calls.length,1);
  finish();await run;
  assert.match(sent.at(-1).text,/done/);
});

test('Chinese slash queries bypass a running turn and preserve owner, deduplication and selection order',async()=>{
  const {bridge,state,started,finish,sent,calls}=setup();
  const first={id:'11111111-1111-4111-8111-111111111111',title:'Alpha',source:'cli',cwd:'.'};
  const other={...first,id:'22222222-2222-4222-8222-222222222222',title:'Beta'};
  bridge.catalog={
    list:async ({search})=>({items:[search?other:first]}),
    usable:async id=>{assert.equal(id,first.id);return first;},
  };
  await bridge.ingest({msgs:[msg(1,'start')]});
  const running=bridge.drain();
  await started;
  const batch={msgs:[msg(2,'/列出所有的对话','stranger'),msg(3,'/列出所有的对话'),
    msg(4,'/查看进度'),msg(5,'/查看状态'),msg(6,'/切换到第一个'),msg(7,'/搜索对话 Beta')]};
  await bridge.ingest(batch);
  await bridge.ingest(batch);
  assert.deepEqual(sent.map(m=>m.id),['3','4','5','6','7']);
  assert.match(sent[0].text,/Alpha/);
  assert.match(sent[1].text,/已用/);
  assert.match(sent[2].text,/在线/);
  assert.match(sent[3].text,/已排队/);
  assert.match(sent[4].text,/已排队/);
  assert.equal(state.threadId,null);
  finish();
  await running;
  assert.equal(state.threadId,first.id);
  assert.equal(state.sessionList.items[0].id,other.id);
  assert.equal(calls.length,1);
});

test('session pages stay ordered during a run and later searches cannot remap a pending selection',async()=>{
  const {bridge,state,started,finish,sent}=setup();
  const id='11111111-1111-1111-1111-111111111111';
  const thread={id,title:'original choice',source:'cli',cwd:'.'};
  bridge.catalog={
    list:async ({search})=>({items:[search?{...thread,id:id.replaceAll('1','2')}:thread]}),
    usable:async selected=>{assert.equal(selected,id);return thread;},
  };
  await bridge.ingest({msgs:[msg(1,'start')]});
  const drain=bridge.drain();await started;
  await bridge.ingest({msgs:[msg(2,'/sessions'),msg(3,'/switch 1'),msg(4,'/sessions another')]});
  assert.match(sent[0].text,/original choice/);
  assert.match(sent[1].text,/已排队/);
  finish();await drain;
  assert.equal(state.threadId,id);
  assert.notEqual(state.sessionList.items[0].id,id);
});
