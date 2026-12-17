import { accountNotice } from './account.mjs';
import { failureNotice } from './diagnostics.mjs';
import { randomUUID } from 'node:crypto';
import { runLimits, timeoutNotice } from './timeouts.mjs';
import { resolve } from 'node:path';
import { translate } from './language.mjs';
import { BridgeError } from './wechat.mjs';
import { cacheReply, sendPage } from './delivery.mjs';

const minute = 60000, day = 1440 * minute;
const expired = (task, now) => task.expiresAt != null && now >= task.expiresAt;
const scheduled = task => task.nextAt && !expired(task,task.nextAt);
// Modern Beijing civil time is UTC+8, independent of the bridge host's timezone.
const offset = 8 * 60 * minute;
export const localTime = ms => new Date(ms + offset).toISOString().slice(0, 16).replace('T', ' ');
const week = '日一二三四五六';
const usage = '示例：/task 每天 08:00 检查项目状态\n也支持工作日、每周一、明天、2027-01-01、10分钟后或每30分钟。时间按北京时间计算。';
const errors = {
  'task-window': '存续时间须长于首次执行前的等待时间。例如 /task --for 24h 每30分钟 检查进度。',
  'task-ended': '任务已到期，请新建任务。可用 /result 编号 查看上次结果。',
  'task-invalid': usage, 'task-past': '时间已过，请指定未来的时间。',
  'task-not-found': '找不到这个编号，请用 /tasks 查看。',
  'task-limit': '最多保留 50 个任务，请先删除不需要的任务。',
  'task-expired': '一次性任务已到期，可用 /run 编号 单独执行。',
  'task-offline': '请先启动微信桥接再立即执行。',
  'task-pending': '该任务已在等待执行。', 'task-owner': '任务与当前微信绑定不匹配。',
};
const englishUsage = 'Try /task daily 08:00 Check project status. Also supports weekdays, monday–sunday, tomorrow, YYYY-MM-DD, every 30 minutes and in 10 minutes. All times use Beijing time.';
const englishErrors = {
  'task-window': 'The first run must be before expiry. Try /task --for 24h every 30 minutes Check progress.',
  'task-ended': 'Schedule expired. Create a new task or use /result ID to review its history.',
  'task-invalid': englishUsage, 'task-past': 'Choose a future time.',
  'task-not-found': 'Task not found. Send /tasks for the current list.',
  'task-limit': 'Up to 50 tasks can be saved. Delete an old task first.',
  'task-expired': 'This task expired. Use /run followed by the ID to run it once.',
  'task-offline': 'Start the bridge first.', 'task-pending': 'This task is already queued.',
  'task-owner': 'The task belongs to a different WeChat account.',
};
export function taskError(e, language, copies, id) {
  const message = language === 'en'
    ? englishErrors[e?.code] || 'Task action failed. Check the dashboard.'
    : errors[e?.code] || '定时任务操作未完成，请查看本机管理页。';
  if (!copies) return message;
  if (e?.code === 'task-not-found' || e?.code === 'task-limit') copies.push('/tasks');
  if (!Number.isSafeInteger(id) || id < 1) return message;
  const t = translate(language);
  if (e?.code === 'task-ended' || e?.code === 'task-pending') {
    copies.push('/result ' + id);
    if (e.code === 'task-ended') return t('任务已到期，请新建任务。查看上次结果请发送 ','Schedule expired. Create a new task. To check its history, send ') + '/result ' + id;
    return message + t('完成后可查看结果。',' Check the result after completion.');
  }
  if (e?.code === 'task-expired') {
    copies.push('/run ' + id);
    return t('一次性任务已到期。如需单独执行，请发送 ','This task expired. To run it once, send ') + '/run ' + id;
  }
  return message;
}

const periods = { daily:'每天', weekdays:'工作日', monday:'每周一', tuesday:'每周二',
  wednesday:'每周三', thursday:'每周四', friday:'每周五', saturday:'每周六', sunday:'每周日',
  tomorrow:'明天', today:'今天' };
