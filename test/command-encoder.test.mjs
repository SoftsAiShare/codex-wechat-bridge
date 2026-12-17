import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, copyFile, writeFile, rm, readFile, stat} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import {Bridge,emptyState} from '../src/bridge.mjs';
import {rankCommands,semanticCommand} from '../src/command-encoder.mjs';
import {slashCommand} from '../src/natural-commands.mjs';

test('quantized bilingual embeddings generalize beyond exact rules and training phrases',async()=>{
  const corpus=JSON.parse(await readFile(new URL('../scripts/command-samples.json',import.meta.url),'utf8'));
  const seen=new Set(Object.values(corpus).flat());
  const cases=[
    ['看看我之前的聊天','/sessions'],['现在桥接到哪个会话了','/status'],
    ['把后面剩下的也列一下','/more'],['给我看最后两轮回复','/history 2'],
    ['我还有多少额度','/usage cached'],['现在跑到哪里了','/progress'],
    ['任务进行到哪一步了','/progress'],['看看有哪些自动执行的任务','/tasks'],
    ['现在有哪些模型可以用啊','/models'],['目前能写文件不','/permission'],
    ['上回有没有报错','/errors'],['what jobs are scheduled','/tasks'],
    ['which chats can I pick from','/sessions'],['how much quota do I have left','/usage cached'],
    ['is that job still in progress','/progress'],['what models can I choose from','/models'],
    ['what did you say last time','/history'],['do I have permission to write','/permission'],
  ];
  for (const [question,command] of cases) {
    assert.equal(seen.has(question),false,question);
    const input='/'+question;
    assert.equal(slashCommand(input),input,question);
    assert.equal(semanticCommand(input).command,command,question);
  }
  const model=new URL('../src/command-embeddings.json',import.meta.url);
  assert.ok((await stat(model)).size<64*1024);
});

test('uncertainty, missing context and state changes never trigger an inferred operation',()=>{
  assert.deepEqual(semanticCommand('/让我瞅瞅之前都聊过些什么').choices,['/sessions','/history']);
  assert.deepEqual(semanticCommand('/我想切换到第二条').choices,['/switch 2']);
  assert.deepEqual(semanticCommand('/把思考强度调高一点').choices,['/effort high']);
  for (const text of ['我还有多少额度','/今天吃什么','/帮我把磁盘清空','/我要删除对话',
    '/给我看最后十二轮回复','/别把我的历史消息发给我','/我想把授权提到最高',
    '/我需要管理员权限','/请停止当前任务','/switch to the third session',
    '/delete all chats','/打开文件 /home/user','/切换到第二条然后删除','/test\n/stop']) {
    assert.equal(semanticCommand(text).command,undefined,text);
  }
  assert.deepEqual(rankCommands('我还有多少额度'),[]);
});

test('busy routing handles semantic queries locally and never probes, forks or sends raw text to a model',async()=>{
  const sent=[],queries=[],state=emptyState();
  const bridge=new Bridge({state,auth:{ownerUserId:'owner'},workspace:'.',save:async()=>{},log:()=>{},
    api:{send:async(_,item,reply)=>sent.push(reply)},
    catalog:{usage:async(_,opts)=>{queries.push(opts.refresh);return {source:'unavailable',relay:true};},
      list:async()=>({items:[{title:'choice',id:'1',source:'test'}]})},
    run:async()=>assert.fail('unexpected model call')});
  bridge.activeRun={controller:new AbortController(),stage:'launch',startedAt:Date.now(),lastProgressAt:Date.now()};
  const inputs=['/现在跑到哪里了','/我还有多少额度','/看看我之前的聊天','/我想切换到第二条',
    '/让我瞅瞅之前都聊过些什么','我还有多少额度','/usage'];
  const msgs=inputs.map((text,i)=>({message_type:1,message_id:i,from_user_id:'owner',item_list:[{type:1,text_item:{text}}]}));
  await bridge.ingest({msgs:[...msgs,{...msgs[1],message_id:100,from_user_id:'foreign'}]});
  await bridge.ingest({msgs});
  assert.match(sent[0],/已用/);
  assert.match(sent[1],/主动刷新/);
  assert.equal(sent[2],'/usage');
  assert.match(sent[3],/choice/);
  assert.match(sent[4],/\/switch 2/);
  assert.equal(sent[5],'/switch 2');
  assert.match(sent[6],/\/sessions.*\/history/);
  assert.deepEqual(sent.slice(7,9),['/sessions','/history']);
  assert.deepEqual(queries,[false,true]);
  assert.equal(state.threadId,null);
  assert.deepEqual(state.queue.map(x=>x.text),['我还有多少额度']);
});

