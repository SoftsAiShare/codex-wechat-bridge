import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { AppServerClient, SessionCatalog, SOURCE_KINDS, historyText, sessionSummary, wechatForkTitle } from '../src/sessions.mjs';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { codexArgs } from '../src/codex.mjs';

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const thread = (id = ID1) => ({ id, title: 'Existing GUI thread', cwd: '/existing-work', source: 'vscode',
  model: 'existing-model', modelProvider: 'existing-provider', reasoningEffort: 'high', status: 'notLoaded' });

function fixture(overrides = {}) {
  const sent = [], calls = [];
  const state = emptyState();
  const catalog = {
    list: async () => ({ items: [thread(), thread(ID2)], nextCursor: 'next' }),
    usable: async id => thread(id),
    validateWorkspace: async path => { if (!path.startsWith('/')) throw { code: 'workspace-not-absolute' }; return path; },
    turns: async () => [],
    ...overrides,
  };
  const bridge = new Bridge({ state, catalog, auth: { ownerUserId: 'owner' }, workspace: '/default-work',
    save: async () => {}, log: () => {}, api: { send: async (_, __, text) => sent.push(text) },
    run: async input => { calls.push(input); return { threadId: input.threadId || ID1, text: 'answer' }; },
  });
  let n = 0;
  const send = async text => {
    const start=sent.length;
    await bridge.ingest({ msgs: [{ message_type: 1, message_id: ++n, from_user_id: 'owner',
      item_list: [{ type: 1, text_item: { text } }] }] });
    await bridge.drain();
    return sent[start];
  };
  return { state, bridge, catalog, send, calls, sent };
}

test('listing and switching by cached ordinal bind the original UUID and cwd', async () => {
  const f = fixture();
  assert.match(await f.send('/sessions'), /Existing GUI thread/);
  assert.equal(f.sent[1],'/more');
  assert.match(await f.send('/switch 2'), /已连接已有会话/);
  assert.equal(f.state.threadId, ID2);
  assert.equal(f.state.workspace, '/existing-work');
  await f.send('continue');
  assert.equal(f.calls[0].threadId, ID2);
  assert.equal(f.calls[0].workspace, '/existing-work');
  assert.equal(f.calls[0].model, 'existing-model');
  assert.equal(f.calls[0].modelProvider, 'existing-provider');
  assert.equal(f.calls[0].reasoningEffort, 'high');
});

test('slash-prefixed chat aliases list, page, search and bind without a model call', async () => {
  const pages=[];
  const f=fixture({list:async input=>{
    pages.push(input);
    return {items:[thread(),thread(ID2)],nextCursor:input.cursor?null:'next'};
  }});
  assert.match(await f.send('/列出所有的对话'),/切换到第1个对话.*\n.*下一页/);
  await f.send('/请帮我查看一下全部会话。');
  await f.send('/搜索对话：项目 A');
  await f.send('/下一页');
  assert.deepEqual(pages,[
    {cursor:null,search:null},{cursor:null,search:null},
    {cursor:null,search:'项目 A'},{cursor:'next',search:'项目 A'},
  ]);
  assert.match(await f.send('/下一页'),/没有下一页/);
  assert.equal(f.sent.at(-1),'/sessions');
  await f.send('/切换到第二个对话');
  assert.equal(f.state.threadId,ID2);
  await f.send('/打开第 1 个会话');
  assert.equal(f.state.threadId,ID1);
  await f.send('/返回上一个对话');
  assert.equal(f.state.threadId,ID2);
  await f.send('/新建对话');
  assert.equal(f.state.threadId,null);
  assert.equal(f.calls.length,0);
});