function normalizeSchedule(text) {
  return text.replace(/^([a-z]+)\s+/i, (raw, key) => Object.hasOwn(periods, key.toLowerCase()) ? periods[key.toLowerCase()] + ' ' : raw)
    .replace(/^(every|in)\s+(\d+)\s+(minutes?|hours?)\s+/i, (_, kind, n, unit) => {
      const value = n + (/hour/i.test(unit) ? '小时' : '分钟');
      return (/in/i.test(kind) ? value + '后' : '每' + value) + ' ';
    });
}
function scheduleLabel(task, language) {
  if (language !== 'en' || !task.rule || task.rule.once) return task.label;
  const { every, days, minute } = task.rule;
  if (every) return every === 1 ? 'Every minute' : 'Every ' + every + ' minutes';
  const period = days.length === 7 ? 'Daily' : days.length === 5 ? 'Weekdays' :
    ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][days[0]];
  return period + ' ' + localTime(minute * 60000 - offset).slice(11);
}
function fail(code = 'task-invalid') { throw new BridgeError(code); }

function number(word) {
  if (/^\d+$/.test(word)) return Number(word);
  const digits = '零一二三四五六七八九';
  word = word.replace('两', '二');
  if (word.length === 1 && word !== '十') return digits.indexOf(word);
  const m = /^([一二三四五])?十([一二三四五六七八九])?$/.exec(word);
  if (!m) fail();
  return (m[1] ? digits.indexOf(m[1]) : 1) * 10 + (m[2] ? digits.indexOf(m[2]) : 0);
}

export function nextTime(rule, now) {
  if (rule.once) return rule.once > now ? rule.once : null;
  if (rule.every) return now + rule.every * minute;
  let at = Math.floor((now + offset) / day) * day - offset + rule.minute * minute;
  for (let i = 0; i <= 7; i++, at += day) {
    if (at > now && rule.days.includes(new Date(at + offset).getUTCDay())) return at;
  }
  fail();
}

const timePrefix = /^(每天|每日|(?:每个?)?工作日|每(?:周|星期)[一二三四五六日天]|今天|明天|后天|\d{4}-\d{2}-\d{2})\s*(凌晨|早上|上午|中午|下午|傍晚|晚上)?\s*([0-9零一二两三四五六七八九十]{1,3})\s*(?:[:：]\s*(\d{2})(?![\d:：])|[点时](?:\s*(半|[0-9零一二三四五六七八九十]{1,3})分?)?)/;
const intervalPrefix = /^(每隔?)?\s*(\d{1,6}|[一二两三四五六七八九十]{1,3})?\s*(分钟|小时)(后)?/;
function parseSchedule(text, now, implicit) {
  const input = text.trim().replace(/^请你?\s*/, '');
  const match = timePrefix.exec(input);
  const interval = !match && intervalPrefix.exec(input);
  if (!match && !interval) {
    if (implicit) return null;
    fail();
  }
  const rest = input.slice((match || interval)[0].length).replace(/^[\s，,、：:]+/, '');
  // Avoid turning ordinary discussion of a time into a recurring action.
  if (implicit && (!/^(?:请|帮我|给我|为我|提醒|检查|发送|汇总|总结|推送|执行|运行|生成|查看|报告|整理|通知)/.test(rest)
      || /[?？]$/.test(rest))) return null;
  if (!rest || rest.length > 2000 || rest.includes('\0')) fail();
  let rule, label;
  if (interval) {
    const [, repeat, amount, unit, after] = interval;
    if (Boolean(repeat) === Boolean(after) || (!amount && !repeat)) fail();
    const count = number(amount || '1') * (unit === '小时' ? 60 : 1);
    if (count < 1 || count > 525600) fail();
    rule = repeat ? { every: count } : { once: now + count * minute };
    label = repeat ? '每' + count + '分钟' : localTime(rule.once);
  } else {
    const [, period, meridiem, hours, mm, cn] = match;
    let h = number(hours);
    const m = cn === '半' ? 30 : number(mm || cn || '0');
    if (h < 0 || h > 23 || m < 0 || m > 59 || (meridiem && h > 12)) fail();
    if (meridiem && /下午|傍晚|晚上/.test(meridiem)) h = h % 12 + 12;
    if (meridiem === '中午' && h < 11) h += 12;
    if (meridiem === '凌晨' && h === 12) h = 0;
    const minutes = h * 60 + m;
    if (period.startsWith('每') || period === '工作日') {
      const days = period.endsWith('工作日') ? [1,2,3,4,5] :
        /周|星期/.test(period) ? [week.indexOf(period.at(-1).replace('天', '日'))] : [0,1,2,3,4,5,6];
      rule = { days, minute: minutes };
      label = period + ' ' + localTime(minutes * minute - offset).slice(11);
    } else {
      const index = ['今天','明天','后天'].indexOf(period);
      const date = index < 0 ? period : localTime(now + index * day).slice(0,10);
      const midnight = Date.parse(date + 'T00:00:00+08:00');
      if (!Number.isFinite(midnight) || localTime(midnight).slice(0,10) !== date) fail();
      rule = { once: midnight + minutes * minute };
      label = localTime(rule.once);
    }
  }
  const nextAt = nextTime(rule, now);
  if (!nextAt) fail('task-past');
  return { rule, label, nextAt, prompt: rest };
}

