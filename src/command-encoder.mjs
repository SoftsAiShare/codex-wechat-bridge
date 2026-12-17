import { readFileSync } from 'node:fs';

// Lazy and entirely offline. A damaged or missing model must not disable
// explicit commands. No user text or query vectors are cached.
let model;
function load() {
  if (model !== undefined) return model;
  try {
    const data = JSON.parse(readFileSync(new URL('./command-embeddings.json',import.meta.url),'utf8'));
    const {version,dim,vocab,intents,weights} = data;
    const bytes = Buffer.from(weights,'base64');
    if (version!==1 || dim!==32 || !Array.isArray(vocab) || !Array.isArray(intents) ||
        bytes.length!==(vocab.length+intents.length)*dim) return model=null;
    const table = new Int8Array(bytes.buffer,bytes.byteOffset,bytes.length);
    const lookup = new Map(vocab.map((key,i)=>[key,i*dim]));
    const prototypes = intents.map((name,i)=>{
      const offset=(vocab.length+i)*dim;
      const vector=table.subarray(offset,offset+dim);
      return {name,vector,norm:Math.hypot(...vector)};
    });
    model={dim,table,lookup,prototypes};
  } catch { model=null; }
  return model;
}

// Mean pooling followed by L2 normalization is equivalent to normalizing
// the sum. The common int8 scale cancels in cosine similarity.
export function rankCommands(text) {
  if (!text.startsWith('/') || text.length>121 || /[\/\\\r\n{}\x60@=]/.test(text.slice(1))) return [];
  const tokens = text.normalize('NFKC').toLowerCase().match(/[a-z]+|[0-9]+|[\u3400-\u9fff]/g) || [];
  if (tokens.length<2 || tokens.length>42) return [];
  const data=load();
  if (!data) return [];
  const {dim,lookup,table,prototypes}=data;
  const words=tokens.map(t=>/^\d+$/.test(t)?'#':t);
  const features=new Set(words);
  const units=features.size;
  let known=0;
  for (const word of features) if (lookup.has(word)) known++;
  if (known<2 || known/units<0.55) return [];
  for (let i=1;i<words.length;i++) features.add(words[i-1]+':'+words[i]);
  const sum=new Int32Array(dim);
  for (const f of features) {
    const offset=lookup.get(f);
    if (offset!==undefined) for (let k=0;k<dim;k++) sum[k]+=table[offset+k];
  }
  const length=Math.hypot(...sum);
  if (!length) return [];
  return prototypes.map(({name,vector,norm})=>{
    let dot=0;
    for (let k=0;k<dim;k++) dot+=sum[k]*vector[k];
    return {name,score:dot/(norm*length),coverage:known/units};
  }).sort((a,b)=>b.score-a.score);
}

// The learned labels never become executable text. Only these queries may
// run automatically. Relay quota checks use existing data, not a paid probe.
const queries = new Map([
  ['sessions','/sessions'],['more','/more'],['status','/status'],['progress','/progress'],
  ['history','/history'],['tasks','/tasks'],['jobs','/jobs'],['permission','/permission'],['models','/models'],
  ['usage','/usage cached'],['errors','/errors'],['logs','/logs'],['help','/help'],
]);
const hints = new Map([
  ...queries,['usage','/usage'],['switch','/switch'],['effort','/effort'],
  ['stop','/stop'],['grant','/permission'],
]);

// Only use this copy for matching. Preserve sentence boundaries, questions
// and numeric separators. Never pass it to a prompt, path or search parser.
export function speechBody(body) {
  if (/[0-9０-９一二两三四五六七八九十]\s*[,，、:：…]\s*[0-9０-９一二两三四五六七八九十]/.test(body)) return body;
  return body.trim()
    .replace(/^(?:(?:嗯+|呃+|唉|哎|那个|那个啥|uh|um|well|okay)[,，、…\s]+)+/i,'')
    .replace(/[０-９]/g,c=>String(c.charCodeAt(0)-0xff10))
    .replace(/[,，、…:：]+/g,' ')
    .replace(/\s+/g,' ')
    .replace(/(?<=[\u3400-\u9fff]) (?=[\u3400-\u9fff])/g,'')
    .trim();
}