test('short Chinese switch commands bind only a valid number on the last conversation page',async()=>{
  const items=Array.from({length:6},(_,i)=>thread(ID1.replace(/1$/,String(i+1))));
  const f=fixture({list:async()=>({items})});
  assert.match(await f.send('/切换到第六个'),/列表已失效/);
  assert.equal(f.sent.at(-1),'/sessions');
  await f.send('/展示所有对话');
  assert.match(await f.send('/切换到第六个'),/已连接已有会话/);
  assert.equal(f.state.threadId,items[5].id);
  for(const [text,index] of [['/切到第2条',2],['/切换第三个',3],['/请帮我切换到 ４ 号。',4],['/切到5',5]]) {
    await f.send(text);
    assert.equal(f.state.threadId,items[index-1].id,text);
  }
  assert.match(await f.send('/切换到第七个'),/编号不在当前列表/);
  for(const text of ['/第六个','/6','/不要切换到第六个','/切换到第六个？','/切换到第六个模型',
    '/切换到第六个任务','/切换到第六个然后查看进度','/切换倒第六个','/我想切换到第六个']){
    await f.send(text);
    assert.equal(f.state.threadId,items[4].id,text);
  }
  f.state.sessionList.at-=31*60000;
  assert.match(await f.send('/切换到第六个'),/列表已失效/);
  assert.equal(f.state.threadId,items[4].id);
  assert.equal(f.calls.length,0);
  await f.send('切换到第六个');
  assert.equal(f.calls[0].text,'切换到第六个');
  assert.equal(f.calls[0].threadId,items[4].id);
});

test('return to last chat restores the previous binding, not message history',async()=>{
  const f=fixture();
  assert.match(await f.send('/返回上次对话'),/没有可返回/);
  await f.send('/sessions');
  await f.send('/切到1');
  await f.send('/切到2');
  for(const input of ['/不要返回上次对话','/返回上次对话？','/返回上次对话的内容','/返回上次对话并删除']){
    await f.send(input);
    assert.equal(f.state.threadId,ID2,input);
  }
  assert.match(await f.send('/返回上次对话'),/已连接已有会话/);
  assert.equal(f.state.threadId,ID1);
  assert.equal(f.calls.length,0);
});

test('slash-prefixed selections expire, and whole prompts, quotations and bare numbers stay intact',async()=>{
  const f=fixture();
  await f.send('/List all chats');
  f.state.sessionList.at-=31*60000;
  assert.match(await f.send('/切换到第2个对话'),/列表已失效/);
  assert.equal(f.state.threadId,null);
  const prompts=['2','“列出所有的对话”','请解释如何新建对话','不要切换到第2个对话',
    '列出所有的对话并总结内容','切换到第2个对话\n继续实验','请写一段显示对话列表的代码'];
  for(const prompt of prompts) await f.send(prompt);
  assert.deepEqual(f.calls.map(input=>input.text),prompts);
  assert.equal(f.state.threadId,ID1);
});

test('GUI/CLI UUIDs can be bound without a listing', async () => {
  const f = fixture();
  await f.send(`/switch ${ID1}`);
  assert.equal(f.state.threadId, ID1);
  assert.equal(f.calls.length, 0);
});

test('numeric references expire and never implicitly select a different conversation', async () => {
  const f = fixture();
  assert.match(await f.send('/switch 1'), /列表已失效/);
  await f.send('/sessions');
  f.state.sessionList.at = Date.now() - 31 * 60000;
  assert.match(await f.send('/switch 1'), /列表已失效/);
  assert.equal(f.state.threadId, null);
});

test('busy, unavailable or foreign workspaces do not replace the binding', async () => {
  for (const code of ['session-busy', 'workspace-not-found', 'session-input-not-allowed']) {
    const f = fixture({ usable: async () => { throw { code }; } });
    f.state.threadId = ID1;
    await f.send(`/switch ${ID2}`);
    assert.equal(f.state.threadId, ID1);
    assert.equal(f.state.workspace, undefined);
  }
});

