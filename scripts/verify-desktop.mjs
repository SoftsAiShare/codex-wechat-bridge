// Run with the packaged Node runtime from the staged or installed app directory.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const source = path => readFileSync(new URL('../'+path,import.meta.url));
const {version} = JSON.parse(source('package.json'));
assert.equal(JSON.parse(readFileSync('package.json')).version,version);
assert.ok(readFileSync('web/index.html','utf8').includes('class="version">v'+version+'<'));
assert.ok(readFileSync('src/wechat.mjs','utf8').includes('CodexWeChatBridge/'+version+"'"));
const file = 'src/command-embeddings.json';
const model = readFileSync(file);
assert.ok(source(file).equals(model),'Packaged model differs from source');
const excluded = new Set(['command-samples.json','command-audit.json','command-holdout.json','command-voice.json','command-voice-holdout.json',
  'command-typos-holdout.json','train-embeddings.py']);
for(const entry of readdirSync('.',{recursive:true,withFileTypes:true}))
  assert.ok(!excluded.has(entry.name),'Unexpected training file '+entry.name);

const load = name => import(pathToFileURL(resolve('src',name+'.mjs')).href);
await load('dashboard');
await load('bridge');
const {cacheCommand,cacheReply} = await load('delivery');
const {jobCommand} = await load('jobs');
for (const cmd of ['/next','/last','/resend']) assert.ok(cacheCommand.test(cmd));
for (const cmd of ['/bg','/jobs','/fg 1','/stop 1']) assert.ok(jobCommand.test(cmd));
const longReply = '文'.repeat(9001);
const {parts} = cacheReply({},longReply);
assert.equal(parts.length,4);
assert.equal(parts.join(''),longReply);
assert.ok(readFileSync('web/index.html','utf8').includes('id="cli-refresh"'));
const {desktopResult} = await load('handoff');
const {failureNotice} = await load('diagnostics');
const {translate} = await load('language');
const {historyText} = await load('sessions');
const failure = {status:'failed', error:{message:'stream disconnected before completion: error sending request for url https://private.invalid'},
  items:[{type:'userMessage',clientId:'owner',content:[{type:'text',text:'question'}]}]};
const result = desktopResult([failure],'owner','question');
assert.deepEqual(result,{failed:true,code:'stream-send'});
const notice = failureNotice(result.code,translate('zh-CN'),'012345abcdef','desktop');
assert.match(notice,/012345abcdef/);
for (const text of [notice,historyText([failure],'en')]) {
  assert.match(text,/error sending request/);
  assert.doesNotMatch(text,/private\.invalid/);
}
const {semanticCommand} = await load('command-encoder');
const {slashCommand,unknownCommand} = await load('natural-commands');
const copies = [];
unknownCommand('/swich 2',translate('en'),copies);
assert.deepEqual(copies,['/switch 2']);
assert.equal(slashCommand('/任务２结果'),'/result 2');
assert.ok(readFileSync('web/index.html','utf8').includes('id="task-lifetime"'));
const {Bridge,emptyState} = await load('bridge');
const bridge = new Bridge({state:emptyState(),auth:{ownerUserId:'test'},workspace:process.cwd(),save:async()=>{}});
const {changeTask,parseTaskCommand,timeUntilTask} = await load('tasks');
const now = Date.now();
await changeTask(bridge,parseTaskCommand('/task every 30 minutes Check',now),now);
assert.equal(bridge.state.taskBook.items[0].expiresAt,now+12*3600000);
assert.equal(timeUntilTask(bridge,now+12*3600000),Infinity);
assert.equal(slashCommand('/查看所有任务'),'/tasks');
assert.equal(slashCommand('/查看，后台任务。'),'/jobs');
assert.equal(slashCommand('/切换到，第六个。'),'/switch 6');
assert.equal(semanticCommand('/给我看看，后台的任务。').command,'/jobs');
assert.equal(slashCommand('/切换到第六个'),'/switch 6');
assert.equal(slashCommand('/返回上次对话'),'/back');
assert.equal(slashCommand('/状态查询'),'/status');
assert.equal(slashCommand('/修改思考强度为高'),'/effort 高');
assert.ok(readFileSync('web/index.html','utf8').includes('id="restart"'));
assert.ok(readFileSync('web/app.js','utf8').includes('/api/restart'));
assert.equal(semanticCommand('/查看所有任物').command,'/tasks');
assert.equal(semanticCommand('/how much quota is left').command,'/usage cached');
assert.deepEqual(semanticCommand('/stpo'),{choices:['/stop']});
assert.equal(semanticCommand('查看所有任物').command,undefined);
console.log(process.platform,process.arch,version,'model SHA256',createHash('sha256').update(model).digest('hex'));
