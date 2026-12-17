import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { slashCommand } from '../src/natural-commands.mjs';
import { randomUUID } from 'node:crypto';

const msg = (i,text) => ({message_type:1,message_id:i,from_user_id:'owner',item_list:[{type:1,text_item:{text}}]});
function setup(run) {
  const sent=[], calls=[], id=randomUUID();
  const state={...emptyState(),threadId:id,binding:{id,cwd:'.'}};
  const bridge=new Bridge({state,auth:{ownerUserId:'owner'},workspace:'.',log:()=>{},save:async()=>{},
    getSettings:async()=>({intentAI:true,sandbox:'read-only'}),
    api:{send:async(_,item,text)=>sent.push(text)},
    catalog:{usable:async()=>state.binding,list:async()=>({items:[{id,source:'cli',title:'first'}]})},
    run:async input=>{
      calls.push(input.text);
      assert.equal(input.threadId,id);
      if (run) await run(input);
      return {threadId:id,text:'done'};
    }});
  let n=0;
  const ingest=(...texts)=>bridge.ingest({msgs:texts.map(text=>msg(++n,text))});
  return {bridge,state,sent,calls,ingest,id};
}

test('non-slash WeChat text is delivered verbatim, even with an old intent setting',async()=>{
  const {bridge,state,calls,ingest,id}=setup();
  const prompts=['展示所有对话','把我的全部会话展示出来','列出所有的对话','我现在连的是哪个会话呀','查看进度','查看状态','帮助','取消授权申请',
    '查看所有任务','中断当前任务','新建对话','查看模型','设置思考强度为中','查看当前访问权限','开启完全访问',
    '确认授权 123456','查看当前账号用量','每天早上 8 点帮我检查服务器运行状态','切换到第二个对话',
    'list all chats','allow workspace write for 30 minutes','／status','里面有 /stop',' /stop','\n/stop','  text  '];
  for(const text of prompts) assert.equal(await bridge.command(text),null);
  await ingest(...prompts);
  await bridge.drain();
  assert.deepEqual(calls,prompts);
  assert.equal(state.threadId,id);
  assert.equal(state.taskBook,undefined);
  assert.equal(state.sessionList,undefined);
});

test('Chinese query verbs, word order and topic modifiers resolve locally',async()=>{
  for(const verb of ['展示','显示','列出','列举','罗列','查看','查一下','调出']) {
    for(const topic of ['所有对话','全部的会话','所有本地对话','最近的聊天列表','本机已有的对话']) {
      assert.equal(slashCommand('/'+verb+topic),'/sessions',verb+topic);
    }
  }
  for(const phrase of ['请帮我展示一下所有的对话。','麻烦把我的所有对话都展示出来',
    '把全部会话列出来给我看','现在都有哪些会话？','我的对话有哪些','能不能展示所有 Codex 会话']) {
    assert.equal(slashCommand('/'+phrase),'/sessions',phrase);
  }
  for(const [phrase,expected] of [
    ['状态查询','/status'],['查询状态','/status'],['当前状态查询一下','/status'],
    ['查看第一个任务的执行结果','/result 1'],['任务２结果','/result 2'],
    ['查查最近一次中断的原因','/errors'],['这次任务进渡如何','/progress'],
    ['进度查询','/progress'],['权限查询','/permission'],['日志查询','/logs'],['用量查询','/usage cached'],
    ['切回上一次的会话','/back'],['回到上次聊天','/back'],
    ['展示当前对话','/status'],['展示下一页','/more'],['展示最近三轮对话','/history 3'],
    ['展示所有可用的模型','/models'],['展示所有定时任务','/tasks'],['展示当前进度','/progress'],
    ['展示标题包含“论文”的对话','/sessions 论文'],['展示与项目 A 相关的所有会话','/sessions 项目 A'],
  ]) assert.equal(slashCommand('/'+phrase),expected,phrase);
  const {bridge,calls,ingest,sent,state,id}=setup();
  await ingest('/展示所有对话','/展示所有对话然后删除','/不要展示所有对话','/sessions 展示所有对话');
  await bridge.drain();
  assert.match(sent[0],/first/);
  assert.match(sent[1],/未识别.*\/sessions/);
  assert.equal(sent[2],'/sessions');
  assert.equal(sent[3],'/history');
  assert.match(sent[4],/未识别/);
  assert.equal(state.sessionList.search,'展示所有对话');
  assert.equal(state.threadId,id);
  assert.deepEqual(calls,[]);
});

test('dictated commands accept pauses, mixed punctuation and spoken ordinals without rewriting payloads',async()=>{
  for (const [input,expected] of [
    ['/嗯，帮我，查看一下，所有的任务。','/tasks'],
    ['/查询、当前状态？！','/status'],['/status...','/status'],
    ['/请，切换到，第六个。','/switch 6'],['/switch，２。','/switch 2'],
    ['/返回，上次对话。','/back'],['/修改思考强度，为高！','/effort 高'],
    ['/那个，帮我查下，后台任务。','/jobs'],['/把当前任务，挂到后台。','/bg'],
    ['/bg。','/bg'],['/jobs？','/jobs'],['/fg，２。','/fg 2'],
    ['/返回，后台任务，二号。','/fg 2'],['/中断，后台任务，一。','/stop 1'],
    ['/result：２。','/result 2'],['/查看，任务２的结果。','/result 2'],
    ['/搜索，对话，项目 A，v1.2。','/sessions 项目 A，v1.2'],
    ['/搜索对话：“A，B，v2.1！”','/sessions A，B，v2.1！'],
  ]) assert.equal(slashCommand(input),expected,input);
  const {bridge,calls,ingest,state}=setup();
  const raw='嗯，把任务，转入后台。';
  await ingest(raw,'/chat /stop，1。','/sessions 实验，A.1。','/task 每30分钟 汇报 A，B 和 C 的进度。');
  await bridge.drain();
  assert.deepEqual(calls,[raw,'/stop，1。']);
  assert.equal(state.sessionList.search,'实验，A.1。');
  assert.equal(state.taskBook.items[0].prompt,'汇报 A，B 和 C 的进度。');
  for(const text of ['/workspace D:\\My Project，v2.0','/model gpt-6.3-astra','/permission confirm 123，456。','／查看，所有任务。'])
    assert.equal(slashCommand(text),text);
});

