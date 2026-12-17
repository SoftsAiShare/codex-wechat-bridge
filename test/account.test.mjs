import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { Bridge, emptyState } from '../src/bridge.mjs';
import { accountSummary, accountReport, testModel as probe, changeConnection, startOfficialLogin, connectionAction } from '../src/account.mjs';
import { AppServerClient } from '../src/sessions.mjs';
import { runDueTask } from '../src/tasks.mjs';
import { runCodex, codexArgs } from '../src/codex.mjs';
import { createDashboard } from '../src/dashboard.mjs';
import { Store } from '../src/store.mjs';
import { readUsage } from '../src/usage.mjs';

const relay = { model_provider:'sample', model_providers:{ sample:{ requires_openai_auth:false,
  base_url:'https://private.example/v1',auth:{command:'private',args:['private']} } } };
const official = { model_provider:'openai' };
const signedIn = { account:{ type:'chatgpt',email:'private@example.org' },userId:'private' };
const missing = { account:null,requiresOpenaiAuth:true };

function fixture(config = relay, account = null) {
  const calls = [], sent = [];
  const connection = { home:tmpdir(),provider:config.model_provider };
  const state = { ...emptyState(), connection };
  const catalog = { connection,withClient:async callback => callback({ request:async method => {
    if (method === 'config/read') return { config };
    if (method === 'account/read') return account;
    assert.fail(method);
  } }) };
  const bridge = new Bridge({ state,catalog,workspace:tmpdir(),auth:{ownerUserId:'owner'},save:async()=>{},log:()=>{},
    api:{send:async(_,item,text)=>sent.push(text)},run:async input=>{calls.push(input);return { threadId:'chat',text:'ok' };} });
  return { bridge,state,calls,sent };
}

test('distinguishes CLI credentials, helper configuration, env variables and absent official login',()=>{
  assert.equal(accountSummary(official,signedIn,null,{}).credential,'present');
  assert.equal(accountSummary(official,missing,null,{}).issue,'account-missing');
  assert.equal(accountSummary(official,{account:{type:'apiKey'}},null,{}).method,'apiKey');
  assert.equal(accountSummary(official,null,null,{}).credential,'unknown');
  assert.equal(accountSummary(official,signedIn,null,{OPENAI_BASE_URL:'https://example.org'}).official,false);
  const result = accountSummary(relay,signedIn,null,{});
  assert.equal(result.method,'helper');
  assert.equal(result.credential,'configured');
  assert.doesNotMatch(JSON.stringify(result),/private|email|example/);
  const config = { ...relay,model_providers:{sample:{env_key:'CUSTOM_KEY',requires_openai_auth:false}} };
  assert.equal(accountSummary(config,signedIn,null,{}).issue,'account-env-missing');
  const available = accountSummary(config,null,null,{CUSTOM_KEY:'private'});
  assert.equal(available.credential,'present');
  assert.doesNotMatch(JSON.stringify(available),/private|CUSTOM_KEY/);
  assert.throws(()=>accountSummary({model_provider:'unsafe\nprovider'}),{code:'provider-unavailable'});
});

test('account queries bypass active runs, reject foreign users and never expose provider secrets',async()=>{
  const {bridge,sent,calls} = fixture();
  bridge.activeRun = {id:'busy'};
  const msg = (id,text,from='owner')=>({message_id:id,message_type:1,from_user_id:from,item_list:[{type:1,text_item:{text}}]});
  const msgs = [msg(1,'/account'),msg(2,'/provider'),msg(3,'/doctor'),msg(4,'/account','other')];
  await bridge.ingest({msgs});
  await bridge.ingest({msgs});
  assert.equal(sent.length,4);
  assert.match(sent[2],/可能消耗额度/);
  assert.equal(sent[3],'/test');
  assert.equal(calls.length,0);
  assert.match(sent[0],/认证命令/);
  assert.match(sent[1],/sample/);
  assert.match(sent[2],/CODEX_HOME/);
  assert.doesNotMatch(sent.join(' '),/private|example/);
  assert.match(await bridge.command('/doctor','en'),/CLI · Ready/);
  assert.deepEqual(bridge.state.queue,[]);
});

test('credential and provider mismatch failures prevent submission and keep the binding',async()=>{
  for (const [config,auth,provider,code] of [[official,missing,'openai','account-missing'],[relay,null,'openai','provider-mismatch']]) {
    const {bridge,calls,state} = fixture(config,auth);
    state.threadId = 'chat';
    state.binding = {id:'chat',modelProvider:provider};
    await assert.rejects(bridge.execute({text:'private'}),{code});
    assert.equal(state.threadId,'chat');
    assert.equal(calls.length,0);
    assert.equal((await probe(bridge,()=>assert.fail())).code,code);
  }
});

test('every chat, scheduled run and model probe uses the chosen home and provider',async()=>{
  const {bridge,calls,state} = fixture();
  await bridge.execute({text:'private'});
  await bridge.command('/task every 5 minutes test');
  await bridge.command('/run 1');
  assert.ok(await runDueTask(bridge));
  const before = structuredClone(state);
  const result = await probe(bridge,async input=>{ calls.push(input);return {text:'private'}; });
  assert.deepEqual(result,{ok:true});
  assert.deepEqual(before,state);
  assert.equal(calls.length,3);
  for (const input of calls) {
    assert.equal(input.codexHome,tmpdir());
    assert.ok(codexArgs(input).includes('model_provider="sample"'));
  }
  const input = calls.at(-1);
  assert.equal(input.ephemeral,true);
  assert.equal(input.sandbox,'read-only');
  assert.equal(input.threadId,undefined);
  assert.doesNotMatch(input.text,/private/);
  const failure = await probe(bridge,async input=>{
    input.onEvent('warning',{code:'auth'});
    throw new Error('private');
  });
  assert.deepEqual(failure,{ok:false,code:'auth'});
});