test('explicit 1 keeps waiting beyond the choice window without changing the original binding', async () => {
  const f = fixture();
  await f.send('/switch ' + ID1);
  let checks = 0;
  f.catalog.usable = async id => {
    if (++checks <= 2) throw { code:'session-busy' };
    return thread(id);
  };
  const deadlines=[];
  f.bridge.waitForWriter = async () => {
    const run=f.bridge.runStatus();
    deadlines.push(run.waitUntil-run.startedAt);
    if (checks===1) await f.bridge.ingest({msgs:[{message_type:1,message_id:99,from_user_id:'owner',
      item_list:[{type:1,text_item:{text:'1'}}]}]});
  };
  await f.send('continue');
  assert.deepEqual(deadlines,[30000,900000]);
  assert.equal(f.sent.at(-1),'answer');
  await f.send('again');
  assert.equal(f.state.threadId,ID1);
  assert.equal(f.state.previousBindings,undefined);
  assert.deepEqual(f.calls.map(x => [x.threadId,x.text]),[[ID1,'continue'],[ID1,'again']]);
});

test('expired waits are not submitted', async () => {
  const f = fixture();
  await f.send('/switch ' + ID1);
  f.catalog.usable = async () => { throw { code:'session-busy' }; };
  f.bridge.waitForWriter = async () => { f.state.queue[0].waitUntil = Date.now() - 1; };
  await f.send('continue');
  assert.match(f.sent.at(-1), /等待超时/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.state.threadId, ID1);
  assert.equal(f.bridge.lastResumeBlocked(),true);
});

test('new chat titles use Shanghai time and preserve the suffix in the session list', () => {
  const date = new Date('2026-12-31T16:05:09Z');
  const tag = '_WX20270101000509';
  assert.equal(wechatForkTitle('论文_WX20260101160102', date), '论文' + tag);
  assert.equal(wechatForkTitle('项目_WX测试', date), '项目_WX测试' + tag);
  assert.equal(wechatForkTitle('  ', date), '未命名对话' + tag);
  const name = wechatForkTitle('📚'.repeat(80), date);
  assert.equal(name, '📚'.repeat(53) + tag);
  assert.equal(sessionSummary({ ...thread(ID2), name }).title, name);
});

test('selecting a busy thread validates its workspace but defers execution',async () => {
  let checked;
  const catalog = new SessionCatalog({ validateWorkspace: async cwd => {checked=cwd;},
    withClient: async fn => fn({request:async()=>({thread:{...thread(),status:{type:'active'}}})}) });
  const f=fixture();
  f.bridge.catalog=catalog;
  await f.send('/switch ' + ID1);
  assert.equal(f.state.threadId,ID1);
  assert.equal(checked,thread().cwd);
  await assert.rejects(catalog.usable(ID1),{code:'session-busy'});
});

test('/more reuses the cursor/search and updates the ordinal snapshot', async () => {
  const requests = [];
  const f = fixture({ list: async opts => {
    requests.push(opts);
    return { items: [thread(opts.cursor ? ID2 : ID1)], nextCursor: opts.cursor ? null : 'page2' };
  } });
  await f.send('/sessions project'); await f.send('/more');
  assert.deepEqual(requests, [{ cursor: null, search: 'project' }, { cursor: 'page2', search: 'project' }]);
  await f.send('/switch 1'); assert.equal(f.state.threadId, ID2);
});

test('/new, /back and /workspace preserve existing threads and update the workspace', async () => {
  const f = fixture();
  await f.send(`/switch ${ID1}`); await f.send(`/switch ${ID2}`);
  await f.send('/back'); assert.equal(f.state.threadId, ID1);
  await f.send('/new'); assert.equal(f.state.threadId, null);
  assert.equal(f.state.workspace, '/existing-work');
  await f.send('/back'); assert.equal(f.state.threadId, ID1);
  await f.send('/workspace "/different workspace"');
  assert.equal(f.state.threadId, null); assert.equal(f.state.workspace, '/different workspace');
});