test('typos in queries are tolerated, uncertain commands never execute a correction',async()=>{
  for(const [text,command] of [
    ['/查看所有会化','/sessions'],['/查看所有任物','/tasks'],['/查看所有务任','/tasks'],
    ['/查看当前任物进度','/progress'],['/查下本周额渡','/usage cached'],
  ]) assert.equal(semanticCommand(text).command,command,text);
  const bridge=new Bridge({state:emptyState(),auth:{ownerUserId:'owner'},workspace:'.',
    save:async()=>assert.fail('unexpected state change'),log:()=>{},
    run:async()=>assert.fail('unexpected Codex call')});
  for(const [text,hint] of [
    ['/staus','/status'],['/sessons','/sessions'],['/taks','/tasks'],['/stpo','/stop'],
    ['/swich 1','/switch'],['/开起完全访问','/permission'],['/中段当前任务','/stop'],
    ['/授全完全访问','/permission'],
  ]){
    const {command,choices}=semanticCommand(text);
    assert.equal(command,undefined,text);
    assert.ok(choices.includes(hint),text);
    assert.equal(choices.length,new Set(choices).size);
    const reply=await bridge.command(text);
    assert.match(reply,/未识别/,text);
    assert.ok(reply.includes(hint),text);
    assert.equal(await bridge.command(text.slice(1)),null);
  }
  assert.doesNotMatch(await bridge.command('/取消所有任务'),/\/stop/);
  for(const input of ['/查看所有人物','/人物列表','/查看日记','/导出聊天记录','/翻译上条回复','/调整模型训练进度'])
    assert.equal(semanticCommand(input).command,undefined,input);
});

test('evaluation phrases are unique, separate from training and conservative on actions',async()=>{
  const seen=new Set();
  for(const [name,minimum] of [['samples',null],['voice',null],['holdout',100],['typos-holdout',38],['audit',52],['voice-holdout',30]]){
    const corpus=JSON.parse(await readFile(new URL('../scripts/command-'+name+'.json',import.meta.url),'utf8'));
    let correct=0;
    for (const [intent,phrases] of Object.entries(corpus)) {
      for(const phrase of phrases){
        const key=phrase.normalize('NFKC').toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/g,'');
        assert.ok(key && !seen.has(key),name+' duplicate: '+phrase);
        seen.add(key);
        if(minimum===null) continue;
        const input='/'+phrase;
        const {command}=semanticCommand(input);
        if (name==='voice-holdout') {
          const alias=slashCommand(input);
          const resolved=alias===input ? command : alias;
          const expected=['other','grant','stop','switch','effort'].includes(intent) ? undefined :
            intent==='usage'?'/usage cached':'/'+intent;
          assert.equal(resolved,expected,phrase);
        }
        if(!command) continue;
        assert.ok(!['other','grant','stop','switch','effort'].includes(intent),phrase);
        assert.equal(command,intent==='usage'?'/usage cached':'/'+intent,phrase);
        correct++;
      }
    }
    if(minimum!==null) assert.ok(correct>=minimum,name+' query matches: '+correct);
  }
});

test('missing or malformed model leaves deterministic commands usable',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'wx-embedding-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'command-encoder.mjs');
  await copyFile(new URL('../src/command-encoder.mjs',import.meta.url),path);
  for (const state of ['missing','corrupt']) {
    if (state==='corrupt') await writeFile(join(dir,'command-embeddings.json'),'{');
    const {semanticCommand}=await import(pathToFileURL(path).href+'?'+state);
    assert.deepEqual(semanticCommand('/我还有多少额度'),{});
    assert.equal(slashCommand('/展示所有对话'),'/sessions');
  }
});