export function parseTaskCommand(text, now = Date.now()) {
  const cmd = /^\/(task|tasks|pause|resume|run|delete|result)(?:\s+([\s\S]*))?$/i.exec(text);
  if (!cmd) {
    if (text.startsWith('/')) return null;
    const schedule = parseSchedule(text, now, true);
    return schedule && { op: 'add', schedule };
  }
  const op = cmd[1].toLowerCase(), arg = cmd[2]?.trim();
  if (op === 'task') {
    const option = /^--for\s+([1-9]\d{0,5})(?:h|小时)\s+/i.exec(arg || '');
    const schedule = parseSchedule(normalizeSchedule((arg || '').slice(option?.[0].length || 0)), now, false);
    if (option) schedule.hours = Number(option[1]);
    return { op:'add', schedule };
  }
  if (op === 'tasks') {
    if (arg) fail();
    return { op };
  }
  if (!/^[1-9]\d*$/.test(arg || '')) fail();
  return { op, id: Number(arg) };
}

// Ignore legacy creation-time sandboxes. A temporary grant belongs to the
// active workspace and cannot follow a schedule into a different folder.
function taskPolicy(workspace, settings, activeWorkspace) {
  if (settings.chatWrite && (!workspace || !activeWorkspace || resolve(workspace) !== resolve(activeWorkspace))) {
    return { sandbox: 'read-only' };
  }
  return { sandbox: settings.sandbox, chatAccess: settings.chatAccess };
}

function accessLevel({ sandbox, chatAccess }) {
  return chatAccess === 'network' || chatAccess === 'full' ? chatAccess : sandbox;
}

function accessLabel(level, t) {
  return ({ 'read-only': t('只读', 'Read-only'), 'workspace-write': t('工作区可写', 'Workspace write'),
    network: t('工作区可写并联网', 'Workspace write + network'), full: t('完全访问', 'Full access') })[level];
}

export function dashboardTasks(book, selectedId, language, settings = { sandbox: 'read-only' }, now = Date.now()) {
  return (book?.items || []).map(task => {
    const {id,prompt,workspace,history,expiresAt} = task;
    const ended = expired(task, now);
    return {
      id, label:scheduleLabel(task,language), prompt, workspace,
      expired:ended, expiresAt:expiresAt ? localTime(expiresAt) : null,
      paused:!ended && task.paused, manual:!ended && task.manual,
      next:!ended && scheduled(task) ? localTime(task.nextAt) : null,
      access: accessLevel(taskPolicy(workspace, settings, settings.workspace)),
      history: history.map(({at, status, delivery, result, manual, access}) => ({
        at: localTime(at), status, delivery, manual, access, ...(id === selectedId ? { result } : {}),
      })),
    };
  });
}