test('/history is bounded and excludes tool payloads', async () => {
  const f = fixture({ turns: async (_, count) => {
    assert.equal(count, 2);
    return [{ status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: 'question' }] },
      { type: 'agentMessage', text: 'answer' },
      { type: 'commandExecution', aggregatedOutput: 'sensitive tool text' },
    ] }];
  } });
  f.state.threadId = ID1;
  const reply = await f.send('/history 2');
  assert.match(reply, /question/); assert.match(reply, /answer/); assert.doesNotMatch(reply, /sensitive tool/);
  assert.match(await f.send('/history 100'), /用法/);
});

test('unknown slash commands are not submitted to the model', async () => {
  const f = fixture();
  assert.match(await f.send('/swich 1'),/未识别/);
  assert.equal(f.sent.at(-1), '/switch 1');
  assert.equal(f.calls.length, 0);
});

test('session catalog includes exec and GUI sources and does not provider-filter history', async () => {
  const requests = [];
  const catalog = new SessionCatalog({ withClient: async fn => fn({ request: async (method, params) => {
    requests.push([method, params]);
    return { data: [{ ...thread(), name: 'title', preview: 'private preview', status: { type: 'notLoaded' } }], nextCursor: 'next' };
  } }) });
  const result = await catalog.list({ search: 'title' });
  assert.deepEqual(requests[0][1].sourceKinds, SOURCE_KINDS);
  assert.deepEqual(requests[0][1].modelProviders, []);
  assert.equal(result.items[0].title, 'title');
  assert.ok(!('preview' in result.items[0]));
});

test('durable in-progress status blocks standalone resume even if thread is notLoaded', async () => {
  const catalog = new SessionCatalog({ validateWorkspace: async () => {}, withClient: async fn => fn({
    request: async method => method === 'thread/read'
      ? { thread: { ...thread(), status: { type: 'notLoaded' } } }
      : { data: [{ status: 'inProgress' }] },
  }) });
  await assert.rejects(catalog.usable(ID1), { code: 'session-busy' });
});

test('resuming a session passes its model configuration as arguments, not shell text', () => {
  const args = codexArgs({ threadId: ID1, workspace: '/work', model: 'saved-model',
    modelProvider: 'saved-provider', reasoningEffort: 'high' });
  assert.ok(args.includes('saved-model'));
  assert.ok(args.includes('model_provider="saved-provider"'));
  assert.ok(args.includes('model_reasoning_effort="high"'));
  assert.ok(!args.includes('--last'));
});

test('app-server client handshakes and resolves JSON-RPC responses', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => {};
  let buffer = '';
  const methods = [];
  child.stdin.on('data', bytes => {
    buffer += bytes.toString();
    while (buffer.includes('\n')) {
      const end = buffer.indexOf('\n');
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      methods.push(message.method);
      if (message.id !== undefined) child.stdout.write(JSON.stringify({ id: message.id, result: { ok: true } }) + '\n');
    }
  });
  const client = new AppServerClient({ spawnImpl: () => child });
  try {
    await client.connect();
    assert.deepEqual(await client.request('thread/read', { threadId: ID1 }), { ok: true });
    assert.deepEqual(methods, ['initialize', 'initialized', 'thread/read']);
  } finally { client.close(); }
});

test('history order is oldest to newest', () => {
  const result = historyText([
    { status: 'completed', items: [{ type: 'agentMessage', text: 'second' }] },
    { status: 'completed', items: [{ type: 'agentMessage', text: 'first' }] },
  ]);
  assert.ok(result.indexOf('first') < result.indexOf('second'));
});