function argument(name,text) {
  const number = name==='history'
    ? /(?<![0-9零一二两三四五六七八九十])([1-5一二两三四五])\s*轮|(?:last|past)\s+([1-5])\s+(?:turns?|messages?)/i.exec(text)
    : name==='switch' ? /(?:第|编号为?|列表中?的?)\s*([1-8一二两三四五六七八])(?![0-9一二两三四五六七八九十])|(?:chat|session|conversation)\s*#?([1-8])(?!\d)/i.exec(text)
    : null;
  if (number) {
    const n=number[1] || number[2];
    return ' ' + (Number(n) || '零一二三四五六七八'.indexOf(n.replace('两','二')));
  }
  if (name==='effort') {
    if (/最高|极高|xhigh/i.test(text)) return ' xhigh';
    if (/高|high/i.test(text)) return ' high';
    if (/中等|medium/i.test(text)) return ' medium';
    if (/低|low/i.test(text)) return ' low';
  }
  return '';
}

const unsafe = /不要|别|不用|不想|禁止|取消|删除|清空|清除|停止|终止|中断|切换|切到|换到|选中|改(?:为|成|到|一下|下)|设置成|设为|创建|新建|开启|关闭|重启|暂停|调高|调低|提高|降低|然后|顺便|并且|同时|再把|发给他|翻译|转发|导出|下载|复制|重命名|改名|归档|保存到|整理成|总结|清理|重置权限|训练|如何|怎么做|[;；]|\b(?:not|never|delete|remove|edit|update|modify|stop|cancel|switch|set|change|start|enable|disable|grant|revoke|then|and|export|forward|email|copy|rename|archive|pause|translate|summarize|send to|train|training)\b/i;

// A single misspelt CLI command has no sentence context. Suggest one-edit
// neighbours (including adjacent swaps) without ever executing the correction.
const names = [...queries.keys(), 'quota','switch','connect','stop','interrupt','cancel',
  'effort','reasoning','model','task','pause','resume','delete','result','account','provider',
  'doctor','diagnose','workspace','back','chat','test','new','run'];
function oneEdit(a,b) {
  if (Math.abs(a.length-b.length)>1 || a===b) return false;
  if (a.length>b.length) return oneEdit(b,a);
  let i=0;
  while (i<a.length && a[i]===b[i]) i++;
  if (a.length<b.length) return a.slice(i)===b.slice(i+1);
  return a.slice(i+1)===b.slice(i+1) ||
    (a[i]===b[i+1] && a[i+1]===b[i] && a.slice(i+2)===b.slice(i+2));
}

export function semanticCommand(text) {
  if (!text.startsWith('/') || text.length>121) return {};
  if (/[\r\n]/.test(text)) return {};
  const spoken='/'+speechBody(text.slice(1));
  const word=/^\/([a-z]{3,12})(?:[ \t]+\d+)?[?!.。！？]*$/i.exec(spoken)?.[1].toLowerCase();
  if (word && !names.includes(word)) {
    const choices=names.filter(name=>oneEdit(word,name)).slice(0,2).map(name=>'/'+name);
    if (choices.length) return {choices};
  }
  const ranked=rankCommands(spoken);
  const [best,second]=ranked;
  if (!second || best.name==='other' || best.score<0.50) return {};
  const action=queries.get(best.name);
  const arg=argument(best.name,spoken);
  const invalidCount=best.name==='history' && !arg && /[0-9零一二两三四五六七八九十]+\s*轮|(?:last|past)\s+\d+/i.test(spoken);
  // Be especially conservative when "earlier chats" could mean either
  // titles from the catalog or the contents of the selected thread.
  const closePair=['sessions','history'].includes(best.name) &&
    ['sessions','history'].includes(second.name) && second.score>=0.45;
  const margin=closePair ? 0.30 : 0.16;
  // Similarities are geometric scores, not calibrated probabilities.
  const guarded=unsafe.test(spoken.normalize('NFKC')) ||
    /(?:转入|转后台|放到|转到|挂到|挂起|切回|退回|切至|停掉|结束|撤销|别再)|\b(?:turn (?:off|on)|don['’]t|do not|move .*background|detach|kill)\b/i.test(spoken) ||
    /[0-9一二两三四五六七八九十]\s*[,、:.]\s*[0-9一二两三四五六七八九十]/.test(text.normalize('NFKC'));
  if (action && best.score>=0.74 && best.score-second.score>=margin && best.coverage>=0.70 &&
      !guarded && !invalidCount) return {command:action+arg};
  const choices=ranked.filter(x=>hints.has(x.name) && x.score>=Math.max(0.40,best.score-Math.max(margin,0.25)))
    .slice(0,2).map(x=>hints.get(x.name)+argument(x.name,spoken));
  return {choices:[...new Set(choices)]};
}
