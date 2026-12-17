import { appendFile, mkdir, readFile, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { translate } from './language.mjs';

const events = {
  accountCheck: ['INFO','已检查 CLI 认证配置','CLI credentials checked'],
  accountIssue: ['WARN','CLI 认证或服务商需要检查','Check CLI authentication or provider'],
  connectionChange: ['INFO','已切换桥接配置','Bridge configuration updated'],
  probeSuccess: ['INFO','模型连接测试成功','Model connection verified'],
  probeFailure: ['ERROR','模型连接测试失败','Model test failed'],
  watchExit: ['ERROR','守护进程检测到异常退出','Watchdog detected an unexpected exit'],
  watchRetry: ['WARN','等待自动重启','Automatic restart scheduled'],
  watchRestored: ['INFO','自动重启成功','Service restored'],
  watchStopped: ['INFO','已按要求停止守护','Supervision stopped on request'],
  watchPaused: ['ERROR','已停止自动重试，请检查原因','Automatic retries stopped, check the cause'],
  online: ['INFO','桥接在线','Bridge online'],
  offline: ['INFO','桥接已停止','Bridge stopped'],
  fatal: ['ERROR','桥接异常退出','Bridge failed'],
  disconnected: ['WARN','微信连接中断，重试中','WeChat disconnected, retrying'],
  reconnected: ['INFO','微信连接恢复','WeChat reconnected'],
  intent: ['INFO','AI 辅助识别意图','Checking intent with AI'],
  intentDone: ['INFO','意图识别完成','Intent classified'],
  intentFailed: ['WARN','意图识别未完成，未提交原消息','Intent unresolved, message withheld'],
  received: ['INFO','收到消息','Message received'],
  queued: ['DEBUG','开始处理','Dequeued'],
  scheduled: ['INFO','定时任务触发','Scheduled task triggered'],
  manual: ['INFO','手动触发任务','Task triggered manually'],
  waiting: ['INFO','等待原对话可写，尚未提交','Waiting for write access, not submitted'],
  desktopFallback: ['WARN','电脑端队列不可用，等待原对话释放','Desktop queue unavailable, waiting for release'],
  desktopQueued: ['INFO','已提交电脑端队列','Queued on desktop'],
  desktopRunning: ['INFO','电脑端已开始，正在跟踪结果','Desktop started, tracking result'],
  desktopUntracked: ['INFO','已停止跟踪电脑端，执行结果未确认','Stopped tracking, desktop outcome unknown'],
  desktopCancelled: ['INFO','已从电脑端队列移除','Removed from desktop queue'],
  foreground: ['INFO','任务返回前台','Job returned to foreground'],
  background: ['INFO','任务转入后台','Job moved to background'],
  desktopUnknown: ['WARN','电脑端执行结果未确认','Desktop outcome unknown'],
  desktopChange: ['INFO','已修改当前对话接管设置','Desktop takeover setting changed'],
  fork: ['WARN','会话被占用，切换分支','Busy chat, switching to fork'],
  launch: ['INFO','调用 Codex CLI','Launching Codex CLI'],
  thread: ['DEBUG','CLI 会话已就绪','CLI thread ready'],
  turn: ['DEBUG','CLI 轮次开始','CLI turn started'],
  first: ['INFO','首次收到输出项','First output item'],
  toolStart: ['DEBUG','工具开始','Tool started'],
  toolEnd: ['DEBUG','工具结束','Tool finished'],
  toolError: ['WARN','工具执行异常','Tool failure'],
  response: ['INFO','收到最终答复','Final answer received'],
  exit: ['DEBUG','CLI 退出','CLI exited'],
  warning: ['WARN','CLI 诊断','CLI diagnostic'],
  done: ['INFO','执行成功','Run succeeded'],
  failed: ['ERROR','执行失败','Run failed'],
  interrupted: ['WARN','执行已中断','Execution interrupted'],
  stopped: ['WARN','服务停止，执行中断','Service stopped during run'],
  recovered: ['WARN','上次执行意外中断，不自动重跑','Interrupted run recovered without replay'],
  sending: ['DEBUG','正在发送微信','Sending to WeChat'],
  sent: ['INFO','微信已受理','Accepted by WeChat'],
  delivery: ['ERROR','微信发送未确认','WeChat delivery unconfirmed'],
  storage: ['ERROR','本地保存失败','Local save failed'],
  command: ['ERROR','本地命令失败','Local command failed'],
};
const reasons = new Set((
  'codex-idle-timeout codex-run-timeout codex-timeout-or-stopped codex-start-failed codex-incomplete-output ' +
  'codex-thread-save-failed codex-invalid-output codex-output-limit codex-turn-failed session-writer-conflict ' +
  'session-busy session-lock-persistent session-wait-timeout session-wait-cancelled session-request-timeout session-fork-failed session-no-fork-point session-server-disconnected ' +
  'session-request-rejected session-input-not-allowed workspace-not-found workspace-not-directory workspace-not-absolute ' +
  'wechat-network wechat-timeout wechat-rejected invalid-wechat-response delivery-unconfirmed delivery-uncertain-use-ack-delivery ' +
  'login-expired login-required sandbox-not-supported stopped EACCES ENOSPC ENOENT EPERM ' +
  'account-missing account-env-missing account-unavailable provider-mismatch provider-unavailable account-config-invalid ' +
  'credentials-protection-failed credentials-protection-invalid state-file-invalid lock-invalid lock-failed ' +
  'bridge-already-running dashboard-port-invalid EADDRINUSE untrusted-wechat-url local-operation-failed ' +
  'control-exit signal unexpected-exit spawn-failed retry-limit uncaught-exception unhandled-rejection ' +
  'rate-limit network stream-send reconnect timeout auth access tls dns server quota context-limit unknown'
).split(' '));
function reason(value) {
  return reasons.has(value) || (typeof value === 'string' && /^wechat-http-[1-5]\d\d$/.test(value)) ? value : 'unknown';
}
// Convert untrusted CLI diagnostics to fixed categories before they leave the parser.
export function classify(message) {
  if (typeof message !== 'string') return;
  for (const [pattern, code] of [
    [/stream disconnected before completion:\s*error sending request/i,'stream-send'],
    [/\b429\b|rate.limit|too many requests/i,'rate-limit'], [/quota|usage limit/i,'quota'],
    [/missing environment variable|environment variable .*not set/i,'account-env-missing'],
    [/\b401\b|unauthorized|authentication (?:error|failed|required)|invalid api key|auth command (?:failed|exited)|missing credentials?|invalid credentials?/i,'auth'], [/\b403\b|permission denied|forbidden/i,'access'],
    [/context (?:window|length)|context_length/i,'context-limit'], [/certificate|TLS handshake/i,'tls'],
    [/ENOTFOUND|dns error|EAI_AGAIN/i,'dns'], [/timed? out|timeout/i,'timeout'],
    [/\b50[0234]\b|server error/i,'server'], [/reconnecting/i,'reconnect'],
    [/ECONN|network error|stream disconnected|connection reset|failed to connect|error sending request/i,'network'],
  ]) if (pattern.test(message)) return code;
}

// Relay errors may echo a URL, credentials, or the entire request. Only send
// recognized phrases and fixed descriptions, never the provider's raw payload.
const descriptions = {
  'stream-send': ['模型请求发送失败，回复流提前断开。','The model request failed before the response stream completed.'],
  network: ['模型服务连接中断或无法建立。','The model service connection failed or was interrupted.'],
  reconnect: ['模型连接需要重连。','The model connection needed to reconnect.'],
  timeout: ['模型请求超时。','The model request timed out.'],
  'rate-limit': ['请求受限，请稍后再试。','Requests are rate limited. Try again later.'],
  quota: ['账号用量受限，可发送 /usage 查看。','Account usage limit reached. Check /usage.'],
  auth: ['认证失败，请用 /doctor 检查。','Authentication failed. Check /doctor.'],
  'account-env-missing': ['缺少服务商所需的环境变量。','A required provider environment variable is missing.'],
  access: ['访问被拒绝，请检查权限。','Access denied. Check permissions.'],
  'context-limit': ['对话上下文超出限制。','The conversation exceeded the context limit.'],
  server: ['模型服务返回服务器错误。','The model service returned a server error.'],
  tls: ['安全连接或证书验证失败。','TLS or certificate validation failed.'],
  dns: ['域名解析失败。','DNS lookup failed.'],
};
export function failureDescription(code, t) {
  const detail = descriptions[reason(code)];
  if (!detail) return t('未识别具体原因，请查看电脑端记录。','Cause unknown. Check the desktop logs.');
  return t(...detail) + (code === 'stream-send' ? '\nstream disconnected before completion: error sending request' : '');
}

export function failureNotice(code, t, trace, source, copies) {
  const title = source === 'desktop' ? t('电脑端接管执行失败','Desktop takeover failed') :
    source === 'task' ? t('定时任务执行失败','Scheduled run failed') : t('Codex 执行失败','Codex run failed');
  const check = source === 'task' ? t('本次不会自动重跑，请先核对执行结果。','This run will not be replayed. Check the result before retrying.') :
    t('桥接未自动重发。请先用 /history 1 核对本轮。','The bridge did not resend. Check /history 1 before retrying.');
  const ref = /^[a-f0-9]{12}$/.test(trace) ? t('\n追踪号 ','\nTrace ') + trace + t(' · 发送 /errors 查看',' · Send /errors to check') : '';
  if (code === 'quota') copies?.push('/usage');
  if (code === 'auth') copies?.push('/doctor');
  if (source !== 'task') copies?.push('/history 1');
  if (ref) copies?.push('/errors');
  return [title, failureDescription(code,t), check].join('\n') + ref;
}

const dayOf = at => new Date(at + 28800000).toISOString().slice(0,10);
const keepFrom = now => dayOf(now - 6 * 86400000);
const filePattern = /^\d{4}-\d{2}-\d{2}(?:\.prev)?\.jsonl$/;
const tools = new Set(['command_execution','mcp_tool_call','web_search','file_change','collab_tool_call','tool']);
export const isTool = type => tools.has(type);
function clean({ event, at, trace, code, tool, ...data }) {
  if (!Number.isSafeInteger(at) || at < 0 || at > 8640000000000000 ||
      typeof event !== 'string' || !Object.hasOwn(events,event)) return;
  const row = { at, event, level: events[event][0] };
  if (typeof trace === 'string' && /^[0-9a-f]{12}$/.test(trace)) row.trace = trace;
  if (code != null) row.code = reason(code);
  if (isTool(tool)) row.tool = tool;
  if (['dashboard','bridge'].includes(data.service)) row.service = data.service;
  if (['SIGABRT','SIGKILL','SIGTERM','SIGINT','SIGSEGV','SIGHUP','SIGQUIT','SIGBUS','SIGILL','SIGFPE'].includes(data.signal)) row.signal = data.signal;
  for (const key of ['taskId','queueMs','firstMs','runMs','deliveryMs','totalMs','idleMs','limitMs','exitCode','pid','attempt','retryMs','ret','errcode','part','parts']) {
    if (Number.isSafeInteger(data[key])) row[key] = data[key];
  }
  return row;
}

export class Diagnostics {
  pending = Promise.resolve();
  constructor(dir, now = Date.now, segmentBytes = 2 * 1024 * 1024) {
    this.dir = join(dir, 'diagnostics');
    this.now = now;
    this.segmentBytes = segmentBytes;
  }
  record(event, fields = {}) {
    const row = clean({ ...fields, event, at: this.now() });
    if (!row) return;
    this.pending = this.pending.then(() => this.append(row)).catch(() => {
      // A full or unavailable disk must never cancel a turn or repeat a delivery.
      this.day = null;
      if (!this.unavailable) console.error('Diagnostic log write failed.');
      this.unavailable = true;
    });
  }
  async append(row) {
    const day = dayOf(row.at);
    const file = join(this.dir, day + '.jsonl');
    if (this.day !== day) {
      await mkdir(this.dir, { recursive:true, mode:0o700 });
      for (const name of await readdir(this.dir)) {
        if (filePattern.test(name) && name.slice(0,10) < keepFrom(row.at)) await unlink(join(this.dir,name));
      }
      this.day = day;
    }
    // Workers and watchdogs append to the same daily log.
    if (((await stat(file).catch(() => null))?.size ?? 0) >= this.segmentBytes) {
      await rename(file, join(this.dir, day + '.prev.jsonl'));
    }
    const line = JSON.stringify(row) + '\n';
    await appendFile(file, line, { mode:0o600 });
    this.unavailable = false;
  }
  async days() {
    await this.pending;
    const now = this.now();
    const names = await readdir(this.dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    return [...new Set(names.filter(name => filePattern.test(name)).map(n => n.slice(0,10))
      .filter(day => day >= keepFrom(now) && day <= dayOf(now)))].sort().reverse();
  }
  async read(day, revision) {
    const days = await this.days();
    if (!days.includes(day)) day = days[0];
    if (!day) return { days, rows:[] };
    const files = [day + '.prev.jsonl', day + '.jsonl'].map(name => join(this.dir,name));
    const stats = await Promise.all(files.map(file => stat(file).catch(e => { if (e.code !== 'ENOENT') throw e; })));
    const key = day + ':' + stats.map(s => s && [s.size,s.mtimeMs].join('-')).join(':');
    if (key === revision) return { days, day, revision:key };
    const rows = [];
    for (const [i,file] of files.entries()) {
      if (!stats[i]?.isFile() || stats[i].size > this.segmentBytes + 4096) continue;
      for (const line of (await readFile(file,'utf8')).split('\n')) {
        if (!line) continue;
        try {
          const row = clean(JSON.parse(line));
          if (row) rows.push(row);
        } catch { /* Skip partial writes. */ }
      }
    }
    return { days, day, rows, revision:key };
  }
}

export const isDiagnostic = text => /^\/(?:progress|logs|errors|diagnose)$/i.test(text.trim());
export const labels = Object.fromEntries(Object.entries(events).map(([name, [,zh,en]]) => [name,[zh,en]]));
export async function diagnosticReply(bridge, command, language, copies) {
  const t = translate(language);
  const run = bridge.activeRun || bridge.jobs?.forThread(bridge.state.threadId)?.job ||
    (!bridge.state.threadId && bridge.jobs?.running.size===1 ? bridge.jobs.running.values().next().value.job : null);
  const now = Date.now();
  const count = bridge.state.queue.filter(item => item.status === 'pending').length;
  const elapsed = at => Math.max(0,Math.floor((now - at)/1000)) + 's';
  const status = (run ? [
    run.taskId ? t('任务','Task') + ' #' + run.taskId : run.slot?.meta ?
      (run===bridge.activeRun ? t('前台','Foreground') : t('后台','Background'))+' #'+run.slot.meta.number :
      t('微信对话','Chat'), run.trace,
    run.controller.signal.aborted ? run.desktop ? t('正在取消排队或停止跟踪','Cancelling queue entry or tracking') :
      t('正在中断','Stopping') : t(...labels[run.stage]),
    t('已用 ','Elapsed ') + elapsed(run.startedAt),
    run.stage === 'waiting' && run.waitUntil
      ? t('剩余等待 ','Wait remaining ') + Math.max(0,Math.ceil((run.waitUntil-now)/1000)) + 's'
      : run.desktop ? t('电脑端工具进度不可见','Desktop tool progress is unavailable') :
        t('距上次进展 ','Last progress ') + elapsed(run.lastProgressAt),
  ].join(' · ') : bridge.jobs?.running.size ? t('当前没有前台任务','No foreground job') :
    t('当前没有运行中的 Codex 任务','No active Codex run')) + '\n' + t('排队消息 ','Queued messages ') + count;
  if (command === '/progress' && bridge.jobs?.running.size) copies?.push('/jobs');
  if (command === '/progress') return status+(bridge.jobs?.running.size ?
    t('\n后台任务 ','\nBackground jobs ')+bridge.jobs.running.size+' · /jobs' : '');
  const summary = command === '/diagnose';
  const lines = [];
  const limit = summary ? 3 : 8;
  try {
    const log = bridge.diagnostics;
    if (log?.unavailable) throw new Error();
    for (const day of (await log?.days()) ?? []) {
      for (const row of (await log.read(day)).rows.reverse()) {
        if (command !== '/logs' && !['WARN','ERROR'].includes(row.level)) continue;
        const time = new Date(row.at + 28800000).toISOString().slice(5,19).replace('T',' ');
        const service = row.service === 'dashboard' ? t('管理页','Dashboard') : row.service === 'bridge' ? t('桥接','Bridge') : '';
        lines.push([time,row.level,row.trace,service,t(...labels[row.event]),row.code,row.signal,row.tool,
          row.ret!=null && 'ret='+row.ret,row.errcode!=null && 'errcode='+row.errcode,
          row.part && row.part+'/'+row.parts,
          row.attempt && '#' + row.attempt, row.retryMs && row.retryMs/1000 + 's',
          row.exitCode != null && 'exit=' + row.exitCode, row.runMs != null && row.runMs + 'ms'].filter(Boolean).join(' '));
        if (lines.length >= limit) break;
      }
      if (lines.length >= limit) break;
    }
  } catch { return status + '\n' + t('诊断日志不可用，请检查磁盘空间和权限。','Logs unavailable. Check storage and permissions.'); }
  const head = summary ? t('桥接在线 · ','Bridge online · ') +
    (bridge.state.threadId ? t('已绑定会话','Chat selected') : t('未绑定会话','No chat selected')) +
    '\n' + status + '\n' + t('最近警告和错误','Latest warnings and errors') : t('最近记录','Recent events');
  return head + t('（北京时间）',' (UTC+8)') + '\n' + (lines.join('\n') || t('没有匹配记录','No matching events'));
}