test('new conversations get one verified title after creation, including /new and /workspace', async () => {
  const tagged = [];
  const f = fixture({ tagCreated: async id => {
    tagged.push(id);
    return { ...thread(id), title: '测试_WX20261214171905' };
  } });
  f.bridge.run = async input => {
    const id = input.threadId || ID2;
    await input.onThread(id);
    assert.ok(input.threadId || f.state.pendingTitle?.id === id);
    return { threadId: id, text: 'answer' };
  };
  await f.send('first');
  assert.match(await f.send('/status'), /测试_WX20261214171905/);
  await f.send('continue');
  await f.send('/switch ' + ID1);
  await f.send('existing');
  assert.deepEqual(tagged, [ID2]);
  await f.send('/new');
  await f.send('second');
  await f.send('/workspace /project');
  await f.send('third');
  assert.deepEqual(tagged, [ID2, ID2, ID2]);
  assert.equal(f.state.pendingTitle, undefined);
});

test('verify the stored name and retry a lost write without changing the timestamp', async () => {
  const names = [];
  let clients = 0;
  const catalog = new SessionCatalog({ withClient: async callback => {
    clients++;
    return callback({ request: async (method, params) => {
      assert.equal(params.threadId, ID2);
      if (method === 'thread/read') return { thread: { ...thread(ID2),
        createdAt: 1797239945, preview: '新对话\n后续内容', name: names[1] } };
      assert.equal(method, 'thread/name/set');
      names.push(params.name);
      return {};
    } });
  } });
  const result = await catalog.tagCreated(ID2);
  assert.equal(result.title, '新对话_WX20261214171905');
  assert.deepEqual(names, [result.title, result.title]);
  assert.equal(clients, 2);
  await catalog.tagCreated(ID2);
  assert.equal(names.length, 2);
});

test('a failed first title update is retried without replaying a turn', async () => {
  let attempts = 0;
  const f = fixture({ tagCreated: async id => {
    if (++attempts === 1) throw new Error('private name error');
    return { ...thread(id), title: '测试_WX20261214171905' };
  } });
  const reply = await f.send('first');
  assert.match(reply, /重试命名[\s\S]*answer/);
  assert.doesNotMatch(reply, /private name error/);
  assert.equal(f.state.pendingTitle.id, ID1);
  await f.send('next');
  assert.equal(f.state.pendingTitle, undefined);
  assert.equal(f.state.binding.title, '测试_WX20261214171905');
  assert.deepEqual(f.calls.map(c => c.text), ['first', 'next']);
});

test('fork pins the last completed turn, verifies the parent and applies one Shanghai timestamp',async()=>{
  const original={...thread(),name:'draft_WX20260101010000'};
  const branch={...thread(ID2),forkedFromId:ID1,createdAt:Date.parse('2026-12-31T16:05:09Z')/1000};
  const calls=[];
  const client={request:async(method,args)=>{
    calls.push(method);
    if(method==='thread/read')return {thread:args.threadId===ID1?original:branch};
    if(method==='thread/turns/list')return {data:[{id:'live',status:'inProgress'},{id:'done',status:'completed'}]};
    if(method==='thread/fork'){
      assert.equal(args.lastTurnId,'done');
      assert.equal(args.threadId,ID1);
      assert.equal(args.modelProvider,original.modelProvider);
      assert.equal(args.sandbox,'read-only');
      return {thread:branch};
    }
    if(method==='thread/name/set'){
      assert.equal(args.threadId,ID2);
      branch.name=args.name;
      return {};
    }
    assert.fail(method);
  }};
  const catalog=new SessionCatalog({withClient:fn=>fn(client),validateWorkspace:async()=>{}});
  const result=await catalog.fork(original,{sandbox:'danger-full-access'});
  assert.equal(result.title,'draft_WX20270101000509');
  assert.equal(result.forkedFromId,ID1);
  assert.equal(calls.filter(m=>m==='thread/fork').length,1);
  assert.equal(original.name,'draft_WX20260101010000');
  branch.forkedFromId=null;
  await assert.rejects(catalog.fork(original,{}),{code:'session-fork-failed'});
  await assert.rejects(catalog.fork({...original,cwd:'/different'},{}),{code:'session-input-not-allowed'});
});