test('dictation does not infer consent or merge separate numbers and only exact stops interrupt',async()=>{
  const {bridge,state,id,ingest,sent}=setup();
  const controller=new AbortController();
  bridge.activeRun={id:'in-progress',controller,startedAt:Date.now(),lastProgressAt:Date.now(),stage:'launch'};
  await ingest('/不要，中断当前任务。','/中断，当前任务？','/停止，当前任务，然后切换到第二个。',
    '/查看，后台任务。','/jobs。','/stpo。','/swich，２。');
  assert.equal(controller.signal.aborted,false);
  assert.equal(sent.filter(v=>v.includes('暂无后台任务')).length,2);
  assert.ok(sent.includes('/stop'));
  assert.ok(sent.includes('/switch 2'));
  assert.equal(state.queue.length,0);
  await ingest('/中断，当前任务。');
  assert.equal(controller.signal.aborted,true);
  bridge.activeRun=null;
  for (const input of ['/切换到，第一个？','/不要，切换到第一个。','/请问，切换到第一个。','/切换到，1，2。','/new ？','/新建，对话？','/返回，上次对话？','/转入，后台？']) {
    await bridge.command(input);
    assert.equal(state.threadId,id,input);
    assert.equal(state.previousBindings,undefined,input);
  }
});

test('task lists and live progress use distinct local commands',async()=>{
  for (const phrase of ['查看所有任务','展示全部的任务','列出我的所有任务','任务列表','任务清单','任务',
    '请帮我查看一下所有的定时任务。','把我的任务都列出来','有哪些任务','所有任务有哪些？','当前计划任务',
    'show all tasks','list my scheduled jobs','show all my tasks']) {
    assert.equal(slashCommand('/'+phrase),'/tasks',phrase);
  }
  for (const phrase of ['查看当前任务','任务状态','当前任务进度','正在执行的任务','查看任务的执行进度']) {
    assert.equal(slashCommand('/'+phrase),'/progress',phrase);
  }
  const {bridge,state,calls}=setup();
  await bridge.command('/task 每天 08:00 测试提醒');
  const book=structuredClone(state.taskBook);
  const list=await bridge.command('/查看所有任务');
  assert.match(list,/测试提醒/);
  assert.equal(list,await bridge.command('/tasks'));
  for(const input of ['/删除所有任务','/查看历史任务','/查看已完成的任务','/查看所有任务然后暂停']) {
    const reply=await bridge.command(input);
    assert.match(reply,/未识别.*\/tasks/);
    assert.doesNotMatch(reply,/\/stop/);
  }
  assert.deepEqual(state.taskBook,book);
  assert.deepEqual(calls,[]);
});

test('unknown slash text stays local, /chat is the explicit literal escape',async()=>{
  const {bridge,calls,sent,ingest}=setup();
  await ingest('/','/not-a-command','/不认识的操作','//new','/home/user','/h','/列出所有的对话','/chat /stop');
  await bridge.drain();
  assert.deepEqual(calls,['/stop']);
  assert.equal(sent.filter(reply=>reply.includes('未识别')).length,5);
  assert.match(sent.at(-3),/\/help/);
  assert.match(sent.at(-2),/first/);
});

test('each suggestion gets one copyable message without executing or replaying it', async()=>{
  const {bridge,calls,sent,state}=setup();
  const msgs=[msg(1,'/swich 2'),msg(2,'/stpo'),msg(3,'/暂停定时任务 3')];
  await bridge.ingest({msgs});
  await bridge.drain();
  await bridge.ingest({msgs});
  assert.deepEqual(sent.filter(s=>s.startsWith('/')),['/switch 2','/stop','/pause 3']);
  assert.deepEqual(calls,[]);
  assert.equal(state.queue.length,0);
});

test('plain stop and status do not interrupt or bypass a running turn', {timeout:3000}, async()=>{
  const started=Promise.withResolvers();
  const {bridge,ingest,calls,sent,state}=setup(async input=>{
    if (input.text!=='start') return;
    started.resolve();
    await new Promise((_,reject)=>input.signal.addEventListener('abort',()=>reject(input.signal.reason),{once:true}));
  });
  await ingest('start');
  const draining=bridge.drain();
  await started.promise;
  await ingest('中断当前任务','查看状态','/查看进度','/unknown','/展示所有对话','/不确定的对话操作','/查看所有任务','/查看当前任务','/状态查询');
  assert.equal(bridge.runStatus().stopping,false);
  assert.deepEqual(state.queue.map(item=>item.text),['start','中断当前任务','查看状态']);
  assert.match(sent[0],/已用/);
  assert.match(sent[1],/未识别/);
  assert.match(sent[2],/first/);
  assert.match(sent[3],/未识别.*\/sessions/);
  assert.equal(sent[4],'/sessions');
  assert.deepEqual(sent.slice(4,-3),sent[3].match(/\/[a-z]+/g));
  assert.match(sent.at(-3),/暂无定时任务/);
  assert.match(sent.at(-2),/已用/);
  assert.match(sent.at(-1),/微信桥接在线/);
  await ingest('/stop');
  await draining;
  assert.deepEqual(calls,['start','中断当前任务','查看状态']);
});
