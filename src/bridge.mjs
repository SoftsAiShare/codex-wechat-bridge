import { accountNotice, accountQuery, accountReply, runConnection } from './account.mjs';
import { alwaysDesktop, configureDesktop, desktopEnabled, handoff, menuDesktop } from './handoff.mjs';
import { semanticCommand } from './command-encoder.mjs';
import { slashCommand, unknownCommand } from './natural-commands.mjs';
import { isDiagnostic, diagnosticReply, failureNotice } from './diagnostics.mjs';
import { runLimits, timeoutNotice } from './timeouts.mjs';
import { randomUUID } from 'node:crypto';
import { JobPool, jobCommand } from './jobs.mjs';
import { cacheCommand, cacheReply, deliveryDetails, readCached, recoverDelivery, sendPage } from './delivery.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { usageText } from './usage.mjs';
import { modelCommand, modelSettings, modelStatus, parseModelCommand } from './models.mjs';
import { runtimeSettings } from './settings.mjs';
import { parsePermission, pendingConfirmation, permissionCommand, permissionLabel } from './permissions.mjs';
import { translate } from './language.mjs';
import { incoming, chunks, BridgeError, suggest } from './wechat.mjs';
import { runCodex } from './codex.mjs';
import { THREAD_ID, historyText, sessionError } from './sessions.mjs';
import { changeTask, parseTaskCommand, taskError } from './tasks.mjs';

const disableTakeover = text => /^\/(?:取消永远接管|takeover off)$/i.test(text.trim());
const isInterrupt = text => /^\/(?:stop|interrupt|cancel)[。！!]?$/i.test(text);

// The parsers also support human-readable arguments, but only after a slash.
// Never unwrap a second slash or treat an unprefixed message as a command.
function parseSlash(text, parse) {
  if (!text.startsWith('/')) return null;
  const body = text.slice(1).trim();
  return parse(text) ?? (body && !body.startsWith('/') ? parse(body) : null);
}

// Keep the short menu small enough to read without scrolling in WeChat.
function commandHelp(short, t) {
  if (short) return t(
    `/status 当前会话
/progress 查看进度
/stop 中断执行
/sessions 查看对话
/new 新建对话
/help 全部命令`,
    `/status Current chat
/progress Check progress
/stop Interrupt
/sessions Find chats
/new New chat
/help All commands`);

  return t(`【常用】
/h 精简菜单 · /help 全部命令
命令以 / 开头。占用提示中可回复 1 等待、2 电脑接管、3 新建分支。
/chat 内容 发送以 / 开头的原文
/status 会话、目录、模型与权限
/progress 当前进展与耗时
/stop 中断本次执行，保留会话和计划
/interrupt、/cancel 同 /stop
/bg 转入后台并断开当前对话 · /jobs 后台任务
/fg 编号 返回前台 · /stop 编号 中断后台任务

【对话】
中文示例：/展示所有对话、/搜索对话 论文、/下一页、/切换到第2个对话。
也可用 / 加口语查询。不确定时会提示候选命令。
/sessions [关键词] 查找本机对话
/more 下一页
/switch 编号或完整 ID 连接对话
/connect 同 /switch · /back 返回
占用时回复「永远接管」可为当前对话开启自动接管
/取消永远接管 关闭当前对话自动接管
/history [1-5] 最近几轮对话
/last 最近回复 · /next 下一页 · /resend 补发未确认部分
/new 下条消息新建对话
/workspace 绝对路径 切换目录并新建

【模型与权限】
/model 或 /models 查看模型
/model 编号或名称 [强度] 切换模型
/effort [强度] 查看或修改思考强度
/reasoning 同 /effort
/effort default 恢复默认强度
/model default 重置模型和强度
/permission [status] 查看权限
/permission read 恢复只读
/permission write [30m] 工作区可写，省略时长则长期有效
/permission network 30m 可写并联网
/permission full 30m 完全访问
/permission confirm 六位码 确认授权
/permission cancel 取消申请

【定时任务 · 北京时间】
/task 每天 08:00 检查项目
/task 每30分钟 检查进度（默认持续12小时）
/task --for 24h 每小时 检查进度
/tasks 任务列表
/run 编号 排队执行 · /result 编号 查看结果
/pause 编号 暂停 · /resume 编号 恢复
/delete 编号 删除任务

【账号与诊断】
/account 认证状态 · /provider 服务商
/usage 或 /quota 账号用量
/doctor 检查配置 · /test 测试模型
/diagnose 诊断摘要
/logs 最近日志 · /errors 警告和错误
模型测试和中转用量探测可能消耗额度。`,
    `QUICK ACCESS
/h Short menu · /help All commands
Busy chat: 1 wait, 2 desktop, 3 fork.
/chat TEXT Send literal / text
/status Chat, folder, model and access
/progress Current progress and elapsed time
/stop Interrupt · /interrupt · /cancel
/bg Background and detach chat · /jobs List jobs
/fg ID Foreground · /stop ID Stop job

CHATS
Try “/list all chats” or “/switch to chat 2”.
/sessions [keyword] Find local chats
/more Next page
/switch number or UUID Select a chat
/connect Same as /switch · /back Go back
/takeover off Disable automatic takeover for this chat
/history [1-5] Recent turns
/last Reply · /next Page · /resend Retry
/new Start a new chat on the next message
/workspace absolute-path Switch folder and start fresh

MODEL AND ACCESS
/model or /models List models
/model number-or-ID [effort] Change model
/effort [level] Show or set reasoning effort
/reasoning Same as /effort
/effort default Reset effort
/model default Reset model and effort
/permission [status] Show access
/permission read Read-only
/permission write [30m] Write until revoked if duration omitted
/permission network 30m Write + network
/permission full 30m Full access
/permission confirm six-digit-code Confirm
/permission cancel Cancel request

TASKS · BEIJING TIME
/task daily 08:00 Check project
/task [--for 12h] every 30 minutes Check
/tasks List schedules
/run ID Queue run · /result ID Last result
/pause ID Pause · /resume ID Resume
/delete ID Delete

ACCOUNT AND DIAGNOSTICS
/account Credentials · /provider Provider
/usage or /quota Usage
/doctor Check setup · /test Test model
/diagnose Summary
/logs Recent events · /errors Warnings and errors
Model tests and relay usage probes may incur charges.`);
}

