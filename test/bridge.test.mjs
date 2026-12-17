import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { WechatApi, incoming, chunks, trustedUrl } from '../src/wechat.mjs';
import { Store } from '../src/store.mjs';
import { runCodex, codexArgs } from '../src/codex.mjs';

const raw = (id, text = 'hello', owner = 'owner') => ({
  message_type: 1, message_id: id, from_user_id: owner, context_token: 'context',
  item_list: [{ type: 1, text_item: { text } }],
});

test('only the authenticated owner and inbound message type can trigger model work', () => {
  assert.equal(incoming(raw(1, 'hi', 'stranger'), 'owner'), null);
  assert.equal(incoming({ ...raw(1), message_type: 2 }, 'owner'), null);
  assert.equal(incoming({ ...raw(1), message_id: null }, 'owner'), null);
  assert.equal(incoming(raw(1), 'owner').text, 'hello');
});

test('never send credentials to untrusted hosts, insecure URLs or redirects', async () => {
  for (const url of ['http://ilinkai.weixin.qq.com/', 'https://weixin.qq.com.evil.test/', 'https://user:password@weixin.qq.com/', 'https://weixin.qq.com:444/']) {
    assert.throws(() => trustedUrl(url));
  }
  let called = false;
  const api = new WechatApi(async (url, options) => {
    called = true;
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer private');
    assert.equal(JSON.parse(options.body).msg.context_token, 'context');
    return { ok: true, json: async () => ({ ret: 0 }) };
  });
  await api.send({ baseUrl: 'https://ilinkai.weixin.qq.com/', token: 'private', ownerUserId: 'owner' }, raw(1), 'reply');
  assert.equal(called, true);
});

test('provider business errors and stale login are errors even with HTTP 200', async () => {
  const api = new WechatApi(async () => ({ ok: true, json: async () => ({ ret: -14 }) }));
  await assert.rejects(api.updates({ baseUrl: 'https://ilinkai.weixin.qq.com/', token: 'x' }, ''), { code: 'login-expired' });
});

test('atomically persist cursor with inbox; ignore duplicates, preserve resumed thread', async () => {
  const state = emptyState();
  const saved = [];
  const sent = [];
  const sessions = [];
  const bridge = new Bridge({ state, auth: { ownerUserId: 'owner' }, workspace: '.',
    save: async x => saved.push(structuredClone(x)),
    api: { send: async (_, __, text) => sent.push(text) }, log: () => {},
    run: async ({ threadId, text, onThread }) => {
      sessions.push(threadId);
      await onThread('thread-123');
      return { text: `answer:${text}`, threadId: 'thread-123' };
    },
  });
  await bridge.ingest({ msgs: [raw(1), raw(1), raw(2, 'second'), raw(3, 'attack', 'stranger')], get_updates_buf: 'cursor-1' });
  assert.equal(saved[0].cursor, 'cursor-1');
  assert.equal(saved[0].queue.length, 2);
  await bridge.drain();
  assert.deepEqual(sessions, [null, 'thread-123']);
  assert.deepEqual(sent, ['answer:hello', 'answer:second']);
  await bridge.ingest({ msgs: [raw(1)], get_updates_buf: 'cursor-2' });
  await bridge.drain();
  assert.equal(sessions.length, 2);
});

