import { suggest } from './wechat.mjs';
import { cacheReply, sendPage } from './delivery.mjs';
import { translate } from './language.mjs';
import { labels } from './diagnostics.mjs';

export const jobLimit = 3;
export const jobCommand = /^\/(?:bg|jobs|fg)(?:\s|$)|^\/stop\s+[0-9]+$/i;
const elapsed = start => {
  const seconds = Math.max(0,Math.floor((Date.now()-start)/1000));
  return Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
};
function label(meta,t) {
  return meta.taskId ? t('定时任务','Schedule')+' #'+meta.taskId :
    meta.title || (meta.threadId ? meta.threadId.slice(0,8) : t('新对话','New chat'));
}

// Only the foreground owns the WeChat reader. A detached turn retains its own
// abort controller, original reply context and immutable execution parameters.
export class JobPool {
  // Only executing background jobs belong in running. Keep ownership of
  // detached work through foreground returns and final delivery separately.
  running = new Map();
  inFlight = new Set();
  resumed = null;
  constructor(bridge) { this.bridge=bridge; }
  get full() { return this.running.size >= jobLimit; }
  hasSchedule(id) {
    return [...this.inFlight].some(slot=>slot.meta.taskId===id);
  }
  forThread(id) {
    return id && [...this.running.values()].find(slot=>slot.meta.threadId===id);
  }
  desktopTracking(threadId) {
    const background = this.forThread(threadId);
    const slot = background || this.bridge.activeRun?.slot;
    const ticket = slot?.item?.desktop;
    if (!slot?.job?.desktop || !slot.job.ready || slot.job.controller.signal.aborted ||
        ticket?.threadId !== threadId || !ticket?.clientId) return;
    return {clientId:ticket.clientId,number:slot.meta?.number,background:!!background};
  }
  list() {
    return [...this.running.values()].map(({meta,job})=>({
      ...meta, id:job.id, stage:job.stage, lastProgressAt:job.lastProgressAt,
      stopping:job.controller.signal.aborted, desktop:!!job.desktop,
    }));
  }
  canDetach(job) {
    return !!job && (this.foreground?.job===job || this.resumed?.job===job) &&
      job.ready && !job.controller.signal.aborted && !this.full;
  }
  resume(threadId,number) {
    const b=this.bridge, slot=this.forThread(threadId);
    if (!slot || (number!=null && slot.meta.number!==number) || b.activeRun || this.foreground ||
        !slot.job.ready || slot.job.controller.signal.aborted || slot.meta.taskId) return null;
    this.running.delete(slot.meta.number);
    this.resumed=slot;
    b.activeRun=slot.job;
    b.record('foreground',slot.job.trace);
    return slot.meta.number;
  }
  releaseResumed(slot) {
    if (this.resumed!==slot) return;
    this.resumed=null;
    if (this.bridge.activeRun===slot.job) this.bridge.activeRun=null;
    this.wakePoll?.();
  }
  endExecution(job) {
    job.ready=false;
    const slot=job.slot;
    if (slot?.meta) this.running.delete(slot.meta.number);
    if (this.resumed?.job===job) job.stage='sending';
    else if (this.bridge.activeRun===job) this.bridge.activeRun=null;
  }
  attach(job,reader,done) {
    const slot=this.foreground;
    if (!slot) return;
    Object.assign(slot,{job,reader,done});
    job.slot=slot;
    job.ready=true;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer=setTimeout(async()=>{
      try {
        const b=this.bridge, t=translate(await b.getLanguage());
        if (!this.canDetach(job) || job!==b.activeRun) return;
        const context = slot.item || {context_token:b.state.taskContext};
        await b.api.send(b.auth,context,
          t('已运行 3 分钟。发送 /bg 转入后台，可切换对话，完成后会在微信通知。继续等待无需操作。',
            'Running for 3 minutes. Send /bg to switch chats and get the result here, or keep waiting.'),slot.signal);
        if (this.canDetach(job) && job===b.activeRun) await b.api.send(b.auth,context,'/bg',slot.signal);
      } catch { this.bridge.record('delivery',job.trace); }
    },180000);
    slot.timer.unref?.();
  }
  leaveChat(slot) {
    if (!slot.item) return; // Ephemeral schedules never own the selected chat.
    const b=this.bridge;
    for (const queued of b.state.queue) {
      if (/^\/(?:new|back|switch|connect|workspace|fg)(?:\s|$)/i.test(queued.text)) break;
      if (queued.status==='pending' && queued.afterBackground!==slot.job.id &&
          (!queued.text.startsWith('/') || /^\/chat\s/i.test(queued.text))) queued.detachedJob=slot.meta.number;
    }
    b.unbindChat();
  }
  detach(runId) {
    const b=this.bridge, slot=this.resumed || this.foreground, job=b.activeRun;
    if (!this.canDetach(job) || job.id!==runId) return null;
    // Reuse the original runner and delivery promise. The inbox has already
    // acknowledged this message, so do not remove a queued follow-up.
    if (this.resumed===slot) {
      this.running.set(slot.meta.number,slot);
      this.leaveChat(slot);
      b.record('background',job.trace);
      this.releaseResumed(slot);
      return slot.meta.number;
    }
    const {state}=b;
    if (slot.item && state.queue[0]!==slot.item) return null;
    const number=(state.jobSequence || 0)+1;
    state.jobSequence=number;
    const meta=slot.meta={number,startedAt:job.startedAt,taskId:job.taskId??null,
      threadId:job.taskId ? null : state.threadId,
      title:job.taskId ? null : state.binding?.title?.replace(/[\r\n]+/g,' ').slice(0,80) || null,
      status:'running'};
    state.jobHistory=[meta,...(state.jobHistory || []).filter(x=>x.status==='running' || x.number>number-11)];
    this.running.set(number,slot);
    b.record('background',job.trace);
    this.inFlight.add(slot);
    if (slot.item) {
      state.queue.shift();
      state.seen=[...state.seen,slot.item.id].slice(-2000);
      if (state.pendingTitle?.id===meta.threadId) delete state.pendingTitle;
      this.leaveChat(slot);
    }
    b.activeRun=null;
    clearTimeout(slot.timer);
    slot.done.abort();
    slot.released.resolve();
    return number;
  }
  async track(item,signal,work) {
    const b=this.bridge;
    const slot=this.foreground={item,signal,released:Promise.withResolvers()};
    let stop=item && b.api.startTyping?.(b.auth,item,signal);
    const finishTyping=async()=>{ const fn=stop; stop=null; await fn?.(); };
    const result=Promise.resolve().then(()=>work(slot));
    try {
      const value=await Promise.race([result,slot.released.promise]);
      if (!slot.meta) return value;
      // Stop only the extra receiver, never the CLI process or its timeout.
      slot.completion=this.finish(slot,result).catch(()=>{
        b.record('storage',slot.job.trace);
      });
      await Promise.all([slot.reader,finishTyping(),b.save(b.state)]);
      return undefined;
    } finally {
      clearTimeout(slot.timer);
      if (this.foreground===slot) this.foreground=null;
      await finishTyping();
    }
  }
  async finish(slot,result) {
    const b=this.bridge, {job,meta,item,signal}=slot;
    try {
      const reply=await result;
      const outcome=signal?.aborted?'unknown':slot.outcome || (job.controller.signal.aborted?'stopped':'done');
      if (item && !signal?.aborted && reply) {
        job.stage='sending';
        const t=translate(await b.getLanguage());
        const status=outcome==='done'?t('已完成','finished'):outcome==='stopped'?t('已中断','stopped'):
          outcome==='untracked'?t('已停止跟踪','tracking stopped'):outcome==='cancelled'?t('已取消排队','queue entry cancelled'):
          outcome==='unknown'?t('结果未确认','outcome unknown'):t('未完成','incomplete');
        const heading=this.resumed===slot ? '' :
          t('后台任务 #','Background #')+meta.number+' · '+status+' · '+elapsed(meta.startedAt)+'\n'+label(meta,t)+'\n';
        const copies=slot.copies || [];
        // /history operates on the current binding. Return to this job first
        // if its owner switched chats while it was running.
        const different=meta.threadId !== b.state.threadId;
        const restore=different && meta.threadId && copies.includes('/history 1');
        const note=restore ? t('请先返回本任务的对话，再核对历史。\n','Return to this job’s chat before checking history.\n') : '';
        const record=cacheReply(b.state,note+reply,{id:job.trace,heading});
        b.record('sending',job.trace);
        if (!await sendPage(b,item,record,signal,t)) { meta.status='unknown'; return; }
        b.record('sent',job.trace,{totalMs:Date.now()-job.startedAt});
        const actions=different ? copies.filter(c=>c!=='/history 1' && c!=='/new') : copies;
        if (restore) actions.unshift('/fg '+meta.number);
        await b.sendCopies(item,actions,signal,job.trace);
      }
      meta.status=outcome;
    } catch {
      meta.status='unknown';
      b.record('delivery',job.trace,{code:'unknown'});
    } finally {
      meta.endedAt=Date.now();
      this.running.delete(meta.number);
      this.releaseResumed(slot);
      try { await b.save(b.state); }
      finally { this.inFlight.delete(slot); }
    }
  }
  async recover() {
    let changed=false;
    for (const meta of this.bridge.state.jobHistory || []) {
      if (meta.status!=='running' || this.running.has(meta.number)) continue;
      meta.status='unknown';
      changed=true;
    }
    if (changed) await this.bridge.save(this.bridge.state);
  }
  async command(text,t,runId,copies) {
    const b=this.bridge;
    if (/^\/bg$/i.test(text)) {
      const schedule=b.activeRun?.taskId;
      const number=this.detach(runId);
      if (!number) return t('当前没有可以转入后台的执行。若仍在等待对话释放，请先完成占用选择。',
        'No running turn can move to the background yet. Resolve any chat lock first.');
      await b.save(b.state);
      if (schedule) return suggest(copies,t('定时任务已转入后台 #'+number+'，当前对话保持不变。发送 /jobs 查看进度。',
        'Schedule moved to background #'+number+'. Your chat is unchanged. Use /jobs to check progress.'),'/jobs');
      return suggest(copies,t('已转入后台 #'+number+'，完成后会发回结果。当前未连接对话。\n直接发送消息将新建对话。用 /sessions 选择已有对话，/fg '+number+' 返回原任务，/jobs 查看进度。',
        'Background #'+number+' will report here. No chat connected.\nSend a message to start a new chat, /sessions to select one, /fg '+number+' to return, or /jobs to check progress.'),'/fg '+number,'/sessions','/jobs');
    }
    if (/^\/jobs$/i.test(text)) {
      const rows=this.list().map(meta=>'#'+meta.number+' · '+label(meta,t)+' · '+elapsed(meta.startedAt)+' · '+
        (meta.stopping ? meta.desktop ? t('正在取消排队或停止跟踪','Cancelling queue entry or tracking') :
          t('正在中断','Stopping') : t(...(labels[meta.stage] || ['运行中','Running']))));
      return rows.length ? [t('后台任务','Background jobs'),...rows,t('/fg 编号 返回前台 · /stop 编号 中断','/fg ID Foreground · /stop ID Stop')].join('\n') :
        t('暂无后台任务。','No background jobs.');
    }
    const match=/^\/(fg|stop)\s+([1-9]\d*)$/i.exec(text);
    if (!match) return t('用法：/bg、/jobs、/fg 编号、/stop 编号。','Use /bg, /jobs, /fg ID or /stop ID.');
    const number=Number(match[2]), slot=this.running.get(number);
    if (match[1].toLowerCase()==='stop') {
      if (!slot || !b.interrupt(slot.job.id).interrupted) return t('该后台任务未在运行。','That background job is not running.');
      return '#'+number+' '+(slot.job.desktop ? t('已请求取消排队或停止跟踪。已开始的任务请在电脑端中断。',
        'Cancelling the queue entry or tracking. Stop a started run on the desktop.') : t('已请求中断。','Stop requested.'));
    }
    const meta=slot?.meta || b.state.jobHistory?.find(x=>x.number===number);
    if (!meta) return suggest(copies,t('找不到该后台任务，请发送 /jobs。','Unknown job. Send /jobs.'),'/jobs');
    if (Number.isSafeInteger(meta.taskId) && meta.taskId>0) {
      const command='/result '+meta.taskId;
      return suggest(copies,t('定时任务使用临时会话。查看结果请发送 ','Scheduled runs use temporary chats. Use ')+command,command);
    }
    if (!meta.threadId) return t('该任务暂无可连接的对话。','This job has no chat to connect to yet.');
    return b.bind(meta.threadId,{copies,number});
  }
}
