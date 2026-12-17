import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { chooseCodex, schemaFeatures } from '../src/windows-dependencies.mjs';
import { SessionCatalog } from '../src/sessions.mjs';
import { createDashboard } from '../src/dashboard.mjs';
import { Store } from '../src/store.mjs';
import { createControl, controlRequest } from '../src/control.mjs';

const full = { history:true,models:true,usage:true,desktop:true };
test('the dashboard rescans through the live bridge without accepting a path from the browser',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cli-rescan-'));
  const store=new Store(dir);
  let cliBin='private-old';
  const requests=[];
  const close=await createControl({store,snapshot:()=>({cliDiscovery:true,cliBin}),
    operate:(action,input)=>{
      requests.push([action,input]);
      if (input.refresh) cliBin='private-new';
      return {bin:cliBin,code:0,version:'2.0.0',features:full};
    }});
  const dashboard=await createDashboard({store,port:0,manageFn:(action,input)=>controlRequest(store,action,input)});
  t.after(async()=>{dashboard.close();await close();await rm(dir,{recursive:true,force:true});});
  const origin='http://127.0.0.1:'+dashboard.port;
  const html=await fetch(origin).then(r=>r.text());
  assert.match(html,/重新搜索并检测/);
  const token=/name="csrf-token" content="([a-f0-9]+)"/.exec(html)[1];
  const headers={origin,'X-CSRF-Token':token,'Content-Type':'application/json'};
  const url=origin+'/api/compatibility';
  assert.equal((await fetch(url,{headers}).then(r=>r.json())).bin,'private-old');
  const body=JSON.stringify({refresh:true,bin:'untrusted'});
  assert.equal((await fetch(url,{method:'POST',body})).status,403);
  const result=await fetch(url,{method:'POST',headers,body}).then(r=>r.json());
  assert.equal(result.bin,'private-new');
  assert.equal((await controlRequest(store)).cliBin,result.bin);
  assert.deepEqual(requests,[['cli-check',{refresh:false}],['cli-check',{refresh:true}]]);
  assert.doesNotMatch(await fetch(origin+'/api/state').then(r=>r.text()),/private-new/);
});

test('selection prefers capability coverage, then a stable release, while optional gaps never reject a working CLI',async()=>{
  const paths=['limited','full','older','beta','broken'].map(name=>join(tmpdir(),name));
  const versions=['0.200.0','0.180.0','0.99.0','0.180.0-alpha.5','0.220.0'];
  const inspect=async bin=>({bin,code:bin===paths[4]?12:0,version:versions[paths.indexOf(bin)],
    features:{...full,desktop:bin!==paths[0]}});
  assert.equal((await chooseCodex(paths,inspect)).bin,paths[1]);
  assert.equal((await chooseCodex([paths[4],paths[0]],inspect)).bin,paths[0]);
  assert.equal((await chooseCodex([paths[4]],inspect)).code,12);
  assert.equal((await chooseCodex([],inspect)).code,10);
});

test('queue support includes cancellation and client IDs for safe response matching',()=>{
  const schema=names=>({oneOf:names.map(name=>({properties:{method:{enum:[name]}}}))});
  const methods=['thread/read','thread/turns/list','model/list','account/rateLimits/read',
    'thread/queue/add','thread/queue/list','thread/queue/delete'];
  const turns={definitions:{ThreadItem:{oneOf:[{properties:{type:{enum:['userMessage']},clientId:{}}}]}}};
  assert.deepEqual(schemaFeatures(schema(methods),turns),full);
  assert.equal(schemaFeatures(schema(methods.slice(0,-1)),turns).desktop,false);
  assert.equal(schemaFeatures(schema(methods),{}).desktop,false);
  assert.equal(schemaFeatures({}),null);
});

test('legacy history falls back to thread/read only for missing method and preserves reverse order',async()=>{
  const id='11111111-1111-4111-8111-111111111111';
  const catalog=new SessionCatalog({withClient:fn=>fn({request:async method=>{
    if(method==='thread/turns/list')throw {methodMissing:true};
    return {thread:{id,turns:[{id:1},{id:2},{id:3}]}};
  }})});
  assert.deepEqual(await catalog.turns(id,2),[{id:3},{id:2}]);
});

test('CLI details are protected, and reading a warning survives restart without suppressing a new issue',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'cli-warning-'));
  const store=new Store(dir);
  let features={...full,desktop:false}, dashboard, origin, headers;
  const launch=async()=>{
    dashboard=await createDashboard({store,port:0,manageFn:async()=>({running:true,cliBin:'private-path'}),
      inspect:async bin=>({bin,version:'0.1.0',code:0,features})});
    origin='http://127.0.0.1:'+dashboard.port;
    const token=/name="csrf-token" content="([a-f0-9]+)"/.exec(await fetch(origin).then(r=>r.text()))[1];
    headers={origin,'X-CSRF-Token':token,'Content-Type':'application/json'};
  };
  t.after(async()=>{dashboard.close();await rm(dir,{recursive:true,force:true});});
  await launch();
  const read=()=>fetch(origin+'/api/compatibility',{headers}).then(r=>r.json());
  const mark=seen=>fetch(origin+'/api/compatibility',{headers,method:'POST',body:JSON.stringify({seen})}).then(r=>r.json());
  assert.equal((await fetch(origin+'/api/compatibility')).status,403);
  assert.doesNotMatch(await fetch(origin+'/api/state').then(r=>r.text()),/private-path/);
  const first=await read();
  assert.equal(first.bin,'private-path');
  assert.equal(first.unread,true);
  assert.equal((await mark('stale')).unread,true);
  assert.equal((await mark(first.key)).unread,false);
  dashboard.close();
  await launch();
  assert.equal((await read()).unread,false);
  features={...features,models:false};
  assert.equal((await read()).unread,true);
  features=full;
  assert.deepEqual((await read()).issues,[]);
});
