import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { WechatApi } from '../src/wechat.mjs';

const auth = { baseUrl: 'https://ilinkai.weixin.qq.com/', ownerUserId: 'owner', token: 'fake' };
const response = data => ({ ok: true, json: async () => data });
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(run, handler) {
  const requests = [];
  const api = new WechatApi(async (url, options) => {
    const body = JSON.parse(options.body);
    const name = url.pathname.split('/').pop();
    requests.push({ name, body, signal: options.signal });
    return handler(name, body, options.signal);
  });
  const state = emptyState();
  const bridge = new Bridge({ state, api, auth, workspace: '.', run, log: () => {}, save: async () => {} });
  await bridge.ingest({ msgs: [{ message_type: 1, from_user_id: 'owner', message_id: 1, context_token: 'context',
    item_list: [{ type: 1, text_item: { text: 'question' } }] }] });
  return { bridge, state, requests };
}

for (const mode of ['answer', 'failure', 'abort']) {
  test('native typing starts with the correct context and stops on ' + mode, async () => {
    const controller = new AbortController();
    const { bridge, requests, state } = await fixture(async () => {
      await tick();
      if (mode === 'abort') controller.abort();
      if (mode !== 'answer') throw new Error('interrupted');
      return { text: 'answer', threadId: 'test' };
    }, name => response(name === 'getconfig' ? { typing_ticket: 'private-ticket' } : { ret: 0 }));
    await bridge.drain(controller.signal);
    const expected = ['getconfig', 'sendtyping', 'sendtyping'];
    if (mode !== 'abort') expected.push('sendmessage');
    if (mode === 'failure') {
      expected.push('sendmessage');
      assert.equal(requests[4].body.msg.item_list[0].text_item.text,'/history 1');
    }
    assert.deepEqual(requests.map(x => x.name), expected);
    assert.equal(requests[0].body.context_token, 'context');
    assert.equal(requests[0].body.ilink_user_id, 'owner');
    assert.deepEqual(requests.slice(1, 3).map(x => [x.body.ilink_user_id, x.body.typing_ticket, x.body.status]),
      [['owner', 'private-ticket', 1], ['owner', 'private-ticket', 2]]);
    assert.equal(requests[2].signal.aborted, false);
    assert.ok(!JSON.stringify(state).includes('private-ticket'));
    if (mode === 'answer') assert.equal(requests[3].body.msg.item_list[0].text_item.text, 'answer');
  });
}

test('a pending ticket lookup does not block Codex or turn on typing after a fast reply', async () => {
  const { bridge, requests } = await fixture(async () => ({ text: 'fast', threadId: 'test' }),
    (name, body, signal) => name === 'getconfig' ? new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(response({ typing_ticket: 'late' })), { once: true });
    }) : response({ ret: 0 }));
  await bridge.drain();
  assert.deepEqual(requests.map(x => x.name), ['getconfig', 'sendmessage']);
  assert.equal(requests[0].signal.aborted, true);
});

test('typing failures never suppress the reply or run the model twice', async () => {
  for (const failure of ['getconfig', 'sendtyping']) {
    let calls = 0;
    const { bridge, requests } = await fixture(async () => {
      calls++; await tick(); return { text: 'ok', threadId: 'test' };
    }, name => response(name === failure ? { ret: 1 } : { ret: 0, typing_ticket: 'ticket' }));
    await bridge.drain();
    assert.equal(calls, 1);
    assert.equal(requests.filter(x => x.name === 'sendmessage').length, 1);
    assert.equal(requests.at(-1).body.msg.item_list[0].text_item.text, 'ok');
  }
});