test('a pre-turn writer conflict waits and resumes the same chat and never retries after the turn has started', async () => {
  const threadId = '11111111-1111-4111-8111-111111111111';
  const state = { ...emptyState(), threadId };
  const sent = [], logs = [];
  let attempts = 0, forks = 0, started = false, stored;
  const spawnImpl = (bin, args) => {
    assert.deepEqual(args.slice(-3), ['resume', threadId, '-']);
    attempts++;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    child.stdin.on('finish', () => {
      if (started) child.stdout.write('{"type":"turn.started"}\n');
      child.stderr.write(`private-marker: thread ${threadId} already has an act`);
      child.stderr.end('ive writer (code -32600)');
      child.stdout.end();
      setImmediate(() => child.emit('close', 1));
    });
    return child;
  };
  const bridge = new Bridge({ state, workspace: '.', auth: { ownerUserId: 'owner' },
    save: async next => { stored = structuredClone(next); }, log: line => logs.push(line),
    api: { send: async (_, __, text) => sent.push(text) },
    catalog: {
      usable: async id => ({ id, cwd: '.' }),
      fork: async () => { forks++; },
    },
    run: input => {
      assert.equal(input.threadId, threadId);
      if (!attempts || started) return runCodex({ ...input, spawnImpl });
      assert.equal(stored.threadId, threadId);
      assert.equal(stored.queue[0].status, 'running');
      assert.equal(input.text, 'hello');
      return { threadId, text: 'ok' };
    },
  });
  bridge.waitForWriter = async () => assert.equal(stored.queue[0].status,'waiting');
  await bridge.ingest({ msgs: [raw(1)] });
  await bridge.drain();
  assert.equal(attempts, 1);
  assert.equal(forks, 0);
  assert.equal(state.threadId, threadId);
  assert.match(sent[0], /占用.*排队/);
  assert.equal(sent[1],'ok');
  assert.doesNotMatch([...sent, ...logs].join(''), /private-marker|11111111/);
  started = true;
  await bridge.ingest({ msgs: [raw(2)] });
  await bridge.drain();
  assert.equal(attempts, 2);
  assert.equal(forks, 0);
  assert.match(sent[2], /执行失败/);
  assert.equal(bridge.lastResumeBlocked(), false);
  assert.equal(state.threadId, threadId);
});

test('persistent pre-turn lock gets one retry, releases the backlog and allows switching', async () => {
  const id='11111111-1111-4111-8111-111111111111';
  const next='22222222-2222-4222-8222-222222222222';
  const state={...emptyState(),threadId:id};
  const sent=[],attempts=[],events=[];
  const bridge=new Bridge({state,workspace:'.',auth:{ownerUserId:'owner'},save:async()=>{},log:()=>{},
    diagnostics:{record:(event,data)=>events.push([event,data.code])},
    catalog:{usable:async id=>({id,cwd:'.'}),select:async id=>({id,cwd:'.'})},
    api:{send:async(_,item,text)=>sent.push([item.id,text])},
    run:async({threadId,text})=>{
      attempts.push([threadId,text]);
      if (threadId===id) throw {code:'session-writer-conflict'};
      return {threadId,text:'continued'};
    }});
  let windows=0;
  bridge.waitForWriter=async ms=>{
    if (++windows>1) throw new Error('unexpected repeat');
    assert.ok(ms>0 && ms<=30000);
    await bridge.ingest({msgs:[raw(2,'second'),raw(3,'/switch '+next),raw(4,'continue')]});
  };
  await bridge.ingest({msgs:[raw(1,'first')]});
  await bridge.drain();
  assert.equal(windows,1);
  assert.deepEqual(attempts,[[id,'first'],[id,'first'],[id,'second'],[next,'continue']]);
  assert.equal(events.filter(([event,code])=>event==='failed' && code==='session-lock-persistent').length,2);
  assert.ok(sent.some(([n,s])=>n==='3' && s.includes('取消前一条等待')));
  assert.ok(sent.some(([n,s])=>n==='3' && s==='/stop'));
  for (const n of ['1','2']) {
    const replies=sent.filter(([id])=>id===n).map(([,s])=>s);
    assert.match(replies.at(-2),/未提交.*已释放前台/);
    assert.equal(replies.at(-1),'/sessions');
  }
  assert.deepEqual(sent.at(-1),['4','continued']);
  assert.equal(state.threadId,next);
  assert.equal(bridge.runStatus(),null);
  assert.equal(bridge.jobs.foreground,null);
  assert.equal(state.queue.length,0);
});