test('Codex child environments use only the selected home without modifying the parent',async()=>{
  const original = process.env.CODEX_HOME;
  const home = join(tmpdir(),'selected');
  const spawnImpl = (bin,args,options)=>{
    assert.ok(args.includes('model_provider="sample"'));
    assert.equal(options.env.CODEX_HOME,home);
    const child = Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){}});
    if (args.includes('app-server')) {
      child.stdin.on('data',data=>{
        const {id} = JSON.parse(data);
        if (id) child.stdout.write(JSON.stringify({id,result:{}})+'\n');
      });
    } else setImmediate(()=>child.emit('close',1));
    return child;
  };
  const client = new AppServerClient({connection:{home,provider:'sample'},spawnImpl});
  await client.connect();
  client.close();
  await assert.rejects(runCodex({workspace:tmpdir(),codexHome:home,modelProvider:'sample',spawnImpl,text:'test'}),{code:'codex-turn-failed'});
  assert.equal(process.env.CODEX_HOME,original);
});

test('official login accepts only the official browser origin and cleans up the CLI',async()=>{
  let closed = 0, notify;
  class Fake {
    constructor(options){notify=options.notify;}
    async connect(){}
    async request(method,input){
      if(method==='config/read') return {config:official};
      assert.equal(method,'account/login/start');
      assert.deepEqual(input,{type:'chatgpt'});
      return {type:'chatgpt',authUrl:this.url};
    }
    close(){closed++;}
  }
  Fake.prototype.url = 'https://auth.openai.com.example.org/';
  await assert.rejects(startOfficialLogin({},Fake),{code:'account-login-failed'});
  assert.equal(closed,1);
  if (!process.env.OPENAI_BASE_URL) {
    Fake.prototype.url = 'https://auth.openai.com/oauth/authorize';
    const result = await startOfficialLogin({},Fake);
    assert.equal(result.url,Fake.prototype.url);
    notify('account/login/completed');
    assert.equal(closed,2);
  }
});

test('bad configuration and unconfirmed mutations keep the current state untouched',async()=>{
  const {bridge,state} = fixture();
  const saved = structuredClone(state);
  await assert.rejects(changeConnection(bridge,{}),{code:'account-confirm-required'});
  await assert.rejects(connectionAction(bridge,'model-test',{}),{code:'account-confirm-required'});
  for (const options of [{home:'relative'},{provider:'x\nbad'},{home:'//server/share'}]) {
    await assert.rejects(changeConnection(bridge,{...options,confirm:true}),{code:'account-config-invalid'});
  }
  assert.deepEqual(state,saved);
});

test('authenticated dashboard protects account reads, repair and billable actions',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'bridge-account-'));
  const actions = [];
  const dash = await createDashboard({store:new Store(dir),port:0,manageFn:async action=>{
    actions.push(action);
    return {ok:true};
  }});
  t.after(async()=>{dash.close();await rm(dir,{recursive:true,force:true});});
  const origin = 'http://127.0.0.1:'+dash.port;
  const html = await fetch(origin).then(r=>r.text());
  assert.match(html,/id="account"/);
  const csrf = /name="csrf-token" content="([a-f0-9]+)"/.exec(html)[1];
  const headers = {'X-CSRF-Token':csrf,Origin:origin,'Content-Type':'application/json'};
  assert.equal((await fetch(origin+'/api/account')).status,403);
  assert.equal((await fetch(origin+'/api/account',{headers})).status,200);
  for(const action of ['connection','model-test','repair','official-login']){
    const url = origin+'/api/'+action;
    assert.equal((await fetch(url,{method:'POST',headers:{...headers,Origin:'https://example.org'}})).status,403);
    if(action!=='repair')assert.equal((await fetch(url,{method:'POST',headers,body:'{}'})).status,409);
    if(action!=='official-login')assert.equal((await fetch(url,{method:'POST',headers,body:'{"confirm":true}'})).status,200);
  }
  assert.deepEqual(actions,['account','connection','model-test','repair']);
});

test('relay usage never displays a separately signed-in official account quota',async()=>{
  const methods = [];
  const result = await readUsage({request:async method=>{
    methods.push(method);
    if(method==='config/read')return {config:relay};
    if(method==='account/read')return signedIn;
    return {rateLimits:{primary:{usedPercent:99}}};
  }},tmpdir());
  assert.equal(result.source,'unavailable');
  assert.ok(!methods.includes('account/rateLimits/read'));
});

test('CLI authentication failures are surfaced in chat without forwarding raw errors',async()=>{
  const {bridge,state,sent} = fixture();
  bridge.run = async ({onEvent}) => {
    onEvent('warning',{code:'auth'});
    throw Object.assign(new Error('private'),{code:'codex-turn-failed'});
  };
  state.queue.push({id:'1',status:'pending',text:'hello'});
  await bridge.drain();
  assert.match(sent[0],/认证失败.*doctor/);
  assert.doesNotMatch(sent[0],/private/);
});