export function restoreTasks(state, owner) {
  const book = state.taskBook;
  if (!book || book.owner !== owner) return;
  for (const task of book.items) {
    const entry = task.history[0];
    if (entry?.status === 'running') entry.status = 'interrupted';
    if (entry?.delivery === 'sending') entry.delivery = 'unknown';
  }
  return book;
}

// Both the local dashboard and WeChat use the same validated commands.
export async function changeTask(bridge, command, now = Date.now(), copies) {
  const language = await bridge.getLanguage();
  const t = translate(language);
  const stateLabel = job => job.history[0]?.status === 'running' ? t('执行中','Running') :
    expired(job,now) ? t('已到期','Expired') : job.manual ? t('等待执行', 'Queued') : job.paused ? t('已暂停', 'Paused') :
    scheduled(job) ? t('下次 ', 'Next ') + localTime(job.nextAt) : t('已结束', 'Finished');
  const brief = job => '#' + job.id + ' · ' + scheduleLabel(job, language) + ' · ' + stateLabel(job) +
    (job.expiresAt ? t(' · 截止 ', ' · Ends ') + localTime(job.expiresAt) : '') + '\n' + job.prompt.slice(0,100);
  const { state, auth } = bridge;
  if (!auth?.ownerUserId) fail('task-owner');
  const book = state.taskBook || { owner: auth.ownerUserId, sequence: 0, items: [] };
  if (book.owner !== auth.ownerUserId) fail('task-owner');
  const { op, id, schedule } = command;
  if (op !== 'result' && id && bridge.jobs?.hasSchedule(id))
    fail('task-pending');
  if (op === 'tasks') return (book.items.length ? t('定时任务（北京时间）\n', 'Scheduled tasks (Beijing time)\n') + book.items.map(brief).join('\n\n') : t('暂无定时任务。\n', 'No tasks yet.\n') + t(usage, englishUsage))
    + t('\n/pause 暂停 · /resume 恢复 · /run 立即执行 · /result 查看结果 · /delete 删除，命令后加编号。', '\nUse /pause, /resume, /run, /result or /delete followed by the task ID.');
  const next = { ...book, items: [...book.items] };
  const index = next.items.findIndex(t => t.id === id);
  let message;
  if (op === 'add') {
    if (next.items.length >= 50) fail('task-limit');
    // Only interval schedules default to 12h. A calendar reminder may start days later.
    const {hours, ...fields} = schedule;
    const lifetime = hours ?? (fields.rule.every ? 12 : null);
    const task = { ...fields, id: ++next.sequence, workspace: bridge.currentWorkspace(),
      paused: false, manual: false, history: [] };
    // Start both clocks together even if parsing happened a few milliseconds earlier.
    if (task.rule.every) task.nextAt = nextTime(task.rule, now);
    if (lifetime != null) {
      task.expiresAt = now + lifetime * 60 * minute;
      if (!scheduled(task)) fail('task-window');
    }
    next.items.push(task);
    message = t('已创建定时任务（北京时间）\n', 'Task created (Beijing time)\n') + brief(task) + t('\n工作目录：', '\nWorkspace · ') + task.workspace +
      '\n' + t('每次执行时继承当前权限', 'Inherits current permissions at each run') + t(' · 请保持电脑和微信桥接运行。', ' · Keep the computer awake and the bridge running.');
  } else {
    if (index < 0) fail('task-not-found');
    const task = next.items[index] = { ...next.items[index] };
    if (op === 'result') {
      const last = task.history[0];
      if (last?.status === 'running') {
        copies?.push('/result ' + id);
        return '#' + id + t(' 正在执行，完成后可查看结果。',' In progress. Check the result after completion.');
      }
      return last ? '#' + id + ' · ' + localTime(last.at) + (last.access ? ' · ' + accessLabel(last.access, t) : '') + '\n' + (last.result || t('上次执行中断，结果未确认。', 'Last run interrupted. Result unconfirmed.')) : t('该任务暂无执行记录。', 'No run history yet.');
    }
    if (op !== 'delete' && expired(task,now)) fail('task-ended');
    if (op === 'delete') { next.items.splice(index, 1); message = t('已删除任务 #', 'Deleted task #') + id; }
    else if (op === 'run') {
      if (!bridge.api) fail('task-offline');
      if (task.manual) fail('task-pending');
      task.manual = true;
      message = t('任务 #', 'Task #') + id + t(' 已排队，结果将发送到微信。', ' queued. Results will be sent to WeChat.');
    } else if (op === 'pause') {
      task.paused = true; task.manual = false; task.nextAt = null;
      message = t('已暂停任务 #', 'Paused task #') + id;
    } else if (op === 'resume') {
      if (task.paused) task.nextAt = nextTime(task.rule, now);
      if (!task.nextAt) fail('task-expired');
      if (!scheduled(task)) fail('task-window');
      task.paused = false;
      message = t('任务 #', 'Task #') + id + t(' 已启用，下次执行 ', ' enabled. Next run ') + localTime(task.nextAt) + t('（北京时间）。', ' (Beijing time).');
    } else fail();
  }
  await bridge.save({ ...state, taskBook: next });
  state.taskBook = next;
  if (op === 'run') copies?.push('/result ' + id);
  return message;
}

