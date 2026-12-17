import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge,emptyState } from '../src/bridge.mjs';
import { cacheReply } from '../src/delivery.mjs';
import { WechatApi,BridgeError } from '../src/wechat.mjs';
import { Diagnostics } from '../src/diagnostics.mjs';
import { Store } from '../src/store.mjs';

function setup(state=emptyState(),answer='answer') {
  const sent=[],calls=[],events=[];
  const bridge=new Bridge({state,workspace:'.',auth:{ownerUserId:'owner'},
    api:{send:async(_,item,text)=>sent.push({context:item.context_token,text})},
    diagnostics:{record:(event,fields)=>events.push({event,...fields})},
    save:async()=>{},log:()=>{},run:async input=>{
      calls.push(input.text);
      return {threadId:'thread',text:answer};
    }});
  async function send(id,text,from='owner') {
    await bridge.ingest({msgs:[{message_id:id,message_type:1,from_user_id:from,context_token:'ctx'+id,
      item_list:[{type:1,text_item:{text}}]}]});
    await bridge.drain();
  }
  return {bridge,state,sent,calls,events,send};
}

test('a 10260-character reply pages without losing characters, and the owner can read it without a turn',async()=>{
  const answer='😀'.repeat(3000)+'好'.repeat(7260);
  const {state,send,sent,calls}=setup(emptyState(),answer);
  await send(1,'long');
  const record=state.replyCache[0];
  assert.equal(record.parts.join(''),answer);
  assert.deepEqual(record.parts.map(p=>Array.from(p).length),[3000,3000,3000,1260]);
  assert.equal(record.next,3);
  assert.equal(sent.at(-1).text,'/next '+record.id);
  assert.equal(sent.filter(s=>s.text.length>100).length,3);
  await send(2,'/next','other');
  assert.equal(record.next,3);
  await send(3,'/next '+record.id);
  assert.deepEqual(sent.at(-1),{context:'ctx3',text:record.parts[3]});
  assert.equal(record.next,4);
  await send(4,'/last');
  assert.equal(record.next,3);
  await send(5,'/next');
  assert.equal(record.next,4);
  await send(6,'/next');
  assert.match(sent.at(-1).text,/没有下一页/);
  assert.deepEqual(calls,['long']);
});

test('WeChat rejection isolates just the remaining body and allows commands after restart',async()=>{
  const {state,bridge,calls,events,send}=setup(emptyState(),'a'.repeat(6000)+'tail');
  const original=bridge.api.send;
  bridge.api.send=async(...args)=>{
    if(args[2]==='tail') throw Object.assign(new BridgeError('wechat-rejected'),{ret:-1,errcode:42});
    return original(...args);
  };
  await send(1,'long');
  assert.equal(state.queue.length,0);
  assert.equal(state.replyCache[0].next,2);
  assert.equal(events.filter(e=>e.event==='sent').length,0);
  const failure=events.find(e=>e.event==='delivery');
  assert.deepEqual([failure.ret,failure.errcode,failure.part,failure.parts],[-1,42,3,3]);
  await send(2,'/status');
  assert.deepEqual(calls,['long']);
  const restarted=setup(structuredClone(state));
  await restarted.send(1,'long');
  assert.equal(restarted.sent.length,0);
  await restarted.send(3,'/resend');
  assert.deepEqual(restarted.sent,[{text:'tail',context:'ctx3'}]);
  await restarted.send(4,'/resend');
  assert.match(restarted.sent.at(-1).text,/没有待补发/);
  assert.equal(restarted.calls.length,0);
});

test('legacy sending status survives a real store round trip without blocking, replay or duplicate sends',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'bridge-delivery-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=new Store(dir);
  const state=emptyState();
  state.queue.push({id:'1',trace:'a123456789ab',status:'sending',reply:['尾'.repeat(60)],text:'old',context_token:'private'});
  await store.save('state.json',state);
  const first=setup(await store.load('state.json'));
  first.bridge.save=s=>store.save('state.json',s);
  await first.bridge.drain();
  assert.equal(first.sent.length,0);
  const saved=await store.load('state.json');
  assert.equal(saved.queue.length,0);
  assert.deepEqual(saved.seen,['1']);
  assert.doesNotMatch(JSON.stringify(saved.replyCache),/private|old/);
  const second=setup(saved);
  await second.send(1,'old');
  await second.send(2,'/resend a123456789ab');
  assert.deepEqual(second.sent,[{text:'尾'.repeat(60),context:'ctx2'}]);
  assert.equal(second.calls.length,0);
});

test('crash during the second POST leaves the first part acknowledged and does not repeat Codex',async()=>{
  const {send,bridge,state}=setup(emptyState(),'a'.repeat(3000)+'b'.repeat(3000)+'tail');
  let interrupted=undefined;
  bridge.api.send=async(_,item,text)=>{if(text.startsWith('b')) interrupted=structuredClone(state);};
  await send(1,'long');
  const next=setup(interrupted);
  await next.bridge.drain();
  assert.equal(next.sent.length,0);
  await next.send(2,'/next '+interrupted.replyCache[0].id);
  assert.match(next.sent[0].text,/未确认/);
  await next.send(3,'/resend');
  assert.deepEqual(next.sent.slice(-2).map(m=>m.text),['b'.repeat(3000),'tail']);
  assert.equal(next.calls.length,0);
});

test('a review and later messages do not displace the unconfirmed tail or break active-run commands',async()=>{
  const {bridge,state,send,sent,calls}=setup();
  const original=cacheReply(state,'a'.repeat(12000)+'tail');
  original.next=4;
  original.uncertain=true;
  bridge.activeRun={id:'active'};
  await send(1,'/last');
  assert.equal(original.next,4);
  assert.equal(original.uncertain,true);
  for (let n=0;n<15;n++) cacheReply(state,'answer').next=1;
  assert.equal(state.replyCache.length,8);
  await send(2,'/resend');
  assert.equal(sent.at(-1).text,'tail');
  assert.equal(bridge.activeRun.id,'active');
  assert.equal(calls.length,0);
});

test('outbound requests are paced even after rejection and diagnostics save only numeric provider fields',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'delivery-log-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const log=new Diagnostics(dir),times=[];
  const api=new WechatApi(async()=>{
    times.push(Date.now());
    return {ok:true,json:async()=>times.length===1 ? {ret:-1,errcode:'123',errmsg:'private'} : {ret:0}};
  });
  const auth={baseUrl:'https://ilinkai.weixin.qq.com/',ownerUserId:'owner'};
  const [a,b]=await Promise.allSettled([api.send(auth,{},'first'),api.send(auth,{},'second')]);
  assert.equal(a.reason.code,'wechat-rejected');
  assert.equal(b.status,'fulfilled');
  assert.ok(times[1]-times[0]>=1050);
  log.record('delivery',{...a.reason,part:2,parts:3});
  await log.pending;
  const {rows}=await log.read();
  assert.deepEqual([rows[0].ret,rows[0].errcode,rows[0].part,rows[0].parts],[-1,123,2,3]);
  assert.doesNotMatch(JSON.stringify(rows),/private/);
});
