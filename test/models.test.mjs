import test from 'node:test';
import assert from 'node:assert/strict';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { codexArgs } from '../src/codex.mjs';
import { readModels, modelSettings } from '../src/models.mjs';
import { runtimeSettings, adminOperation } from '../src/settings.mjs';
import { runDueTask } from '../src/tasks.mjs';

function fixture() {
  const rows = [{ id: 'first', efforts: ['low', 'high'] }, { id: 'second', efforts: ['low', 'medium', 'persistent'] }];
  const settings = { model: '', sandbox: 'read-only', chatGrant: { owner: 'keep' }, codexBin: 'keep' };
  const store = {
    load: async key => { assert.equal(key, 'config.json'); return { ...settings }; },
    save: async (key, value) => { assert.equal(key, 'config.json'); Object.assign(settings, value); },
  };
  const state = { ...emptyState(), threadId: 'existing', binding: { model: 'first', reasoningEffort: 'high' } };
  const calls = [];
  const bridge = new Bridge({ auth: { ownerUserId: 'tester' }, workspace: process.cwd(), store, state,
    catalog: { models: async () => ({ items: rows, defaultModel: 'first' }) }, save: async () => {},
    api: { send: async () => {} }, run: async input => { calls.push(input); return { threadId: 'existing', text: 'ok' }; } });
  const save = input => adminOperation({ action: 'settings', store, bridge, input });
  return { bridge, store, settings, rows, calls, save };
}

test('model suggestions contain only valid actions, grouped by the query that generated them', async () => {
  const {bridge,rows,settings,calls}=fixture();
  const sent=[];
  bridge.api.send=async (_,item,text)=>sent.push(text);
  let id=0;
  const query=async text=>{
    const start=sent.length;
    await bridge.ingest({msgs:[{message_type:1,message_id:++id,from_user_id:'tester',item_list:[{type:1,text_item:{text}}]}]});
    await bridge.drain();
    return sent.slice(start+1);
  };
  assert.deepEqual(await query('/model unknown'),['/model']);
  assert.deepEqual(await query('/effort'),['/effort low','/effort default']);
  rows[0].efforts=['high\n/delete 9'];
  assert.deepEqual(await query('/effort'),['/effort default']);
  bridge.catalog.models=async()=>{ throw new Error('unavailable'); };
  assert.deepEqual(await query('/model'),['/model default']);
  assert.equal(settings.model,'');
  assert.equal(calls.length,0);
});

test('catalog follows pagination, omits hidden models, private fields and invalid IDs', async () => {
  const request = async (method, params) => {
    if (method === 'config/read') return { config: { model: 'my-model', model_reasoning_effort: 'low', token: 'private' } };
    assert.equal(method, 'model/list');
    if (params.cursor) return { data: [{ id: 'another' }, { id: '--bad' }, { model: 'hidden', hidden: true }] };
    return { data: [{ id: 'alias', model: 'my-model', description: 'private', supportedReasoningEfforts:
      [{ reasoningEffort: 'low' }, { reasoningEffort: 'low' }, { reasoningEffort: 'bad value' }] }], nextCursor: 'more' };
  };
  const list = await readModels({ request }, process.cwd());
  assert.deepEqual(list.items.map(m => m.id), ['my-model', 'another']);
  assert.deepEqual(list.items[0].efforts, ['low']);
  assert.equal(list.defaultModel, 'my-model');
  assert.equal(list.defaultEffort, 'low');
  assert.doesNotMatch(JSON.stringify(list), /private/);
});