// Only run known queries beside a turn. Settings, changes to the binding,
// task edits and the billable /test stay in the durable inbox in arrival order.
function busyCommand(text, queue) {
  if (text.length > 16000) return 'tooLong';
  if (cacheCommand.test(text)) return 'cached';
  if (jobCommand.test(text)) return /^\/fg(?:\s|$)/i.test(text) ? 'queued' : 'local';
  if (disableTakeover(text)) return 'queued';
  const name = /^\/(\S+)/.exec(text)?.[1].toLowerCase();
  if (['h','help','status','tasks','result'].includes(name) || isDiagnostic(text) || isInterrupt(text)) return 'local';
  if (accountQuery(text)) return 'account';
  if (/^\/(?:usage cached|usage|quota)[？?。]?$/i.test(text)) return 'usage';
  if (name === 'history') return 'history';
  const permission = parseSlash(text,parsePermission);
  if (permission) return ['status','invalid'].includes(permission.action) ? 'local' : 'queued';
  const model = parseSlash(text,parseModelCommand);
  if (model) {
    if (model[0] !== 'models' && model[1] && model[1] !== 'list') return 'queued';
    // A later list must not renumber a selection already in the inbox.
    return queue.some(x => /^\/model\s+\d+(?:\s|$)/i.test(x.text)) ? 'queued' : 'models';
  }
  if (name === 'sessions' || name === 'more') {
    return queue.some(x => /^\/(?:switch|connect)\s+\d+$/i.test(x.text)) ? 'queued' : 'sessions';
  }
  if (['chat','switch','connect','new','back','workspace','task','pause','resume','run','delete','test'].includes(name)) return 'queued';
  try {
    if (parseSlash(text,parseTaskCommand)) return 'queued';
  } catch { return 'queued'; } // Let the regular handler explain invalid schedules.
  return 'unknown';
}

// Resolve before busy routing so inferred lookups obey the same ordering,
// page numbering and owner-only handling as their exact equivalents.
function resolveCommand(text) {
  if (disableTakeover(text)) return '/takeover off';
  if (!text.startsWith('/')) return text;
  const exact = slashCommand(text);
  if (exact !== text.trimEnd() || busyCommand(exact,[]) !== 'unknown') return exact;
  return semanticCommand(exact).command ?? exact;
}

function replyChunks(text,copies = []) {
  return [...chunks(text,3000), ...new Set(copies)];
}