test('a busy catalog releases the foreground and a later fresh message gets a new choice',async()=>{
  const state={...emptyState(),threadId:'busy'};
  const sent=[];
  let checks=0,windows=0;
  const bridge=new Bridge({state,workspace:'.',auth:{ownerUserId:'owner'},save:async()=>{},log:()=>{},
    catalog:{usable:async id=>{ if (++checks<4) throw {code:'session-busy'}; return {id,cwd:'.'}; }},
    api:{send:async(_,item,text)=>sent.push(text)},
    run:async({threadId,text})=>({threadId,text})});
  bridge.waitForWriter=async()=>{windows++;};
  await bridge.ingest({msgs:[raw(1)]});
  await bridge.drain();
  assert.equal(checks,2);
  assert.equal(bridge.lastResumeBlocked(),true);
  assert.equal(bridge.runStatus(),null);
  await bridge.ingest({msgs:[raw(2,'fresh')]});
  await bridge.drain();
  assert.equal(windows,2);
  assert.equal(bridge.lastResumeBlocked(),false);
  assert.equal(sent.at(-1),'fresh');
});

test('crash after model started does not execute model again', async () => {
  const state = emptyState();
  state.queue.push({ id: '1', status: 'running', context_token: 'x' });
  const sent = [];
  const bridge = new Bridge({ state, auth: {}, save: async () => {}, log: () => {},
    run: () => { assert.fail('must not replay'); }, api: { send: async (_, __, text) => sent.push(text) } });
  await bridge.drain();
  assert.match(sent[0], /执行中断/);
  assert.deepEqual(sent.slice(1),['/history 1']);
});

test('uncertain delivery preserves the reply without blocking the inbox or replaying work', async () => {
  const state = emptyState();
  let runs = 0, sends = 0;
  const bridge = new Bridge({ state, auth: { ownerUserId: 'owner' }, save: async () => {}, log: () => {},
    run: async () => { runs++; return { text: 'reply', threadId: 't' }; },
    api: { send: async () => { sends++; throw new Error('timeout'); } },
  });
  await bridge.ingest({ msgs: [raw(1)] });
  await bridge.drain();
  assert.equal(state.queue.length,0);
  assert.equal(state.replyCache[0].uncertain,true);
  assert.deepEqual(state.replyCache[0].parts,['reply']);
  await bridge.ingest({msgs:[raw(1)]});
  await bridge.drain();
  assert.equal(runs, 1); assert.equal(sends, 1);
});

test('/new resets thread without calling the model', async () => {
  const state = emptyState(); state.threadId = 'old';
  const bridge = new Bridge({ state, auth: { ownerUserId: 'owner' }, save: async () => {}, log: () => {},
    run: () => assert.fail('must not call'), api: { send: async () => {} } });
  await bridge.ingest({ msgs: [raw(1, '/new')] }); await bridge.drain();
  assert.equal(state.threadId, null);
});

test('Unicode reply chunking preserves emoji', () => {
  const text = '你好🐈'.repeat(1000);
  const parts = chunks(text);
  assert.equal(parts.join(''), text);
  assert.ok(parts.every(x => Array.from(x).length <= 1700));
});

test('state persistence, singleton lock, and Windows credential protection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-wechat-test-'));
  try {
    const store = new Store(dir); await store.init();
    await store.save('state.json', emptyState());
    assert.equal((await store.load('state.json')).cursor, '');
    const unlock = await store.lock();
    await assert.rejects(store.lock(), { code: 'bridge-already-running' }); await unlock();
    const auth = { token: 'synthetic-test-secret', ownerUserId: 'owner' };
    await store.saveAuth(auth);
    const file = await store.load('credentials.json');
    if (process.platform === 'win32') assert.ok(!JSON.stringify(file).includes(auth.token));
    assert.deepEqual(await store.auth(), auth);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Codex args use stdin, no shell, read-only policy and explicit thread, never --last', () => {
  const args = codexArgs({ threadId: 'abc', workspace: '/work' });
  assert.ok(args.includes('read-only')); assert.ok(args.includes('never'));
  assert.deepEqual(args.slice(-3), ['resume', 'abc', '-']);
  assert.ok(!args.includes('--last'));
});