test('WeChat selects from the last displayed list, validates paired choices and preserves grants', async () => {
  const { bridge, rows, calls, settings } = fixture();
  assert.match(await bridge.command('/查看模型'), /2\. second/);
  rows.reverse();
  assert.match(await bridge.command('/model 2 persistent'), /second[\s\S]*persistent/);
  assert.match(await bridge.command('/status', 'en'), /Reasoning effort · persistent/);
  assert.match(await bridge.command('/effort high'), /不支持/);
  assert.match(await bridge.command('/model unknown'), /未找到/);
  assert.equal(settings.reasoningEffort, 'persistent');
  assert.equal(settings.model, 'second');
  assert.match(await bridge.command('/设置思考强度为中'), /medium/);
  assert.match(await bridge.command('/model first'), /first/);
  assert.equal(settings.reasoningEffort, '');
  assert.equal(bridge.state.threadId, 'existing');
  assert.equal(settings.chatGrant.owner, 'keep');
  assert.equal(settings.codexBin, 'keep');
  assert.equal(calls.length, 0);
});

test('explicit effort changes validate the model and never infer a setting from a question',async()=>{
  const {bridge,settings,calls}=fixture();
  assert.equal(await bridge.command('修改思考强度为高'),null);
  for(const input of ['/不要修改思考强度为高','/修改思考强度为高？','/请问怎么修改思考强度为高','/修改思考强度为高并切换对话']){
    await bridge.command(input);
    assert.equal(settings.reasoningEffort,undefined,input);
  }
  for(const [input,level] of [['/修改思考强度为高','high'],['/请把思考强度调到低','low'],['/调整推理强度为 high。','high']]){
    assert.match(await bridge.command(input),/已保存/,input);
    assert.equal(settings.reasoningEffort,level);
  }
  assert.match(await bridge.command('/修改思考强度为中'),/不支持/);
  assert.equal(settings.reasoningEffort,'high');
  assert.equal(settings.chatGrant.owner,'keep');
  assert.equal(calls.length,0);
});

test('dashboard validates supported combinations and WeChat sees persisted changes', async () => {
  const { bridge, settings, save } = fixture();
  await assert.rejects(save({ model: 'second', reasoningEffort: 'high' }), { code: 'invalid-reasoning-effort' });
  await assert.rejects(save({ model: 'unknown' }), { code: 'invalid-model' });
  await assert.rejects(save({ reasoningEffort: 'high\n-c' }), { code: 'invalid-reasoning-effort' });
  assert.equal(settings.model, '');
  await save({ model: 'second', reasoningEffort: 'persistent' });
  assert.match(await bridge.command('/effort'), /persistent/);
  await bridge.command('/effort default');
  assert.equal(settings.model, 'second');
  assert.equal(settings.reasoningEffort, '');
  assert.equal(settings.chatGrant.owner, 'keep');
  assert.deepEqual(modelSettings(runtimeSettings(settings), bridge.state.binding), { model: 'second', reasoningEffort: null });
  bridge.catalog.models = async () => { throw new Error('offline'); };
  assert.match(await bridge.command('/model first'), /无法读取/);
  assert.equal(settings.model, 'second');
  await bridge.command('/model default');
  assert.deepEqual(modelSettings(runtimeSettings(settings), bridge.state.binding), { model: 'first', reasoningEffort: 'high' });
});

test('new, resumed and scheduled CLI runs receive the latest model and effort as separate arguments', async () => {
  const { bridge, calls, save } = fixture();
  await bridge.command('/task every 10 minutes check');
  await bridge.command('/model second medium');
  await bridge.execute({ text: 'hello' });
  await bridge.command('/new');
  await bridge.execute({ text: 'hello' });
  await save({ model: 'first', reasoningEffort: 'low' });
  await bridge.command('/run 1');
  await runDueTask(bridge);
  assert.equal(calls.length, 3);
  const args = calls.map(codexArgs);
  assert.ok(args[0].includes('resume'));
  assert.ok(!args[1].includes('resume'));
  assert.ok(args[2].includes('--ephemeral'));
  for (const [i, flags] of args.entries()) {
    assert.equal(flags[flags.indexOf('--model') + 1], i === 2 ? 'first' : 'second');
    assert.ok(flags.includes(i === 2 ? 'model_reasoning_effort="low"' : 'model_reasoning_effort="medium"'));
  }
});
