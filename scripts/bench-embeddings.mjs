// CPU-only microbenchmark, no CLI calls, connection, or user data.
import {statSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {semanticCommand} from '../src/command-encoder.mjs';

const messages=['/现在跑到哪里了','/what jobs are scheduled','/现在桥接到哪个会话了','/我还有多少额度',
  '/给我看最后两轮回复','/我想切换到第二条','/把后面剩下的也列一下','/让我瞅瞅之前都聊过些什么'];
const bytes=statSync(new URL('../src/command-embeddings.json',import.meta.url)).size;
const memory=()=>{
  global.gc();
  const {heapUsed,arrayBuffers}=process.memoryUsage();
  return heapUsed+arrayBuffers;
};
const before=memory();
const start=performance.now();
if (semanticCommand(messages[0]).command!=='/progress') throw new Error('Embedding model unavailable');
const coldMs=performance.now()-start;
const delta=memory()-before;
for (let i=0;i<1000;i++) semanticCommand(messages[i%messages.length]);
const times=[];
for (let i=0;i<10000;i++) {
  const text=messages[i%messages.length];
  const begin=performance.now();
  semanticCommand(text);
  times.push((performance.now()-begin)*1000);
}
times.sort((a,b)=>a-b);
console.log(JSON.stringify({bytes,coldMs:+coldMs.toFixed(3),approxRetainedBytes:delta,
  samples:times.length,medianUs:+times[5000].toFixed(2),p95Us:+times[9500].toFixed(2)}));
