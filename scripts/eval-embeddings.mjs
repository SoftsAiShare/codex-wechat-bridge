// Measure the embedding fallback alone, before aliases or command parsers.
// Run against a saved encoder + weights directory with --model-dir <directory>.
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
const {values} = parseArgs({options:{'model-dir':{type:'string'},verbose:{type:'boolean'},typos:{type:'boolean'},audit:{type:'boolean'},voice:{type:'boolean'}}});
const {semanticCommand,rankCommands} = await import(values['model-dir']
  ? pathToFileURL(resolve(values['model-dir'],'command-encoder.mjs')).href
  : '../src/command-encoder.mjs');
const dataset=values.voice?'voice-holdout':values.audit?'audit':values.typos?'typos-holdout':'holdout';
const data=JSON.parse(readFileSync(new URL('./command-'+dataset+'.json',import.meta.url),'utf8'));
const hintOnly = new Set(['grant','switch','stop','effort']);
const result={queries:0,correct:0,wrong:0,abstained:0,top1:0,actions:0,actionHints:0,other:0,falseTriggers:0};
for(const [intent,phrases] of Object.entries(data)){
  for(const phrase of phrases){
    const input='/'+phrase;
    const {command,choices}=semanticCommand(input);
    const [top]=rankCommands(input);
    const expected=intent==='grant'?'/permission':'/'+intent;
    if(intent==='other' || hintOnly.has(intent)){
      if(intent==='other') result.other++;
      else {
        result.actions++;
        if(choices?.some(c=>c.split(' ')[0]===expected)) result.actionHints++;
      }
      if(!command) continue;
      result.falseTriggers++;
    } else {
      result.queries++;
      if(top?.name===intent) result.top1++;
      if(command===(intent==='usage'?'/usage cached':expected)){ result.correct++;continue; }
      if(command) result.wrong++;
      else result.abstained++;
    }
    if(values.verbose) console.log(intent,phrase,command||'-',top?.name,top?.score.toFixed(2));
  }
}
console.log(JSON.stringify(result));