test('Codex parses only final answer, persists thread and sends hostile text as stdin', async () => {
  let input = '';
  let thread;
  const spawnImpl = (bin, args, options) => {
    assert.equal(options.shell, false);
    assert.ok(!args.includes('$(hostile)'));
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin.on('data', x => { input += x; });
    child.stdin.on('finish', () => {
      for (const event of [
        { type: 'thread.started', thread_id: 'thread-1' },
        { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'working' } },
        { type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'answer' } },
        { type: 'turn.completed' },
      ]) child.stdout.write(JSON.stringify(event) + '\n');
      child.stdout.end(); setImmediate(() => child.emit('close', 0));
    });
    return child;
  };
  const result = await runCodex({ text: '$(hostile)', workspace: '.', spawnImpl, onThread: async x => { thread = x; } });
  assert.equal(input, '$(hostile)'); assert.equal(thread, 'thread-1'); assert.equal(result.text, 'answer');
});

test('reconnect notices before a successful final answer do not discard the reply', async () => {
  const run = (events, exitCode = 0) => runCodex({
    text: 'hello', workspace: '.', spawnImpl: () => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      child.stdin.on('finish', () => {
        for (const event of events) child.stdout.write(JSON.stringify(event) + '\n');
        child.stdout.end();
        setImmediate(() => child.emit('close', exitCode));
      });
      return child;
    },
  });
  const start = [{ type: 'thread.started', thread_id: 'abc' }, { type: 'turn.started' },
    { type: 'error', message: 'Reconnecting... 1/5' }];
  const answer = { type: 'item.completed', item: { type: 'agent_message', text: 'recovered' } };
  const done = { type: 'turn.completed' };
  assert.deepEqual(await run([...start, answer, done]), { threadId: 'abc', text: 'recovered' });
  await assert.rejects(run([...start, answer]), { code: 'codex-incomplete-output' });
  await assert.rejects(run([...start, done]), { code: 'codex-incomplete-output' });
  await assert.rejects(run([...start, answer, done], 1), { code: 'codex-turn-failed' });
  await assert.rejects(run([...start, answer, { type: 'turn.failed' }, done]), { code: 'codex-turn-failed' });
  await assert.rejects(run([...start, answer, done, { type: 'error' }]), { code: 'codex-turn-failed' });
});

function hangingChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
}

test('CLI exit releases inherited pipes after draining late JSON without waiting for close', { timeout: 3000 }, async () => {
  const child = hangingChild();
  const result = runCodex({ text: 'hi', workspace: '.', spawnImpl: () => child });
  child.stdout.write('{"type":"thread.started","thread_id":"t"}\n');
  child.emit('exit', 0);
  setImmediate(() => {
    child.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"done"}}\n');
    child.stdout.write('{"type":"turn.completed"}\n');
  });
  assert.deepEqual(await result, { threadId: 't', text: 'done' });
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
});

test('missing close cannot defeat timeout or cancellation', { timeout: 3000 }, async () => {
  for (const abort of [false, true]) {
    const child = hangingChild();
    const controller = new AbortController();
    const result = runCodex({ text: 'hi', workspace: '.', spawnImpl: () => child,
      signal: controller.signal, timeoutMs: abort ? 10000 : 30 });
    if (abort) controller.abort();
    await assert.rejects(result, { code: abort ? 'codex-timeout-or-stopped' : 'codex-run-timeout' });
    assert.ok(child.stdout.destroyed && child.stderr.destroyed);
  }
});

test('exit with inherited pipes still requires a successful exit and a completed turn', { timeout: 3000 }, async () => {
  for (const code of [0, 1]) {
    const child = hangingChild();
    const result = runCodex({ text: 'hi', threadId: 't', workspace: '.', spawnImpl: () => child, timeoutMs: 60 });
    child.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}\n');
    if (code) child.stdout.write('{"type":"turn.completed"}\n');
    child.emit('exit', code);
    await assert.rejects(result, { code: code ? 'codex-turn-failed' : 'codex-incomplete-output' });
  }
});