function nextTask(bridge, now) {
  const book = bridge.state.taskBook;
  if (!book || book.owner !== bridge.auth?.ownerUserId) return;
  // Check the absolute deadline even for queued manual runs and offline catch-up.
  const live = book.items.filter(t => !expired(t,now));
  return live.find(t => t.manual) ||
    live.filter(t => !t.paused && scheduled(t)).sort((a,b) => a.nextAt - b.nextAt)[0];
}
export function timeUntilTask(bridge, now = Date.now()) {
  if (bridge.jobs?.full || bridge.jobs?.resumed || bridge.scheduledRunning) return Infinity;
  const task = nextTask(bridge, now);
  return !task ? Infinity : task.manual ? 0 : Math.max(0, task.nextAt - now);
}

// Called in the same serial loop as ordinary messages. Claim the occurrence
// before launching Codex so a crash cannot replay a turn with side effects.
export async function runDueTask(bridge, signal, clock = Date.now) {
  const now = clock();
  if (signal?.aborted || bridge.activeRun || bridge.adminChange || bridge.scheduledRunning || bridge.ingesting ||
      bridge.state.queue.length || timeUntilTask(bridge, now) > 0) return false;
  const task = nextTask(bridge, now);
  bridge.scheduledRunning = true;
  await bridge.jobs.track(null,signal,slot=>runOccurrence(bridge,signal,clock,task,now,slot));
  return true;
}