export const emptyState = () => ({ cursor: '', threadId: null, queue: [], seen: [] });
export class Bridge {
  lookups = new Map();
  jobs = new JobPool(this);
  constructor({ api, readUpdates, auth, state, save, workspace, bin, catalog, getLanguage = async () => 'zh-CN', getSettings, store, diagnostics, clock = Date.now, run = runCodex, log = console.log }) {
    Object.assign(this, { api, readUpdates, auth, state, workspace, bin, catalog, getLanguage, store, diagnostics, clock, run, log });
    // Incoming WeChat batches can now overlap the CLI thread.started event.
    // Queue writes so both use the same atomic state file without colliding.
    let writes = Promise.resolve();
    this.save = value => {
      const pending = writes.then(() => save(value));
      writes = pending.catch(() => {});
      return pending;
    };
    this.getSettings = getSettings ?? (async () => runtimeSettings(await store?.load('config.json', {}),
      this.currentWorkspace(), this.auth?.ownerUserId, clock()));
  }
  record(event, trace, data = {}) {
    this.diagnostics?.record(event, { trace, ...data });
  }
  runStatus() {
    const job = this.activeRun;
    return job ? { id: job.id, canBackground:!!this.jobs.canDetach(job), trace:job.trace, stage:job.stage, taskId: job.taskId, startedAt: job.startedAt, lastProgressAt: job.lastProgressAt,
      timeoutMs: job.timeoutMs, idleTimeoutMs: job.idleTimeoutMs, waitId:job.waitId, waitUntil:job.waitUntil, stopping: job.controller.signal.aborted } : null;
  }
  interrupt(id) {
    const job = this.activeRun?.id===id ? this.activeRun : [...this.jobs.running.values()].find(s=>s.job.id===id)?.job;
    if (!job || id !== job.id || job.stage==='sending') return { interrupted: false };
    job.controller.abort();
    return { interrupted: true };
  }
  async receiveDuringRun(signal) {
    // The outer poll loop is awaiting this turn. Keep a single reader, and
    // persist other messages in order without starting a second model call.
    while (!signal.aborted) {
      let batch;
      try { batch = await this.readUpdates(signal); }
      catch {
        if (signal.aborted) return;
        await delay(1500, undefined, { signal }).catch(() => {});
        continue;
      }
      await this.ingest(batch,{ background:true });
      if (!batch.msgs?.length) await delay(500, undefined, { signal }).catch(() => {});
    }
  }
  async runInterruptible(input, taskId = null, trace = randomUUID().slice(-12)) {
    if (this.activeRun || this.jobs.full) throw new BridgeError('bridge-busy');
    const controller = new AbortController();
    const signal = input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal;
    const done = new AbortController();
    const startedAt = Date.now();
    const job = { id: randomUUID(), trace, stage:'launch', controller, taskId, startedAt, lastProgressAt: startedAt,
      timeoutMs: input.timeoutMs, idleTimeoutMs: input.idleTimeoutMs };
    this.activeRun = job;
    const onEvent = (event, data = {}) => {
      if (event === 'warning' && ['auth','account-env-missing'].includes(data.code)) job.authFailure = data.code;
      if (event !== 'warning' && event !== 'exit') job.stage = event;
      if (event === 'first') job.firstMs = Date.now() - startedAt;
      this.record(event, trace, { taskId, ...data, firstMs: event === 'first' ? job.firstMs : undefined });
    };
    onEvent('launch');
    const reader = this.readUpdates && this.receiveDuringRun(AbortSignal.any([signal, done.signal]))
      .catch(() => {
        this.record('storage', trace);
        this.log('Could not persist incoming messages during a turn. Check local storage.');
      });
    try {
      const route = await runConnection(this,input.workspace,input.threadId ? this.state.binding : null,signal);
      if (signal.aborted) throw new BridgeError('codex-timeout-or-stopped');
      this.jobs.attach(job,reader,done);
      const result = await this.run({ ...input, ...route, signal, onEvent, onProgress: () => { job.lastProgressAt = Date.now(); } });
      if (controller.signal.aborted) throw new BridgeError('run-interrupted');
      this.record('done', trace, { taskId, firstMs:job.firstMs, runMs:Date.now() - startedAt });
      return result;
    } catch (error) {
      if (job.authFailure && ['codex-turn-failed','codex-incomplete-output'].includes(error?.code))
        error = new BridgeError(job.authFailure);
      const event = controller.signal.aborted ? 'interrupted' : signal.aborted ? 'stopped'
        : error?.code === 'session-writer-conflict' ? 'warning' : 'failed';
      this.record(event, trace, { taskId, firstMs:job.firstMs, runMs:Date.now() - startedAt,
        idleMs:Date.now() - job.lastProgressAt, limitMs:error?.minutes * 60000,
        code:event === 'interrupted' ? undefined : error?.failureCode || error?.code || 'unknown' });
      if (controller.signal.aborted) throw new BridgeError('run-interrupted');
      throw error;
    } finally {
      this.jobs.endExecution(job);
      done.abort();
      await reader;
    }
  }
  async enableDuringWait(input) {
    const job = this.activeRun;
    const item = this.state.queue[0];
    const valid = () => job && job === this.activeRun && job.stage === 'waiting' &&
      job.waitId && job.waitId === input?.waitId && input.enabled === true &&
      item && item === this.state.queue[0] && item.status === 'waiting' && !item.desktop && !item.localWait && (!item.choice || item.choice === 'wait') &&
      !job.controller.signal.aborted && Date.now() < item.waitUntil;
    if (!valid()) throw new BridgeError('desktop-confirm-required');
    return this.administer(async () => {
      const result = await configureDesktop(this,input,valid);
      job.delegate = true;
      job.wake.abort();
      return result;
    }, job);
  }
  async administer(operation, waitingJob, navigation=false) {
    const queueBusy = this.state.queue.length && (!waitingJob || waitingJob !== this.activeRun);
    if (this.lookups.has('sessions') || this.lookups.has('models') || queueBusy ||
        this.adminChange || (!navigation && (this.scheduledRunning || this.jobs.inFlight.size)) || this.activeRun && !waitingJob || this.ingesting)
      throw new BridgeError('bridge-task-running-wait-before-settings');
    this.adminChange = Promise.resolve().then(operation);
    try { return await this.adminChange; } finally { this.adminChange = null; }
  }
  currentWorkspace() { return this.state.workspace || this.workspace; }
  lastResumeBlocked() { return Boolean(this.state.threadId && this.blockedThread === this.state.threadId); }
  rememberCurrent() {
    this.desktopNotice = null;
    if (!this.state.threadId) return;
    const current = this.state.binding || { id: this.state.threadId, cwd: this.currentWorkspace() };
    const previous = this.state.previousBindings || [];
    if (previous.at(-1)?.id !== current.id) this.state.previousBindings = [...previous, current].slice(-10);
  }
  unbindChat() {
    this.pendingPermission = null;
    this.rememberCurrent();
    this.state.threadId = null;
    this.state.binding = null;
  }
  takeoverStatus(t,copies) {
    if (this.queueLimitedUntil > Date.now()) return t('电脑端接管暂不可用。可等待或新建分支。','Desktop unavailable. You can wait or fork.');
    if (alwaysDesktop(this.state)) return suggest(copies,t('已开启永远接管。占用时直接使用电脑端权限和模型。发送 /取消永远接管 可关闭。',
      'Always take over is on. Busy chats use desktop permissions and model immediately. Use /takeover off to disable.'),t('/取消永远接管','/takeover off'));
    return desktopEnabled(this.state) ?
      t('占用时可选 1 等待、2 电脑接管、3 分支。30 秒未回复默认使用电脑端权限和模型。',
        'When busy, choose 1 wait, 2 desktop or 3 fork. After 30s desktop permissions and model apply.') :
      t('自动接管已关闭。占用时可选 1 等待、2 电脑接管、3 分支。30 秒未回复只重试一次，仍占用就释放前台。',
        'Auto takeover off. Choose 1 wait, 2 desktop or 3 fork. After 30s without a reply, retry once and release the foreground if still locked.');
  }
  async bind(id, { back = false, copies, number } = {}) {
    const t = translate(await this.getLanguage());
    const thread = this.catalog.select ? await this.catalog.select(id) : await this.catalog.usable(id);
    this.pendingPermission = null;
    if (back) this.state.previousBindings.pop();
    else if (this.state.threadId !== thread.id) this.rememberCurrent();
    if (this.state.threadId !== thread.id) this.desktopNotice = null;
    this.state.threadId = thread.id; this.state.binding = thread; this.state.workspace = thread.cwd;
    await this.save(this.state);
    const status = modelStatus(await this.getSettings(), thread, t);
    const takeover = this.takeoverStatus(t,copies);
    // Look up the live slot after the async selection and save. The job may
    // have finished while we were reading the chat from the CLI.
    const resumed = this.jobs.resume(thread.id,number);
    const notice = resumed ? t('任务 #'+resumed+' 已返回前台。后续消息会排队，发送 /bg 可再次转入后台。\n',
      'Job #'+resumed+' is in the foreground. Follow-ups will queue. Send /bg to move it back.\n') : '';
    if (resumed) copies?.push('/bg');
    return notice + t(`已连接已有会话：${thread.title}\n来源：${thread.source}\nID：${thread.id}\n目录：${thread.cwd}\n${status}\n${takeover}`,
      `Connected to ${thread.title}\nSource · ${thread.source}\nID · ${thread.id}\nWorkspace · ${thread.cwd}\n${status}\n${takeover}`);
  }
  async command(text, language = null, target = this.state.threadId, copies, runId = this.activeRun?.id) {
    if (!text.startsWith('/')) return null;
    text = resolveCommand(text);
    language ??= await this.getLanguage();
    const t = translate(language);
    if (jobCommand.test(text)) return this.jobs.command(text,t,runId,copies);
    if (disableTakeover(text)) {
      if (!target || target !== this.state.threadId) return suggest(copies,t('当前对话已变更或未连接。请用 /status 核对。','Chat changed or not connected. Check /status.'),'/status');
      await configureDesktop(this,{threadId:target,enabled:false});
      return t('已关闭当前对话的自动接管。下次占用时可重新选择。','Automatic takeover disabled for this chat. Choose again when busy.');
    }
    if (accountQuery(text) || /^\/test$/i.test(text.trim())) return accountReply(this,text.trim().toLowerCase(),language,copies);
    if (isDiagnostic(text)) return diagnosticReply(this, text.trim().toLowerCase(), language,copies);
    if (isInterrupt(text)) return this.jobs.running.size ?
      suggest(copies,t('当前没有前台任务。发送 /jobs 查看后台任务，用 /stop 编号 中断。','No foreground run. Use /jobs and /stop ID for background jobs.'),'/jobs') :
      t('当前没有可中断的 Codex 执行。', 'No active Codex run to interrupt.');
    if (/^\/(?:usage cached|usage|quota)[？?。]?$/i.test(text)) {
      const refresh = !/^\/usage cached/i.test(text);
      try {
        const data = await this.catalog.usage(this.currentWorkspace(), { store:this.store, refresh });
        const note = !refresh && data.relay && data.source==='unavailable'
          ? t('\n可发送 /usage 主动刷新，可能消耗少量额度。','\nUse /usage to refresh. A relay probe may consume quota.') : '';
        if (note) copies?.push('/usage');
        return usageText(data,language)+note;
      }
      catch { return usageText({ source: 'unavailable' }, language); }
    }
    const selection = parseSlash(text,parseModelCommand);
    if (selection) {
      try { return await modelCommand(this, ...selection, language, copies); }
      catch { return t('无法读写模型设置，请检查本机配置。', 'Could not read or save model settings.'); }
    }
    const permission = parseSlash(text,parsePermission);
    if (permission) {
      try { return await permissionCommand(this, permission, language, copies); }
      catch { return suggest(copies,t('无法确认权限状态，请检查本机设置并发送 /permission。', 'Cannot verify access. Check local settings and send /permission.'),'/permission'); }
    }
    let task;
    try {
      task = parseSlash(text,parseTaskCommand);
      if (task) return await changeTask(this, task, Date.now(), copies);
    } catch (error) { return taskError(error, language, copies, task?.id); }
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
    const name = match?.[1].toLowerCase();
    const argument = match?.[2]?.trim() || '';
    if (argument && ['new','back'].includes(name)) return unknownCommand(text,t,copies);
    if (name === 'h' || name === 'help') return commandHelp(name === 'h', t);
    if (name === 'status') {
      const settings = await this.getSettings();
      if (!this.state.threadId) {
        const count=this.jobs.running.size;
        return t('Codex 微信桥接在线（'+permissionLabel(settings,t)+'）。\n未连接对话。发送普通消息将新建对话。\n目录：',
          'WeChat Bridge is online ('+permissionLabel(settings,t)+').\nNo chat connected. Your next message starts a new chat.\nWorkspace · ')+
          this.currentWorkspace()+'\n'+modelStatus(settings,null,t)+
          (count ? t('\n后台任务 ','\nBackground jobs ')+count+' · /jobs' : '');
      }
      const parent = this.state.binding?.forkedFromId;
      const takeover = this.takeoverStatus(t,copies);
      if (this.activeRun?.stage === 'waiting') copies?.push('/progress');
      const waiting = this.activeRun?.stage === 'waiting' ? t('\n本条仍在桥接排队，尚未提交。电脑端空闲时也可能持有写入锁。发送 /progress 查看剩余等待时间。',
        '\nWaiting locally, not submitted. An idle client can still hold the write lock. See /progress for time remaining.') : '';
      return t(`Codex 微信桥接在线（${permissionLabel(settings, t)}）。\n会话：${this.state.threadId ?? '尚未创建'}${parent ? '\n分支来源：' + parent : ''}\n标题：${this.state.binding?.title || '—'}\n目录：${this.currentWorkspace()}\n${modelStatus(settings, this.state.binding, t)}\n${takeover}${waiting}`,
        `WeChat Bridge is online (${permissionLabel(settings, t)}).\nConversation · ${this.state.threadId ?? 'None'}${parent ? '\nForked from ' + parent : ''}\nTitle · ${this.state.binding?.title || '—'}\nWorkspace · ${this.currentWorkspace()}\n${modelStatus(settings, this.state.binding, t)}\n${takeover}${waiting}`);
    }
    if (name === 'new') {
      this.unbindChat();
      return t(`已解除当前绑定，旧对话仍保留。下一条消息将在此目录创建新对话：\n${this.currentWorkspace()}`,
        `Detached. Your next message starts a new conversation in ${this.currentWorkspace()}.`);
    }
    if (!['sessions','more','switch','connect','back','history','workspace'].includes(name))
      return unknownCommand(text,t,copies);
    if (!this.catalog) return t('会话管理接口未配置，请在电脑端更新并重启桥接。', 'Update and restart the bridge to manage conversations.');
    if (name === 'sessions' || name === 'more') {
      const previous = this.state.sessionList;
      if (name === 'more' && !previous?.nextCursor) return suggest(copies,t('没有下一页，发送“/列出所有对话”或 /sessions 刷新列表。', 'No more results. Send /sessions to refresh.'),'/sessions');
      const search = name === 'more' ? previous.search : argument || null;
      const result = await this.catalog.list({ cursor: name === 'more' ? previous.nextCursor : null, search });
      this.state.sessionList = { ...result, search, at: Date.now() }; await this.save(this.state);
      if (!result.items.length) return t('未找到本机未归档的对话。可发送“/搜索对话 关键词”，或检查 CODEX_HOME。', 'No unarchived conversations found. Try /sessions keyword or check CODEX_HOME.');
      if (result.nextCursor) copies?.push('/more');
      const rows = result.items.map((thread, index) => `${index + 1}. ${thread.id === this.state.threadId ? t('【当前】', '[Current] ') : ''}${thread.title}\n   ${thread.source} · ${thread.id}`);
      return t(`${search ? `搜索：${search}\n` : ''}本机对话（编号仅对应本次列表）：\n${rows.join('\n\n')}\n\n发送“/切换到第1个对话”或 /switch 编号${result.nextCursor ? '\n发送“/下一页”或 /more 继续查看' : ''}`,
        `${search ? `Search · ${search}\n` : ''}Local conversations (numbers apply to this page)\n${rows.join('\n\n')}\n\nSend “/switch to chat 1” or /switch number${result.nextCursor ? '\nSend “/next page” or /more to continue' : ''}`);
    }
    if (name === 'switch' || name === 'connect') {
      let id = argument;
      if (/^\d+$/.test(argument)) {
        const list = this.state.sessionList;
        if (!list || Date.now() - list.at > 30 * 60000) return suggest(copies,t('列表已失效，请先发送“/列出所有对话”或 /sessions，再使用最新编号。', 'This list expired. Send /sessions for new numbers.'),'/sessions');
        id = list.items[Number(argument) - 1]?.id;
        if (!id) return suggest(copies,t('该编号不在当前列表中，请用 /sessions 查看。', 'Unknown number. Send /sessions to refresh.'),'/sessions');
      }
      if (!THREAD_ID.test(id || '')) return suggest(copies,t('用法：/switch 完整会话UUID，或先 /sessions 再 /switch 编号。', 'Use /switch UUID or /sessions followed by /switch number.'),'/sessions');
      return this.bind(id,{copies});
    }
    if (name === 'back') {
      const previous = this.state.previousBindings?.at(-1);
      if (!previous) return t('没有可返回的历史绑定。', 'No previous conversation.');
      return this.bind(previous.id, { back: true, copies });
    }
    if (name === 'history') {
      if (!this.state.threadId && this.jobs.running.size) {
        const chats=this.jobs.list().filter(job=>job.threadId && !job.stopping);
        if (chats.length===1) {
          const command='/fg '+chats[0].number;
          return suggest(copies,t('未连接对话。查看后台任务的历史，请先发送 ','No chat connected. To see the background chat history, first send ')+command,command);
        }
        return suggest(copies,t('未连接对话。发送 /jobs 查看后台任务，或用 /sessions 选择对话。','No chat connected. Use /jobs for background jobs or /sessions to select a chat.'),'/jobs','/sessions');
      }
      if (!this.state.threadId) return suggest(copies,t('尚未绑定会话。先 /sessions 选择已有对话，或直接发送文字新建。', 'No conversation selected. Use /sessions or send text to start one.'),'/sessions');
      const count = argument ? Number(argument) : 3;
      if (!Number.isInteger(count) || count < 1 || count > 5) return suggest(copies,t('用法：/history 1 到 /history 5（默认 3 轮）。', 'Use /history 1 through /history 5 (default 3).'),'/history 1');
      const threadId = this.state.threadId;
      const turns = await this.catalog.turns(threadId, count, 'summary');
      return historyText(turns, language, this.jobs.desktopTracking(threadId));
    }
    if (name === 'workspace') {
      const path = argument.replace(/^(["'])([\s\S]*)\1$/, '$2');
      await this.catalog.validateWorkspace(path);
      this.unbindChat();
      this.state.workspace = path;
      return t(`目录已切换：${path}\n下一条文字会在该目录新建会话。`,
        `Workspace changed to ${path}. Your next message starts a new conversation.`);
    }
    return unknownCommand(text,t,copies);
  }
  // Optional actions must not turn a delivered result into a failed job.
  async sendCopies(item,copies,signal,trace,valid = () => true) {
    try {
      for (const command of new Set(copies)) {
        if (signal?.aborted) return;
        if (!valid(command)) continue;
        await this.api.send(this.auth,item,command,signal);
      }
    } catch (error) { this.record('delivery',trace,deliveryDetails(error)); }
  }
  async duringWait(item, outer, t, desktop, ms) {
    const controller = new AbortController();
    const signal = outer ? AbortSignal.any([controller.signal,outer]) : controller.signal;
    const start = Date.now();
    const job = { id:randomUUID(), trace:item.trace, controller, startedAt:item.waitSince || start,
      stage:desktop ? 'desktopQueued' : 'waiting', lastProgressAt:start, timeoutMs:ms };
    this.activeRun = job;
    const done = new AbortController();
    let reader;
    const listen = () => {
      reader = this.readUpdates && this.receiveDuringRun(AbortSignal.any([signal,done.signal]))
        .catch(() => this.record('storage',item.trace));
    };
    const onEvent = (stage, data) => {
      job.stage = stage; job.lastProgressAt = Date.now();
      if (stage==='desktopQueued') {
        job.desktop=true;
        this.jobs.attach(job,reader,done);
      }
      const outcome = {failed:'failed',interrupted:'stopped',desktopUnknown:'unknown',
        desktopUntracked:'untracked',desktopCancelled:'cancelled',response:'done'}[stage];
      if (job.slot && outcome) job.slot.outcome=outcome;
      this.record(stage,item.trace,data);
    };
    const notices = this.jobs.foreground?.notices ?? new Set();
    const notify = (text,...copies) => {
      Promise.resolve().then(() => this.api.send(this.auth,item,text,outer))
        .then(() => this.sendCopies(item,copies,outer,item.trace,command => {
          if (this.activeRun !== job || signal.aborted || notices.has(command)) return false;
          if (command === '/stop' && !['waiting','desktopQueued'].includes(job.stage)) return false;
          notices.add(command);
          return true;
        }))
        .catch(() => this.record('delivery',item.trace));
    };
    try {
      if (desktop) {
        listen();
        return await handoff(this,item,signal,t,onEvent,notify,this.jobs.foreground?.copies);
      }
      item.waitSince ??= start;
      item.waitUntil ??= start + ms;
      item.status = 'waiting';
      item.waitId ??= randomUUID();
      job.stage = 'waiting';
      job.startedAt = item.waitSince;
      job.wake = new AbortController();
      const automatic = !item.localWait && desktopEnabled(this.state);
      if (!item.localWait && !automatic && this.catalog?.select) job.waitId = item.waitId;
      item.waitCount = (item.waitCount || 0) + 1;
      const first = !item.menu;
      item.menu ??= { id:this.state.threadId, cwd:this.currentWorkspace(),
        provider:this.state.binding?.modelProvider ?? null, start, until:Math.min(start+30000,item.waitUntil) };
      // The inactivity limit is only for an explicit long wait. Show the
      // actual decision deadline in /progress and the dashboard.
      job.waitUntil = item.choice === 'wait' ? item.waitUntil : item.menu.until;
      await this.save(this.state);
      if (!item.choice && item.menu.until > Date.now()) {
        job.item = item;
        job.menu = item.menu;
      }
      if (first) {
        onEvent('waiting');
        const second = item.localWait ? t('2 电脑接管暂不可用，请检查或升级 Codex CLI','2 Desktop unavailable. Check or upgrade Codex CLI') :
          t('2 电脑接管本条，使用电脑端模型和权限（可能完全访问）','2 Desktop for this message, using its model and permissions (possibly full access)');
        const permanent = item.localWait ? '' : t('另可回复「永远接管」，今后本对话被占用时直接使用电脑端权限和模型。\n',
          'Or reply “always take over” to use desktop permissions and model automatically when this chat is busy.\n');
        const fallback = automatic ? t('按设置由电脑接管','use configured desktop takeover') :
          t('仅重试一次，仍被占用就结束本条等待并释放前台','retry once and release the foreground if still locked');
        notify(t(`原对话被占用，消息已排队，尚未提交。请在 30 秒内选择，无需重发。\n1 等待原对话释放（最多 ${ms/60000} 分钟）\n${second}\n3 从最近完成的一轮新建 _WX时间戳 分支，使用微信权限\n${permanent}不回复将${fallback}。发送 /stop 取消。`,
          `Chat locked. Message queued locally. Reply within 30 seconds, no need to resend.\n1 Wait up to ${ms/60000} min\n${second}\n3 Fork at the last completed turn with a _WX timestamp and WeChat permissions\n${permanent}No reply will ${fallback}. Send /stop to cancel.`),'/stop');
      }
      listen();
      const interval = job.menu ? job.menu.until - Date.now() :
        Math.min(15000, 3000 * item.waitCount, item.waitUntil - Date.now());
      const sleepSignal = AbortSignal.any([signal,job.wake.signal]);
      try {
        if (interval > 0) await this.waitForWriter(interval,sleepSignal);
      } catch (error) {
        if (!job.wake?.signal.aborted || !sleepSignal.aborted) throw error;
      } finally {
        // A timer, cancellation or shutdown can race the consent check.
        // Do not move the inbox forward while the grant is being saved.
        if (this.adminChange) await this.adminChange.catch(() => {});
        delete job.waitId;
      }
      signal.throwIfAborted();
      if (Date.now() >= item.waitUntil) throw new BridgeError('session-wait-timeout');
      if (job.delegate) return 'delegate';
      if (!item.choice) item.choice = automatic ? 'auto' : 'retry';
      if (item.choice === '1') {
        item.choice = 'wait';
        notify(t('已选择等待，原对话释放后自动继续。发送 /stop 可取消。','Waiting for the original chat. Send /stop to cancel.'));
      }
      return item.choice;
    } catch (error) {
      if (controller.signal.aborted) throw new BridgeError('session-wait-cancelled');
      throw error;
    } finally {
      done.abort();
      await reader;
      this.jobs.endExecution(job);
      if (job.stage === 'waiting' && controller.signal.aborted) throw new BridgeError('session-wait-cancelled');
    }
  }
  waitForWriter(ms, signal) { return delay(ms, undefined, { signal }); }

  async forkAndContinue(item, signal, t) {
    const parent = this.state.binding;
    if (!parent || parent.id !== item.menu?.id || parent.cwd !== item.menu.cwd ||
        (parent.modelProvider ?? null) !== item.menu.provider || parent.cwd !== this.currentWorkspace())
      throw new BridgeError('session-input-not-allowed');
    // A crash after thread/fork may leave a branch. Never replay that request.
    item.status = 'running';
    await this.save(this.state);
    let branch;
    try {
      branch = await this.catalog.fork(parent,await this.getSettings(),signal);
    } catch (error) {
      return error?.code === 'session-no-fork-point' ?
        t('没有已完成的对话轮次，无法分支。保留原对话，消息未提交。','No completed turn to fork. Original chat kept. Message not submitted.') :
        t('无法确认新分支，已保留原对话，消息未提交。请检查 CLI 和对话列表。','Cannot verify the fork. Original chat kept. Message not submitted. Check the CLI and chat list.');
    }
    this.rememberCurrent();
    this.pendingPermission = null;
    this.state.threadId = branch.id;
    this.state.binding = branch;
    this.state.workspace = branch.cwd;
    if (branch.nameSetFailed) this.state.pendingTitle = { id:branch.id, title:branch.titleBase };
    await this.save(this.state);
    const notice = t(`已切换到分支「${branch.title}」，正在处理原消息。发送 /back 返回原对话。`,
      `Switched to “${branch.title}”. Processing the original message. Use /back to return.`);
    Promise.resolve().then(() => this.api.send(this.auth,item,notice,signal))
      .then(() => this.sendCopies(item,['/back'],signal,item.trace,() => this.state.threadId === branch.id))
      .catch(() => this.record('delivery',item.trace));
    return this.execute(item,signal);
  }
  async continueChat(item, signal, t) {
    const slot=this.jobs.foreground;
    const id = this.state.threadId;
    if (item.status === 'desktop') return this.duringWait(item,signal,t,true);
    if (!id || !this.catalog) return this.execute(item,signal);
    for (;;) {
      if (item.waitUntil && Date.now() >= item.waitUntil) throw new BridgeError('session-wait-timeout');
      if (signal?.aborted) throw new BridgeError('stopped');
      if (item.status === 'waiting' && item.choice === '1') item.choice = 'wait';
      if (item.status === 'waiting' && item.choice !== 'wait') {
        const decision = item.choice || await this.duringWait(item,signal,t,false,runLimits(await this.getSettings()).idleTimeoutMs);
        if (Date.now() >= item.waitUntil) throw new BridgeError('session-wait-timeout');
        if (decision === '3') return this.forkAndContinue(item,signal,t);
        if (['2','always','auto','delegate'].includes(decision)) {
          const thread = await this.catalog.select(id);
          if (!(['2','always'].includes(decision) ? menuDesktop(this.state,item,thread) : desktopEnabled(this.state,thread)))
            throw new BridgeError('session-input-not-allowed');
          if (Date.now() >= item.waitUntil) throw new BridgeError('session-wait-timeout');
          const reply = await this.duringWait(item,signal,t,true);
          if (reply !== null) return reply;
          continue;
        }
      }
      let checking = true;
      try {
        const thread = await this.catalog.usable(id);
        if (thread.id !== id) throw new BridgeError('session-input-not-allowed');
        this.state.binding = thread; this.state.workspace = thread.cwd;
        if (item.status === 'waiting') {
          item.status = 'running';
          await this.save(this.state);
        }
        checking = false;
        return await this.execute(item,signal);
      } catch (error) {
        // Only a proven pre-turn conflict is safe to retry or delegate.
        if (slot?.meta || error?.code !== (checking ? 'session-busy' : 'session-writer-conflict') ||
            id !== this.state.threadId || signal?.aborted) throw error;
        // Never give each already-queued message another full choice window
        // for the same lock. Each still gets its own initial submission attempt.
        if (item.choice === 'retry' || (item.blockedBy === id && !item.menu && !desktopEnabled(this.state)))
          throw new BridgeError('session-lock-persistent');
        if (this.state.binding?.id !== id && this.catalog.select) {
          const parent = await this.catalog.select(id);
          if (parent.cwd !== this.currentWorkspace()) throw new BridgeError('session-input-not-allowed');
          this.state.binding = parent;
          this.state.workspace = parent.cwd;
        }
        item.status = 'waiting';
        if (!item.menu && !item.localWait && alwaysDesktop(this.state)) item.choice = 'auto';
        if (item.choice === 'wait') {
          const decision = await this.duringWait(item,signal,t,false,runLimits(await this.getSettings()).idleTimeoutMs);
          if (decision === 'delegate') item.choice = decision;
        }
      }
    }
  }
  async finishNaming() {
    const pending = this.state.pendingTitle;
    if (!pending || pending.id !== this.state.threadId || !this.catalog?.tagCreated) return;
    try {
      const thread = await this.catalog.tagCreated(pending.id, pending.title);
      this.state.binding = thread;
      delete this.state.pendingTitle;
    } catch {
      this.log('Could not verify the WeChat conversation title. Will retry on the next turn.');
    }
  }
  async execute(item, signal) {
    const slot=this.jobs.foreground;
    const runtime = await this.getSettings();
    if (signal?.aborted) throw new BridgeError('codex-timeout-or-stopped');
    const binding = this.state.binding;
    const isNew = !this.state.threadId;
    const remember = id => {
      if (slot?.meta) { slot.meta.threadId=id; return; }
      this.state.threadId = id;
      if (isNew && this.catalog?.tagCreated) this.state.pendingTitle = { id };
    };
    let interrupted = false;
    try {
      const result = await this.runInterruptible({ text: item.text, threadId: this.state.threadId,
        workspace: this.currentWorkspace(), bin: this.bin, signal, sandbox: runtime.sandbox, chatAccess: runtime.chatAccess,
        ...runLimits(runtime), ...modelSettings(runtime, binding), modelProvider: binding?.modelProvider,
        onThread: async id => { remember(id); await this.save(this.state); },
      }, null, item.trace);
      if (!slot?.meta) this.desktopNotice = null;
      remember(result.threadId);
      return result.text;
    } catch (error) {
      interrupted = error?.code === 'run-interrupted';
      throw error;
    } finally {
      // Wait for the CLI to release the writer before renaming. The inbox
      // persists the result and binding together, even on a failed first turn.
      if (!signal?.aborted && !interrupted) {
        if (!slot?.meta) await this.finishNaming();
        else if (isNew && slot.meta.threadId && this.catalog?.tagCreated) {
          try { slot.meta.title=(await this.catalog.tagCreated(slot.meta.threadId)).title?.slice(0,80); }
          catch { this.log('Could not verify the background chat title.'); }
        }
      }
    }
  }
  async replyDuringRun(item,kind,previous) {
    const language = await this.getLanguage();
    const t = translate(language);
    const send = async (text,copies) => {
      try {
        if (text.length>9000) {
          const record=cacheReply(this.state,text,{kind:'query'});
          if (await sendPage(this,item,record,undefined,t)) await this.sendCopies(item,copies || [],undefined,record.id);
          return;
        }
        for (const part of replyChunks(text,copies)) await this.api.send(this.auth,item,part);
      } catch (error) {
        // Delivery may have succeeded. Do not replay the command or fail the active turn.
        this.record('delivery',undefined,deliveryDetails(error));
      }
    };
    if (kind==='cached') {
      if (previous) await previous;
      const notice=await readCached(this,item,t);
      if (notice) await send(notice);
      return;
    }
    if (kind === 'queued') {
      const label = item.text.match(/^\/[a-z]+/i)?.[0] || '';
      if (this.activeRun?.stage === 'waiting') return send(label + t(
        ' 已排队。前一条消息仍在等待对话释放，尚未提交。发送 /stop 可取消前一条等待，继续处理队列。',
        ' queued. The previous message is waiting for a chat lock and has not been submitted. Send /stop to cancel that wait and continue.'),['/stop']);
      return send(label + t(' 已排队，当前执行结束后按顺序处理。',' queued. It will run in order after the current turn.'));
    }
    if (kind === 'tooLong') return send(t('消息过长，请分成少于 16000 字符的消息发送。','Split messages into parts of at most 16,000 characters.'));
    const copies = [];
    if (kind === 'unknown') return send(unknownCommand(item.text,t,copies),copies);
    // A CLI or network lookup may take seconds. Acknowledge it once, without
    // delaying other commands, and keep the result behind its own acknowledgement.
    let ack;
    const timer = setTimeout(() => {
      const label = item.text.match(/^\/[a-z]+/i)?.[0] || '';
      ack = send(label + t(' 正在查询，稍后返回结果。',' Checking. Results will follow.'));
    }, 800);
    let reply;
    try {
      if (previous) await previous;
      reply = await this.command(item.text,language,item.target,copies,item.runId);
    }
    catch (error) {
      this.record('command',undefined,{ code:error?.code || 'unknown' });
      copies.length = 0;
      reply = sessionError(error,language,copies);
    } finally { clearTimeout(timer); }
    await ack;
    await send(reply,copies);
  }
  dispatchQuery(item,kind) {
    // Serialize paginated menus and repeated calls to the same backend. Other
    // requests, especially /h and /stop, must never wait for a slow lookup.
    const ordered = ['sessions','models','usage','history','account','cached'].includes(kind);
    const previous = ordered && this.lookups.get(kind);
    const pending = this.replyDuringRun(item,kind,previous)
      .catch(() => this.record('command',undefined,{ code:'unknown' }));
    if (ordered) {
      this.lookups.set(kind,pending);
      pending.finally(() => { if (this.lookups.get(kind) === pending) this.lookups.delete(kind); });
    }
    return pending;
  }
  async ingest(batch, { background = false } = {}) {
    await this.adminChange?.catch(() => {});
    if (!Array.isArray(batch.msgs ?? [])) throw new BridgeError('invalid-message-batch');
    const queries = [];
    let wake;
    let backgroundRequested = false;
    const ids = new Set([...this.state.seen, ...this.state.queue.map(x => x.id)]);
    for (const raw of batch.msgs ?? []) {
      const message = incoming(raw, this.auth.ownerUserId);
      if (!message || ids.has(message.id)) continue;
      // Match only an exact owner reply during this message's choice window.
      // Never infer consent from a natural-language command or a queued prompt.
      const job = this.activeRun;
      const reply = message.text.trim();
      const choice = /^\/?([123])$/.exec(reply)?.[1] ||
        (/^\/?(?:永远接管|always take over)$/i.test(reply) && 'always');
      if (choice && job?.menu && job.item === this.state.queue[0]) {
        const item = job.item;
        this.state.seen = [...this.state.seen, message.id].slice(-2000);
        if (!item.choice && !job.delegate && !job.controller.signal.aborted &&
            Date.now() < job.menu.until && item.status === 'waiting' &&
            !(raw.create_time_ms && Number(raw.create_time_ms) < job.menu.start) &&
            !(['2','always'].includes(choice) && item.localWait)) {
          item.choice = choice;
          wake = job.wake;
        }
        continue;
      }
      // Normalize before busy routing and persistence so a queued selection
      // still refers to the same page when another search arrives.
      message.text = resolveCommand(message.text);
      if (/^\/bg$/i.test(message.text)) {
        message.runId=job?.id ?? null;
        backgroundRequested=true;
      }
      // A follow-up already waiting for this writer must not become a prompt
      // for an unrelated new chat when the owner backgrounds the writer.
      if (job && backgroundRequested && !job.taskId && (!message.text.startsWith('/') || /^\/chat\s/i.test(message.text)))
        message.afterBackground=job.id;
      if (disableTakeover(message.text)) message.target = this.state.threadId;
      if (message.context_token) this.state.taskContext = message.context_token;
      ids.add(message.id);
      if (this.activeRun && isInterrupt(message.text)) {
        // The interrupted turn itself sends the acknowledgement.
        this.state.seen = [...this.state.seen, message.id].slice(-2000);
        this.interrupt(this.activeRun.id);
        continue;
      }
      const waiting = this.activeRun || (message.text.startsWith('/') && this.state.queue.some(x =>
        x.status === 'pending' && (!x.text?.startsWith('/') || /^\/(?:test$|chat\s)/i.test(x.text))));
      if (message.text.startsWith('/') && (waiting || isDiagnostic(message.text) || accountQuery(message.text) || cacheCommand.test(message.text))) {
        const kind = busyCommand(message.text,this.state.queue);
        queries.push({ item:message,kind });
        if (kind !== 'queued') {
          this.state.seen = [...this.state.seen, message.id].slice(-2000);
          continue;
        }
      }
      const trace = randomUUID().slice(-12);
      this.state.queue.push({ ...message, trace, receivedAt:Date.now(), status: 'pending' });
      this.record('received',trace);
    }
    if (typeof batch.get_updates_buf === 'string') this.state.cursor = batch.get_updates_buf;
    // Persist messages and cursor together before running any model work.
    this.ingesting = true;
    try { await this.save(this.state); } finally { this.ingesting = false; }
    wake?.abort();
    // Cursor and seen IDs (or the queued change) are durable before any send.
    for (const {item,kind} of queries) {
      const pending = this.dispatchQuery(item,kind);
      if (!background) await pending;
    }
  }
  async chatReply(item,signal,t,language,slot) {
    const {trace}=item;
    const {copies}=slot;
    let reply;
    try {
      this.blockedThread = null;
      this.pendingPermission = null;
      reply = await this.continueChat(item,signal,t);
    } catch (error) {
      if (error?.code?.startsWith('session-')) this.record('failed',trace,{ code:error.code });
      if (signal?.aborted) return;
      slot.outcome=error?.code==='run-interrupted' || error?.code==='session-wait-cancelled' ? 'stopped':'failed';
      if (['session-wait-timeout','session-lock-persistent'].includes(error?.code)) {
        this.blockedThread = this.state.threadId;
        // Only mark messages already behind this wait, never future requests.
        if (item.menu) {
          for (const queued of this.state.queue.slice(1)) {
            if (queued.status === 'pending') queued.blockedBy = this.state.threadId;
          }
        }
      }
      reply = accountNotice(error?.code,t,copies) ?? timeoutNotice(error, t) ?? (error?.code === 'run-interrupted'
        ? t('已中断本次执行，当前会话已保留。已完成的操作不会撤销。', 'Run interrupted. The conversation is preserved. Completed actions remain in effect.')
        : error?.code?.startsWith('session-') || error?.code?.startsWith('workspace-')
        ? sessionError(error, language, copies)
        : error?.code === 'codex-timeout-or-stopped' ? t('Codex 执行超时或已中止，请先检查任务进度再决定是否重试。', 'Codex timed out or stopped. Check progress before trying again.')
        : error?.code === 'codex-start-failed' ? t('无法启动 Codex CLI，请检查电脑上的 CLI 路径和工作目录。', 'Cannot start Codex CLI. Check the executable and workspace paths.')
        : error?.code === 'codex-turn-failed' ? failureNotice(error.failureCode,t,trace,'cli',copies)
        : suggest(copies,t('Codex 执行失败或未能确认结果。请先发送 /history 1 核对最近一轮，再决定是否重试。', 'Codex failed or could not confirm the result. Check /history 1 before retrying.'),'/history 1'));
      const reason = error instanceof BridgeError && /^[a-z-]{1,64}$/.test(error.code) ? error.code : 'unknown';
      this.log(reason === 'run-interrupted' ? 'Codex run interrupted by owner.' : `Codex turn failed (${reason}).`);
    }
    if (!slot.meta && this.state.pendingTitle && this.state.pendingTitle.id === this.state.threadId) {
      reply = t('标题暂未确认，下轮会重试命名。\n\n', 'Could not verify the title. Will retry naming on the next turn.\n\n') + reply;
    }
    return reply;
  }
  async drain(signal) {
    await this.adminChange?.catch(() => {});
    // A returned job still has its original completion handler. The main
    // poll loop receives queries and /stop or /bg while follow-ups wait.
    while (this.state.queue.length && !this.jobs.resumed && !signal?.aborted) {
      const item = this.state.queue[0];
      const trace = item.trace ??= randomUUID().slice(-12);
      item.receivedAt ??= Date.now();
      const language = await this.getLanguage();
      const t = translate(language);
      if (item.status === 'running') {
        this.record('recovered',trace);
        // A crash may have happened after side effects: never replay model work automatically.
        item.reply = [t('上一条任务执行中断，结果未确认。请先发送 /history 1 核对，再决定是否重试。', 'The last run was interrupted. Check /history 1 before trying again.'), '/history 1'];
        item.status = 'ready'; await this.save(this.state);
      }
      if (item.status === 'sending') {
        recoverDelivery(this.state,item);
        this.record('delivery',trace,{code:'delivery-unconfirmed'});
        await this.finishInboxItem(item);
        continue;
      }
      if (['pending','waiting','desktop'].includes(item.status)) {
        const continuing = item.status !== 'pending';
        this.record('queued',trace,{ queueMs:Date.now() - item.receivedAt });
        if (/^\/(?:sessions|more|switch|connect)\b/i.test(item.text)) await this.lookups.get('sessions');
        if (this.lookups.has('models') && parseSlash(item.text || '',parseModelCommand)) await this.lookups.get('models');
        if (!continuing) { item.status = 'running'; await this.save(this.state); }
        let reply;
        let chat=false;
        const copies = [];
        if (continuing) reply = null;
        else if (item.detachedJob) {
          const command='/fg '+item.detachedJob;
          reply=suggest(copies,t('原对话已转入后台，这条排队消息未提交。请返回原对话后重发。','The original chat moved to the background. This queued message was not submitted. Return to that chat and resend.')+'\n'+command,command);
        }
        else if (!item.text) {
          reply = t('首版仅支持文字，请发送文字消息。', 'Only text messages are supported.');
        } else if (item.text.length > 16000) {
          reply = t('消息过长，请分成少于 16000 字符的消息发送。', 'Split messages into parts of at most 16,000 characters.');
        } else {
          try {
            if (/^\/chat(?:\s|$)/i.test(item.text)) {
              item.text = item.text.slice(5).trim();
              reply = item.text ? null : t('用法：/chat 消息内容','Usage: /chat TEXT');
            } else {
              reply = await this.command(item.text, language, item.target, copies, item.runId);
            }
          } catch (error) {
            this.record('command',trace,{ code:error?.code || 'unknown' });
            copies.length = 0;
            reply = sessionError(error, language, copies);
          }
        }
        if (reply === null) {
          const occupied=this.jobs.forThread(this.state.threadId);
          if (occupied) {
            copies.push('/sessions');
            reply=t('本对话仍在执行后台任务 #'+occupied.meta.number+'，本条未提交。请等它结束，或用 /switch 切换对话。',
              'Background job #'+occupied.meta.number+' is still using this chat. Message not submitted. Wait or use /switch.');
          } else if (this.jobs.full) {
            copies.push('/jobs');
            reply=t('已有 3 个任务在执行，本条未提交。发送 /jobs 查看。','All 3 slots are in use. Message not submitted. Send /jobs.');
          } else {
            chat=true;
            reply=await this.jobs.track(item,signal,slot=>{
              slot.copies = copies;
              slot.notices = new Set();
              return this.chatReply(item,signal,t,language,slot);
            });
            if (signal?.aborted) return;
            if (reply===undefined) continue; // Ownership moved to the background pool.
          }
        }
        // Queue only a placeholder. A restart invalidates the in-memory grant
        // request and must never send its stale confirmation code.
        const actions=copies.map(command=>command.startsWith('/permission confirm ') ? {permissionConfirm:true} : command);
        if (chat || reply.length>9000) {
          const record=cacheReply(this.state,reply,{id:trace,kind:chat?'chat':'query'});
          item.pageId=record.id;
          item.reply=[...new Set(actions)];
        } else item.reply=replyChunks(reply,actions);
        item.status = 'ready'; await this.save(this.state);
      }
      const sending = Date.now();
      this.record('sending',trace);
      let delivered=true;
      if (item.pageId) {
        const record=this.state.replyCache?.find(r=>r.id===item.pageId);
        item.status='sending';
        if (record) delivered=await sendPage(this,item,record,signal,t);
        else {
          this.record('delivery',trace,{code:'delivery-unconfirmed'});
          delivered=false;
        }
        delete item.pageId;
      }
      while (delivered && item.reply.length) {
        item.status = 'sending'; await this.save(this.state);
        let part = item.reply[0];
        if (part.permissionConfirm) {
          part = pendingConfirmation(this);
          if (!part) {
            part = t('授权申请已失效，权限未更改。请重新申请。','Access request expired. Access unchanged. Please request again.');
            item.reply = [part];
          }
        }
        try { await this.api.send(this.auth, item, part, signal); }
        catch (error) {
          this.record('delivery',trace,deliveryDetails(error));
          if (item.reply.some(action=>action.permissionConfirm)) this.pendingPermission=null;
          if (error?.code==='login-expired') throw error;
          recoverDelivery(this.state,item);
          delivered=false;
          break;
        }
        item.reply.shift(); item.status = 'ready'; await this.save(this.state);
      }
      await this.finishInboxItem(item);
      if (delivered) this.record('sent',trace,{ deliveryMs:Date.now() - sending, totalMs:Date.now() - item.receivedAt });
      this.log('Message processed.');
    }
  }
  async finishInboxItem(item) {
    this.state.seen = [...this.state.seen, item.id].slice(-2000);
    this.state.queue.shift();
    this.ingesting = true;
    try { await this.save(this.state); } finally { this.ingesting = false; }
  }
}