async function runOccurrence(bridge,signal,clock,task,now,slot) {
  try {
    const trace = randomUUID().slice(-12);
    const details = { taskId:task.id };
    const started = Date.now();
    bridge.record(task.manual ? 'manual' : 'scheduled', trace, details);
    let preparing = true;
    const entry = { at: now, manual: task.manual, status: 'running', delivery: 'none' };
    task.manual = false;
    if (task.nextAt && task.nextAt <= now) task.nextAt = nextTime(task.rule, now);
    task.history = [entry, ...task.history.slice(0, 9)];
    await bridge.save(bridge.state);
    const language = await bridge.getLanguage();
    const t = translate(language);
    const copies = [];
    const title = t('定时任务 #', 'Scheduled task #') + task.id + ' · ' + localTime(now) + '\n';
    let fullResult;
    try {
      const settings = await bridge.getSettings();
      const policy = taskPolicy(task.workspace, settings, bridge.currentWorkspace());
      entry.access = accessLevel(policy);
      if (signal?.aborted) throw new BridgeError('stopped');
      if (expired(task,clock())) fail('task-ended');
      const text = t('这是微信桥接已触发的一次定时执行。请现在完成下方任务，直接返回给用户的结果。不要另建定时任务或自行发送微信。\n\n', 'This is a scheduled WeChat Bridge run. Perform the following task now and return the result. Do not create another schedule or send messages yourself.\n\n') + task.prompt;
      preparing = false;
      const result = await bridge.runInterruptible({ text, workspace: task.workspace, bin: bridge.bin,
        ...runLimits(settings), ...policy, model: settings.model, reasoningEffort: settings.reasoningEffort, ephemeral: true, threadId: null, signal }, task.id, trace);
      fullResult = result.text;
      const points = Array.from(fullResult);
      entry.result = points.length > 6000 ? points.slice(0,6000).join('') + t('\n[结果已截断]', '\n[Result truncated]') : result.text;
      entry.status = 'success';
    } catch (error) {
      if (preparing) bridge.record('failed',trace,{ ...details, code:error?.code || 'unknown' });
      const interrupted = error?.code === 'run-interrupted';
      entry.status = interrupted || signal?.aborted ? 'interrupted' : 'failed';
      const timeout = timeoutNotice(error, t);
      if (timeout) bridge.log('Scheduled run failed (' + error.code + ').');
      entry.result = error?.code === 'task-ended' ? taskError(error,language,copies,task.id) : accountNotice(error?.code,t,copies) ?? timeout ?? (interrupted
        ? t('已中断本次执行，定时计划未更改。已完成的操作不会撤销。', 'Run interrupted. Schedule unchanged. Completed actions remain in effect.')
        : error?.code === 'codex-turn-failed' ? failureNotice(error.failureCode,t,trace,'task',copies)
        : t('任务未完成，请检查工作目录和 Codex CLI。系统不会自动重试本次执行。', 'Task incomplete. Check the workspace and Codex CLI. This run will not retry automatically.'));
    }
    slot.outcome=entry.status==='success'?'done':entry.status==='interrupted'?'stopped':'failed';
    if (signal?.aborted) { await bridge.save(bridge.state); return true; }
    const sending = Date.now();
    bridge.record('sending',trace,details);
    entry.delivery = 'sending';
    await bridge.save(bridge.state);
    try {
      const context = { context_token: bridge.state.taskContext };
      const prefix=slot.meta ? t('后台任务 #','Background #')+slot.meta.number+' · ' : '';
      const heading=prefix + title + (entry.access ? t('执行权限 · ', 'Access · ') + accessLabel(entry.access, t) + '\n' : '');
      const record=cacheReply(bridge.state,fullResult ?? entry.result,{id:trace,kind:'schedule',taskId:task.id,heading});
      if (await sendPage(bridge,context,record,signal,t)) {
        entry.delivery = 'sent';
        bridge.record('sent',trace,{ ...details, deliveryMs:Date.now()-sending, totalMs:Date.now()-started });
        await bridge.sendCopies(context,copies,signal,trace);
      } else {
        entry.delivery='unknown';
        slot.outcome='unknown';
      }
    } catch (error) {
      bridge.record('delivery',trace,{ ...details, code:error?.code || 'unknown', deliveryMs:Date.now()-sending });
      // A timed-out request may have been accepted. Leave the result available locally.
      entry.delivery = 'unknown';
      slot.outcome='unknown';
      bridge.log('Scheduled notification not confirmed. Check task history.');
    }
    const end = clock();
    if (!entry.manual && task.nextAt && task.nextAt <= end) task.nextAt = nextTime(task.rule, end);
    await bridge.save(bridge.state);
    return true;
  } finally { bridge.scheduledRunning = false; }
}
