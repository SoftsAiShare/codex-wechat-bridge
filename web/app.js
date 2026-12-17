const $ = id => document.getElementById(id);
const csrf = document.querySelector('meta[name="csrf-token"]').content;
let state, dirty = false, sandboxDirty = false, busy = false, cursor = null, search = '', sessionItems = [];
const errors = {
  'desktop-confirm-required': '请核对当前对话，重新确认接管设置。',
  'desktop-binding-changed': '对话目录或服务商已变化，请重新连接后再试。',
  'desktop-queue-unavailable': '当前 CLI 不支持原生队列或对话不可用，请更新 Codex 后重试。',
  'bridge-recovering': '桥接正在恢复，请稍后再试。',
  'account-unavailable':'请选择有效的本机配置目录和服务商。',
  'account-login-failed':'无法启动官方登录，请检查 CLI、配置目录和官方服务地址。',
  'account-config-invalid':'请选择有效的本机配置目录和服务商。',
  'provider-unavailable':'无法载入所选服务商或目录，原配置已保留。',
  'invalid-timeout': '超时时间须为 1 到 1440 之间的整数分钟。',
  'task-invalid': '请检查时间和任务内容，内容最多 2000 个字符。',
  'task-ended': '任务已到期，请新建任务。',
  'task-window': '存续时间须长于执行间隔。',
  'task-limit': '最多保留 50 个任务，请先删除不需要的任务。',
  'task-past': '请选择未来的时间（北京时间）。',
  'task-not-found': '任务已不存在，请刷新页面。',
  'task-expired': '此任务已到期，可点击“立即执行”。',
  'task-offline': '请先启动微信桥接。',
  'task-pending': '此任务已在等待执行。',
  'bridge-task-running-wait-before-settings': '有任务或消息正在处理，请完成后再修改设置或切换对话。',
  'bridge-stop-unconfirmed': '尚未确认原进程退出，未重复启动。请稍后查看连接状态。',
  'bridge-start-failed-check-local-log': '桥接未能启动，请查看日志中心。',
  'bridge-busy': '正在扫码或等待进程退出，请稍后重试。',
  'bridge-task-running-wait-before-stop': '有任务或消息正在处理，暂时不能停止。',
  'workspace-not-found': '工作目录不存在，请填写现有目录的绝对路径。',
  'workspace-not-absolute': '请填写当前系统的绝对路径。',
  'workspace-not-directory': '该路径不是目录。',
  'sandbox-not-supported': '只支持“只读”和“工作区可写”。',
  'login-required': '尚未绑定微信，请先扫码连接。',
  'session-busy': '该会话仍在执行任务，请等待电脑端任务完成。',
  'bridge-upgrade-restart-required': '桥接需要重启以启用新版设置功能。',
  'session-input-not-allowed': '该会话不允许直接输入。',
  'workspace-overridden-by-environment': '工作目录被启动环境变量固定，不能在此覆盖。',
  'dashboard-busy': '上一项操作尚未完成，请稍后再试。',
  'invalid-model': '请选择列表中可用的模型。',
  'invalid-reasoning-effort': '该模型不支持所选思考强度，请刷新模型后重试。',
  'models-unavailable': '无法读取模型列表，请检查 Codex CLI 并刷新模型。',
  'session-request-rejected': '无法读取该会话，请刷新列表，检查是否已归档。',
};
function notice(text, error = false) { $('notice').textContent = text; $('notice').className = error ? 'error' : ''; $('notice').hidden = false; }
async function api(path, body) {
  const response = await fetch(path, { cache: 'no-store', headers: { 'X-CSRF-Token': csrf }, ...(body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(body),
  }) });
  const data = await response.json();
  if (!response.ok || data.error) throw new Error(tr(errors[data.error]) || (enUI() ? 'Operation failed (' : '操作未完成 (') + (data.error || response.status) + ')');
  return data;
}
let compatibility, checkingCli = false, cliContext, ackInFlight = false;
function renderCompatibility() {
  const report = compatibility;
  const button = $('cli-toggle');
  const text = (zh,en) => enUI() ? en : zh;
  const limited = !!report?.issues?.length;
  const title = !report ? text('正在检测 CLI…','Checking CLI…') :
    report.code === 10 ? text('未找到 Codex CLI','Codex CLI not found') : limited ?
    text('当前功能受限，建议升级 Codex CLI','Some features are limited. Upgrade Codex CLI.') :
    text('CLI 兼容性检查通过','CLI compatibility checks passed');
  button.title = title;
  button.setAttribute('aria-label',title);
  button.classList.toggle('limited',limited);
  button.classList.toggle('unread',limited && report.unread && $('cli-panel').hidden);
  button.querySelector('.cli-symbol').textContent = !report ? '…' : limited ? '!' : '✓';
  $('cli-title').textContent = title;
  $('cli-refresh').disabled = checkingCli;
  $('cli-refresh').textContent = checkingCli ? text('检测中…','Checking…') :
    report?.pinned ? text('重新检测指定路径','Recheck pinned path') : tr('重新搜索并检测');
  $('cli-hint').textContent = report?.pinned ?
    text('CODEX_BIN 已指定路径。要恢复自动搜索，请取消该设置并重启托盘程序。','CODEX_BIN is set. Unset it and restart the tray app to enable automatic discovery.') :
    tr('原路径失效时自动搜索。新路径从下次调用起生效，无需重启。');
  if (!report) return;
  const notes = {
    10:text('未找到 CLI，请安装或检查路径。','CLI not found. Install it or check its path.'),
    11:text('CLI 无法启动或版本信息无效。','CLI could not start or its version is invalid.'),
    12:text('CLI 缺少执行或续接对话所需的基础功能。','Required execution or resume options are missing.'),
    13:text('本机会话服务未响应，请检查 CLI 和本地配置。','The local app server did not respond. Check the CLI and configuration.'),
  };
  const f = report.features;
  $('cli-advice').textContent = notes[report.code] || (!f ?
    text('无法确认可选接口，已暂停电脑端接管。','Optional capabilities could not be verified. Desktop takeover is paused.') :
    !f.desktop ? text('电脑端接管不可用。对话被占用时，微信可选择等待或新建分支。','Desktop takeover is unavailable. Choose to wait or fork in WeChat.') :
    limited ? text('可继续使用下方已支持的功能。','Supported features remain available.') :
    text('本机 CLI 支持下列接口。检测不调用模型。','Local CLI supports the following interfaces. No model call was made.'));
  $('cli-version').textContent = report.version ? 'Codex CLI ' + report.version : text('版本未知','Unknown version');
  $('cli-path').textContent = report.bin || text('未找到可执行文件','Executable not found');
  $('cli-features').replaceChildren(...[
    [text('执行与续接','Run & resume'),report.code === 0 || report.code === 13],
    [text('会话服务','App server'),report.code === 0],
    [text('分页历史','Paged history'),f?.history],
    [text('模型列表','Model list'),f?.models],
    [text('官方额度接口','Official quota API'),f?.usage],
    [tr('电脑端接管'),f?.desktop]
  ].map(([name,supported])=>{
    const li = document.createElement('li'), tag = document.createElement('strong');
    tag.textContent = supported == null ? text('未确认','Unknown') : supported ? text('支持','Supported') : text('不可用','Unavailable');
    if (supported) tag.className = 'supported';
    li.append(name,tag);
    return li;
  }));
}
async function acknowledgeCli() {
  const report = compatibility;
  if (!report?.unread || $('cli-panel').hidden || ackInFlight) return;
  ackInFlight = true;
  try {
    const saved = await api('/api/compatibility',{seen:report.key});
    if (compatibility === report) compatibility = saved;
  } catch { /* Retry when the panel is next opened. */ }
  finally { ackInFlight = false; renderCompatibility(); }
}
async function checkCli(force = false) {
  if (checkingCli) return;
  checkingCli = true;
  renderCompatibility();
  try {
    const previous = compatibility;
    compatibility = await api('/api/compatibility',force ? {refresh:true} : undefined);
    if (state) render();
    if (state && compatibility.code === 0 && (force || previous &&
        (previous.code || previous.bin !== compatibility.bin || previous.version !== compatibility.version))) {
      loadModels();
      if ($('account-form').hidden && !accountBusy) loadAccount();
    }
    if (force && compatibility.code === 0) notice((enUI() ? 'Using Codex CLI ' : '当前使用 Codex CLI ') + compatibility.version);
    await acknowledgeCli();
  } catch {
    if (!compatibility) compatibility = {issues:['unknown'],code:0};
    if (force) notice(enUI() ? 'Could not check CLI. Try again.' : 'CLI 检测失败，请稍后重试。',true);
  } finally { checkingCli = false; renderCompatibility(); }
}
function showCli(open) {
  $('cli-panel').hidden = !open;
  $('cli-toggle').setAttribute('aria-expanded',String(open));
  renderCompatibility();
  if (open) acknowledgeCli();
  else $('cli-toggle').focus();
}
$('cli-toggle').onclick = () => showCli($('cli-panel').hidden);
$('cli-close').onclick = () => showCli(false);
$('cli-refresh').onclick = () => checkCli(true);
document.addEventListener('keydown',e=>{ if (e.key === 'Escape' && !$('cli-panel').hidden) showCli(false); });
setInterval(()=>{ if (!document.hidden) checkCli(); },60000);
function refreshButtons() {
  const status = state?.status || {};
  const processing = status.taskRunning || status.pendingMessages > 0;
  const navigating = busy || !!status.activeRun || status.pendingMessages > 0;
  $('background').hidden = !status.activeRun?.canBackground;
  $('background').disabled = busy || !status.activeRun?.canBackground;
  for (const button of $('background-list').querySelectorAll('button'))
    button.disabled = button.dataset.navigate ? navigating : busy || button.dataset.stopping === 'true';
  refreshAccountButtons();
  $('language').disabled = busy || !state;
  $('start').disabled = busy || status.running || status.recovering || status.legacyOrLoginProcessRunning;
  $('restart').disabled = busy || !!state?.changing || !status.wechatPaired ||
    !(status.running || status.recovering) || status.legacyOrLoginProcessRunning || processing || !!status.activeRun;
  $('restart-hint').hidden = !(processing || status.activeRun);
  $('interrupt').disabled = busy || !status.activeRun || status.activeRun.stopping || status.activeRun.stage==='sending';
  $('stop').disabled = busy || !(status.running || status.recovering) || processing;
  $('login').disabled = busy || status.running || status.recovering || status.legacyOrLoginProcessRunning;
  $('save-settings').disabled = !state || busy || processing;
  $('new-thread').disabled = navigating;
  const canDelegate = status.activeRun?.stage === 'waiting' && status.activeRun.waitId &&
    !status.activeRun.stopping && !state?.desktopEnabled;
  $('overview-takeover').disabled = $('desktop-toggle').disabled = busy || (processing && !canDelegate) || (!state?.desktopEnabled && !compatibility?.features?.desktop) || !status.running || !status.threadId || state?.binding?.id !== status.threadId;
  for (const button of document.querySelectorAll('.session button')) button.disabled = navigating;
  $('task-add').disabled = !status.wechatPaired || busy;
  $('task-save').disabled = !status.wechatPaired || processing || busy;
  for (const button of document.querySelectorAll('[data-task-op]')) {
    button.disabled = busy || processing || (button.dataset.taskOp === 'run' && !status.running);
  }
}
function accessMode(settings) {
  return ['network', 'full'].includes(settings.chatAccess) ? settings.chatAccess : settings.sandbox;
}
function accessLabel(mode) {
  return mode === 'full' ? tr('完全访问') : mode === 'network' ? tr('工作区可写并联网') :
    mode === 'workspace-write' ? tr('工作区可写') : tr('只读');
}
function renderAccess() {
  if (!state) return;
  const settings = state.settings;
  const { expiresAt, grantedAt } = settings;
  const left = expiresAt ? expiresAt - (Date.now() + state.clockOffset) : null;
  const expired = left !== null && left <= 0;
  const mode = expired ? 'read-only' : accessMode(settings);
  const label = accessLabel(mode);
  $('current-access').textContent = label;
  $('permission-state').textContent = ['desktopQueued','desktopRunning'].includes(state.status.activeRun?.stage)
    ? tr('由电脑端决定') : label;
  $('permission-summary').dataset.mode = mode;
  $('permission-scope').hidden = expired || !settings.chatWrite;
  $('permission-scope').textContent = tr('此目录的对话和定时任务均继承当前权限。');
  if (!sandboxDirty) {
    const radio = document.querySelector(`input[name="sandbox"][value="${mode}"]`);
    if (radio) radio.checked = true;
  }
  const timed = left > 0;
  const total = grantedAt && expiresAt > grantedAt ? expiresAt - grantedAt : 0;
  $('permission-end').hidden = $('permission-expiry').hidden = !timed;
  $('permission-progress').hidden = !timed || !total;
  if (!timed) {
    $('permission-remaining').textContent = $('permission-duration').textContent = tr('无到期时间');
    $('permission-end').textContent = $('permission-expiry').textContent = '';
    return;
  }
  const seconds = Math.ceil(left / 1000);
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
  const remaining = tr('剩余 ') + clock;
  const minutes = Math.round(total / 60000);
  const duration = total ? (enUI() ? minutes + ' min' : minutes + ' 分钟') + ' · ' : '';
  const end = new Date(expiresAt + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
  $('permission-remaining').textContent = remaining;
  $('permission-duration').textContent = duration + remaining;
  $('permission-end').textContent = $('permission-expiry').textContent = tr('有效至 ') + end + tr('（北京时间）');
  if (total) $('permission-progress').value = Math.min(left / total, 1);
}
function updateCommands() {
  const minutes = $('access-minutes').valueAsNumber;
  const valid = Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440;
  for (const button of document.querySelectorAll('.copy-access')) {
    const level = button.dataset.level;
    button.disabled = !valid;
    $(level + '-command').textContent = valid ? '/permission ' + level + ' ' + minutes + 'm' : tr('请输入 1 到 1440 分钟');
  }
}
$('access-minutes').oninput = updateCommands;
$('access-request').onsubmit = event => event.preventDefault();
for (const button of document.querySelectorAll('.copy-access')) {
  button.onclick = async () => {
    const command = $(button.dataset.level + '-command').textContent;
    try {
      await navigator.clipboard.writeText(command);
      $('copy-feedback').textContent = tr('已复制，请在微信发送并确认。') + ' ' + command;
    } catch { $('copy-feedback').textContent = tr('请复制到微信并确认。') + ' ' + command; }
  };
}
let usageKey, usageRequest = 0;
let usageData, localData, week = false;
function plotUsage() {
  const series = week ? localData?.daily : localData?.hourly;
  const row = usageData?.rows.find(r => r.points?.length) || usageData?.rows[0];
  const clock = ms => new Date(ms + 28800000).toISOString().slice(5, 16).replace('T', ' ');
  const format = n => n.toLocaleString('en-US');
  const svg = (parent, tag, attributes, text) => {
    const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [attr, value] of Object.entries(attributes)) element.setAttribute(attr, value);
    if (text) element.textContent = text;
    parent.append(element);
    return element;
  };
  const now = Date.now() + (state.clockOffset || 0);
  const span = (week ? 168 : 24) * 3600000;
  const start = now - span;
  const pts = row?.points?.filter(p => p.at >= start) || [];
  $('usage-week').setAttribute('aria-pressed', String(week));
  $('usage-day').setAttribute('aria-pressed', String(!week));
  $('local-total').textContent = series ? format(series.reduce((n,p) => n + p.tokens, 0)) +
    (localData.partial ? ' · ' + tr('部分数据') : '') : '';
  $('quota-current').textContent = row ? row.label + ' · ' + row.used + '%' : '';
  for (const local of [true, false]) {
    const box = $(local ? 'local-plot' : 'quota-plot');
    box.replaceChildren();
    if (local ? !series : !pts.length) {
      box.textContent = tr((local ? localData : usageData) === undefined ? '正在加载…' : '暂无数据');
      continue;
    }
    const graphic = svg(box, 'svg', { viewBox: '0 0 400 134', role:'img',
      'aria-label': box.previousElementSibling.textContent });
    const max = local ? Math.max(1, ...series.map(p => p.tokens)) : 100;
    const y = v => 106 - v / max * 90;
    for (const fraction of [0, .5, 1]) {
      const h = y(fraction * max);
      svg(graphic, 'line', { x1:42, x2:397, y1:h, y2:h, stroke:'#e2eae4' });
      const label = local ? Intl.NumberFormat('en-US', { notation:'compact', maximumFractionDigits:1 }).format(fraction * max) : fraction * 100 + '%';
      svg(graphic, 'text', { x:38, y:h+3, 'text-anchor':'end' }, label);
    }
    const tick = (x, at) => svg(graphic, 'text', { x, y:126, 'text-anchor':'middle' }, week ? clock(at).slice(0,5) : clock(at).slice(6));
    if (local) {
      const step = 350 / series.length;
      series.forEach((p,i) => {
        const x = 44 + step * (i + .5);
        const bar = svg(graphic, 'rect', { x:x - step*.35, width:step*.7, rx:2, y:y(p.tokens), height:106-y(p.tokens), fill:'#3c956c' });
        svg(bar,'title',{},clock(p.at) + ' · ' + format(p.tokens));
        if (week || i % 4 === 0) tick(x, p.at);
      });
    } else {
      const x = p => 44 + Math.min(1,(p.at-start)/span)*350;
      svg(graphic,'polyline',{ points:pts.map(p => x(p)+','+y(p.used)).join(' '), fill:'none', stroke:'#cf711a', 'stroke-width':2.5 });
      for (let i=0;i<5;i++) tick(59 + i*79, start + (15+i*79)/350*span);
      for (const p of pts) {
        const dot = svg(graphic,'circle',{ cx:x(p), cy:y(p.used), r:3.5, fill:'#cf711a', opacity:p===pts.at(-1)?1:0 });
        svg(dot,'title',{},clock(p.at)+' · '+p.used+'%');
      }
    }
  }
}
$('usage-day').onclick = () => { week = false; plotUsage(); };
$('usage-week').onclick = () => { week = true; plotUsage(); };
async function localChart(id) {
  const result = await api('/api/local-usage').catch(() => null);
  if (id !== usageRequest) return;
  localData = result;
  plotUsage();
}
async function loadUsage(refresh = false) {
  const id = ++usageRequest;
  usageData = undefined;
  localChart(id);
  $('refresh-usage').disabled = true;
  const panel = $('usage-content');
  delete panel.dataset.source;
  renderQuotaSource();
  $('usage-note').textContent = tr('正在查询账号用量…');
  $('usage-details').replaceChildren();
  $('usage-windows').replaceChildren();
  try {
    const data = await api('/api/usage', refresh ? {} : undefined);
    if (id !== usageRequest) return;
    usageData = data;
    plotUsage();
    $('usage-cost').hidden = !data.relay;
    panel.dataset.source = data.source;
    renderQuotaSource();
    $('usage-note').textContent = data.note;
    $('usage-details').textContent = data.details.join(' · ');
    for (const row of data.rows) {
      const item = document.createElement('div');
      const label = document.createElement('strong');
      label.textContent = row.label;
      const amount = document.createElement('span');
      amount.textContent = row.amount;
      const bar = document.createElement('progress');
      bar.max = 100;
      bar.value = Math.min(row.used, 100);
      bar.setAttribute('aria-label', row.label + ' ' + row.amount);
      item.append(label, amount, bar);
      if (row.reset) {
        const reset = document.createElement('small');
        reset.textContent = row.reset;
        item.append(reset);
      }
      if (row.forecast) {
        const forecast = document.createElement('small');
        forecast.textContent = row.forecast;
        forecast.className = row.risk ? 'forecast risk' : 'forecast';
        item.append(forecast);
      }
      if (row.used >= 85) bar.className = row.used >= 95 ? 'critical' : 'warning';
      $('usage-windows').append(item);
    }
  } catch {
    if (id === usageRequest) {
      usageData = null;
      plotUsage();
      $('usage-note').textContent = tr('无法查询用量，请稍后刷新。');
    }
  } finally {
    if (id === usageRequest) $('refresh-usage').disabled = false;
  }
}
$('refresh-usage').onclick = () => loadUsage(true);
setInterval(() => { if (state && !document.hidden && !$('refresh-usage').disabled) loadUsage(); }, 600000);
let catalog, catalogWorkspace, modelDraft, modelRequest = 0, modelSnapshot = '';
const effortNames = {
  none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高',
  xhigh: '极高', max: '最高', ultra: '超高', persistent: '持续',
};
function effortName(value) {
  if (!value) return tr('默认');
  if (enUI()) return value[0].toUpperCase() + value.slice(1);
  return Object.hasOwn(effortNames, value) ? effortNames[value] + ' · ' + value : value;
}
async function loadModels() {
  const id = ++modelRequest;
  catalogWorkspace = state.settings.workspace;
  catalog = null;
  renderModels();
  try {
    const data = await api('/api/models');
    if (id === modelRequest) catalog = data;
  } catch {
    if (id === modelRequest) catalog = { items: [], failed: true };
  }
  renderModels();
}
function renderModels() {
  const { settings, binding } = state;
  const defaultModel = binding?.model || catalog?.defaultModel;
  const currentModel = settings.model || defaultModel;
  const inherited = model => (model === binding?.model && binding?.reasoningEffort) || catalog?.defaultEffort;
  $('active-model').textContent = currentModel || tr('沿用会话 / Codex 默认模型');
  $('active-effort').textContent = effortName(settings.reasoningEffort || inherited(currentModel));
  const model = modelDraft?.model ?? settings.model ?? '';
  const effort = modelDraft?.reasoningEffort ?? settings.reasoningEffort ?? '';
  const snapshot = JSON.stringify([catalog, defaultModel, binding?.reasoningEffort, model, effort, state.language]);
  if (modelSnapshot === snapshot) return;
  modelSnapshot = snapshot;
  const items = catalog?.items || [];
  const choice = items.find(x => x.id === (model || defaultModel));
  const option = (value, label) => new Option(label || value, value);
  const auto = value => tr('自动') + (value ? ' · ' + value : '');
  const ids = items.map(x => x.id);
  for (const id of [catalog?.defaultModel, binding?.model, settings.model, model]) {
    if (id && !ids.includes(id)) ids.push(id);
  }
  $('model').replaceChildren(option('', auto(defaultModel)), ...ids.map(id => option(id)));
  $('model').value = model;
  const levels = [...(choice?.efforts || [])];
  if (effort && !levels.includes(effort)) levels.push(effort);
  const fallback = inherited(model || defaultModel);
  $('effort').replaceChildren(option('', auto(fallback && effortName(fallback))), ...levels.map(x => option(x, effortName(x))));
  $('effort').value = effort;
  $('model').disabled = !catalog || ids.length === 0;
  $('effort').disabled = !catalog || !levels.length;
  $('refresh-models').disabled = !catalog;
  $('model-hint').textContent = !catalog ? tr('正在读取 Codex 模型…') :
    catalog.failed ? tr(errors['models-unavailable']) :
    tr('自动沿用当前会话或 CLI 配置。保存后对后续对话和定时任务生效。');
}
$('refresh-models').onclick = loadModels;
function editModels() {
  const model = $('model').value;
  const effective = model || state.binding?.model || catalog?.defaultModel;
  const levels = catalog?.items.find(x => x.id === effective)?.efforts || [];
  const effort = $('effort').value;
  modelDraft = { model, reasoningEffort: levels.includes(effort) ? effort : '' };
  renderModels();
}
function interruptRun(runId,delegated) {
  if (!runId) return;
  operation(async () => {
    const result = await api('/api/interrupt', { runId });
    notice(result.interrupted ? delegated ? tr('已请求取消排队或停止跟踪。已开始的任务请在电脑端中断。') : tr('已请求中断本次执行，桥接继续运行。') : tr('本次执行已结束，没有中断其他任务。'));
  });
}
let backgroundSnapshot;
function renderBackground() {
  const jobs=state.status.backgroundJobs || [];
  const key=JSON.stringify([state.language,jobs.map(({lastProgressAt,...job})=>job)]);
  const list=$('background-list');
  if (key!==backgroundSnapshot) {
    backgroundSnapshot=key;
    $('background-panel').hidden=!jobs.length;
    list.replaceChildren();
    for (const job of jobs) {
      const row=taskElement(list,'article','task-row task-heading','');
      const info=taskElement(row,'div','task-info','');
      const label=job.stage==='sending' ? tr('推送中') : job.stopping ? tr(job.desktop?'正在取消排队或停止跟踪':'正在中断') :
        job.stage==='toolStart' ? tr('正在使用工具') : job.stage==='desktopQueued' ? tr('电脑端排队') :
        job.desktop ? tr('跟踪电脑端结果') : tr('后台执行中');
      const line=taskElement(info,'p','task-date','#'+job.number+' · '+label+' · ');
      taskElement(line,'span','job-elapsed','');
      taskElement(info,'strong','task-title',job.taskId ? tr('定时任务')+' #'+job.taskId : job.title || job.threadId?.slice(0,8) || tr('微信对话'));
      const actions=taskElement(row,'div','actions','');
      if (job.threadId) {
        const back=taskElement(actions,'button','small',tr('返回前台'));
        back.dataset.navigate='true';
        back.onclick=()=>operation(async()=>{
          await api('/api/switch',{threadId:job.threadId});
          notice(tr('已返回对话。若任务仍在执行，后续消息会排队。'));
        });
      }
      const stop=taskElement(actions,'button','small delete',job.desktop ? tr('停止跟踪') : tr('中断任务'));
      stop.dataset.stopping=String(job.stopping || job.stage==='sending');
      stop.onclick=()=>interruptRun(job.id,job.desktop);
    }
  }
  list.querySelectorAll('.job-elapsed').forEach((el,i)=>{
    const sec=Math.max(0,Math.floor((Date.now()+state.clockOffset-jobs[i].startedAt)/1000));
    el.textContent=Math.floor(sec/60)+':'+String(sec%60).padStart(2,'0');
  });
}
function renderRun() {
  if (!state) return;
  renderBackground();
  const { activeRun: run, taskRunning } = state.status;
  $('run-hint').hidden = !run;
  const desktop = ['desktopQueued','desktopRunning'].includes(run?.stage);
  $('run-hint').textContent = desktop ? tr('本条使用电脑端权限和模型。取消排队后若已开始，请在电脑端中断。') :
    run?.stage === 'waiting' ? tr('消息尚未提交。电脑端即使空闲也可能持有写入锁。') +
      (run.waitId && compatibility?.features?.desktop ? tr('点击上方“开启电脑端接管”，确认后无需重发。') : '') :
    tr('微信发送 /stop 也可中断。会话与后续计划保留，已完成的操作不会撤销。');
  $('interrupt').textContent = run?.stage === 'desktopRunning' ? tr('停止跟踪') :
    desktop || run?.stage === 'waiting' ? tr('取消排队') : tr('中断本次执行');
  const limits = $('run-deadlines');
  const waiting = run?.stage === 'waiting' && run.waitUntil;
  limits.hidden = !run || run.stopping || (!waiting && (!run.timeoutMs || !run.idleTimeoutMs));
  if (!limits.hidden) {
    const remaining = deadline => {
      const sec = Math.max(0, Math.ceil((deadline - Date.now() - state.clockOffset) / 1000));
      return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
    };
    limits.textContent = waiting ? tr('剩余等待 ') + remaining(run.waitUntil) : tr('距总时限 ') + remaining(run.startedAt + run.timeoutMs) + ' · ' +
      tr('距无进展超时 ') + remaining(run.lastProgressAt + run.idleTimeoutMs);
  }
  if (!run) {
    $('task-state').textContent = state.status.backgroundJobs?.length ? tr('后台任务')+' · '+state.status.backgroundJobs.length : taskRunning ? tr('执行中') : tr('空闲');
    return;
  }
  const sec = Math.max(0, Math.floor((Date.now() + state.clockOffset - run.startedAt) / 1000));
  const duration = Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  const label = run.stage === 'waiting' ? tr('等待原对话') : run.stage === 'desktopQueued' ? tr('电脑端排队') :
    run.stage === 'desktopRunning' ? tr('跟踪电脑端结果') : run.taskId ? tr('定时任务') + ' #' + run.taskId : tr('微信对话');
  $('task-state').textContent = (run.stopping ? tr(desktop?'正在取消排队或停止跟踪':'正在中断') : label) + ' · ' + duration;
}
function render() {
  if (state.language !== document.documentElement.lang) {
    $('copy-feedback').textContent = '';
    translateTemplate(state.language);
    renderLogs();
    $('notice').hidden = $('task-feedback').hidden = true;
    if (sessionsLoaded) renderSessions();
  }
  $('task-add').textContent = $('task-form').hidden ? tr('＋ 新建任务') : tr('收起');
  const s = state.status;
  $('cli-missing').hidden = !(compatibility ? compatibility.code : state.cliMissing);
  const cliKey = JSON.stringify([s.pid,s.queueLimited,state.connectionRevision]);
  if (cliContext !== cliKey) { cliContext = cliKey; checkCli(); }
  renderCompatibility();
  $('resume-blocked').hidden = !s.lastResumeBlocked;
  const enabled = !!state.desktopEnabled;
  $('overview-takeover').setAttribute('aria-pressed',String(enabled));
  $('overview-takeover').textContent = enabled ? tr('关闭电脑端接管') : tr('开启电脑端接管');
  $('desktop-toggle').setAttribute('aria-pressed',String(enabled));
  $('desktop-toggle').textContent = enabled ? tr('关闭接管') : tr('开启接管');
  $('desktop-info').textContent = compatibility && !compatibility.features?.desktop ?
    (enUI() ? 'Desktop takeover unavailable. Choose to wait or fork in WeChat. Check CLI at the top right.' : '电脑端接管暂不可用，微信可选择等待或新建分支。请查看右上角 CLI 提示。') :
    state.desktopAlways ? (enUI() ? 'Always take over is on. When this chat is busy, the desktop model and permissions apply immediately.' : '永远接管已开启。当前对话被占用时直接使用电脑端权限和模型，不再询问。') :
    enabled ? tr('已开启。微信可选 1 等待、2 电脑接管、3 新建分支。30 秒未回复则使用电脑端权限和模型，微信只读和限时授权不适用。') :
    !s.threadId ? tr('请先连接要接管的对话。') : tr('占用时微信可选 1 等待、2 仅本条电脑接管、3 新建分支。30 秒未回复只重试一次，仍被占用就释放前台，原消息需重发。');
  const parent = state.binding?.forkedFromId;
  $('branch-info').hidden = !parent;
  $('branch-info').textContent = !parent ? '' : enUI() ? `Forked from ${parent.slice(0, 8)}. Both conversations share the same workspace, with independent messages.` : `当前对话是分支，来源为 ${parent.slice(0, 8)}。两边后续消息独立，仍使用同一工作目录。`;
  const label = s.recovering ? tr('等待自动重启') : s.ready ? tr('已连接') : s.running ? tr('连接中') : s.legacyOrLoginProcessRunning ? tr('等待扫码 / 旧版进程') : tr('已停止');
  $('connection').textContent = label; $('connection').className = 'status-pill' + (s.ready ? ' connected' : s.running || s.recovering ? ' warning' : '');
  $('connection-title').textContent = s.ready ? tr('微信桥接正在运行') : s.running ? tr('正在连接微信服务') : s.wechatPaired ? tr('微信已绑定，桥接已停止') : tr('还没有连接微信');
  $('connection-description').textContent = s.ready ? tr('只响应扫码账号本人的私聊消息。') : s.wechatPaired ? tr('现有绑定已保存，启动后可继续原来的对话。') : tr('点击“扫码连接”，用本人微信完成确认。');
  if (s.recovering) {
    $('connection-title').textContent = tr('桥接正在恢复') + ' · ' + tr('第 {n} 次重试').replace('{n}', s.attempt);
    $('connection-description').textContent = tr('下次启动时间') + ' ' + new Date(s.retryAt).toLocaleTimeString(document.documentElement.lang) + tr('。点击“停止桥接”可取消。');
  } else if (s.supervised) {
    $('connection-description').textContent += ' ' + tr('异常退出后自动重启已开启。');
  }
  renderRun();
  $('queue-count').textContent = String(s.pendingMessages || 0);
  renderAccess();
  updateCommands();
  $('thread-title').textContent = state.binding?.title || (s.threadId ? tr('当前 Codex 对话') : tr('下一条消息将新建对话'));
  $('thread-id').textContent = s.threadId || state.binding?.id || tr('未连接对话');
  $('active-workspace').textContent = s.workspace || state.settings.workspace;
  if (state.connectionRevision !== lastConnectionRevision) {
    lastConnectionRevision = state.connectionRevision;
    catalogWorkspace = null;
    sessionItems = [];
    cursor = null;
    if (sessionsLoaded) renderSessions();
    localData = undefined;
    $('account-link').hidden = true;
    $('account-link').removeAttribute('href');
  }
  const context = JSON.stringify([state.settings.workspace,s.running,s.threadId,state.binding?.id,state.language,state.connectionRevision]);
  if (accountContext !== context) { accountContext = context; loadAccount(); }
  const usageContext = JSON.stringify([state.settings.workspace,state.language,state.connectionRevision]);
  if (usageKey !== usageContext) {
    usageKey = usageContext;
    loadUsage();
  }
  if (catalogWorkspace !== state.settings.workspace) loadModels();
  else renderModels();
  if (!dirty) {
    $('workspace').value = state.settings.workspace;
    $('max-run-minutes').value = state.settings.maxRunMinutes;
    $('idle-timeout-minutes').value = state.settings.idleTimeoutMinutes;
  }
  $('workspace').disabled = state.environmentOverrides.workspace;
  $('override-note').hidden = !state.environmentOverrides.workspace;
  $('settings-state').textContent = dirty ? tr('有未保存的修改') : tr('用于下一条任务');
  $('last-refresh').textContent = (enUI() ? 'Updated ' : '更新于 ') + new Date().toLocaleTimeString(document.documentElement.lang);
  $('server-time').textContent = new Date().toLocaleString(document.documentElement.lang);
  if (s.running && s.ready) $('qr-panel').hidden = true;
  renderTasks();
  refreshButtons();
}
let selectedTask = null, taskSnapshot = '', refreshId = 0;
async function refresh() {
  const id = ++refreshId;
  const data = await api('/api/state' + (selectedTask ? '?task=' + selectedTask : ''));
  if (id === refreshId) {
    if (state && state.instance !== data.instance) {
      location.reload();
      return;
    }
    data.clockOffset = (data.serverTime || Date.now()) - Date.now();
    // Drop an unsaved permission selection if a grant was changed or expired elsewhere.
    if (sandboxDirty && ['sandbox', 'expiresAt', 'chatWrite', 'chatAccess', 'workspace', 'permissionUpdatedAt']
      .some(key => state.settings[key] !== data.settings[key])) sandboxDirty = false;
    const changedChat = state?.status.threadId !== data.status.threadId;
    state = data;
    if (sessionsLoaded && changedChat) renderSessions();
    render();
  }
}
async function operation(fn) {
  if (busy) return;
  busy = true; refreshButtons();
  try { await fn(); await refresh(); }
  catch (error) { notice(error.message, true); }
  finally { busy = false; refreshButtons(); }
}
$('start').onclick = () => operation(async () => { await api('/api/start', {}); notice(tr('桥接已启动，正在更新状态。')); });
$('overview-takeover').onclick = $('desktop-toggle').onclick = () => {
  const threadId = state?.status.threadId;
  if (!threadId) return;
  const enabled = !state.desktopEnabled;
  const waitId = state.status.activeRun?.waitId;
  const prompt = waitId ? tr('开启后立即尝试转交本条消息。以后该对话被占用时，微信 30 秒未回复则转交电脑。') + '\n\n' : '';
  if (enabled && !confirm(prompt + tr('仅为以下对话开启电脑端接管？') + '\n' + state.binding.title + '\n' + threadId +
      '\n\n' + tr('该对话被占用时，消息交给持有对话的 Codex 客户端，可能以完全访问权限执行。微信权限、到期时间及模型设置无法限制它。定时任务保持原设置。'))) return;
  operation(async () => {
    await api('/api/desktop', {threadId,enabled,confirm:enabled,waitId});
    notice(enabled ? tr('已为当前对话开启电脑端接管。') : tr('已关闭接管。占用时，回复 1 可继续等待。30 秒未回复只重试一次。'));
  });
};
$('background').onclick = () => {
  const run=state?.status.activeRun;
  const runId=run?.id;
  if (runId) operation(async()=>{
    const result=await api('/api/background',{runId});
    notice(result.number ? '#'+result.number+' · '+tr(run.taskId ? '定时任务已转入后台，当前对话保持不变。' :
      '已转入后台。当前未连接对话，下一条普通消息将新建对话。') : tr('当前任务已结束或暂时不能转入后台。'));
  });
};
$('interrupt').onclick = () => {
  const runId = state?.status.activeRun?.id;
  const delegated = ['desktopQueued','desktopRunning'].includes(state?.status.activeRun?.stage);
  interruptRun(runId,delegated);
};
$('restart').onclick = () => operation(async () => {
  notice(tr('正在重启桥接，请稍候。'));
  try {
    const result = await api('/api/restart', {});
    notice(tr(result.ready ? '桥接已重启，微信已连接。' :
      result.recovering ? '桥接正在恢复，请稍后再试。' : '已请求启动，正在等待微信连接。'));
  } catch (error) {
    await refresh().catch(() => {});
    throw error;
  }
});
$('stop').onclick = () => operation(async () => { await api('/api/stop', {}); notice(tr('已请求停止桥接，扫码绑定和当前会话会保留。')); });
$('login').onclick = () => operation(async () => {
  const result = await api('/api/login', {});
  if (result.loginUrl) {
    $('qr').src = '/api/qr?t=' + Date.now(); $('login-link').href = result.loginUrl; $('qr-panel').hidden = false;
    notice(tr('请扫描下方二维码并在微信确认；如需配对码，打开登录页面填写。'));
  } else notice(tr('微信桥接已在运行，无需重复扫码。'));
});
$('new-thread').onclick = () => operation(async () => { await api('/api/new', {}); notice(tr('已解除会话绑定。下一条微信消息会新建对话，旧对话仍保留。')); });
$('settings-form').oninput = event => {
  if (event.target.id === 'access-minutes') return;
  if (['model', 'effort'].includes(event.target.id)) editModels();
  if (event.target.name === 'sandbox') sandboxDirty = event.target.value !== accessMode(state.settings);
  dirty = true;
  $('settings-state').textContent = tr('有未保存的修改');
};
$('settings-form').onsubmit = event => {
  event.preventDefault();
  operation(async () => {
    const result = await api('/api/settings', { workspace: $('workspace').value.trim(), ...modelDraft,
      maxRunMinutes: $('max-run-minutes').valueAsNumber, idleTimeoutMinutes: $('idle-timeout-minutes').valueAsNumber,
      ...(sandboxDirty ? { sandbox: document.querySelector('input[name="sandbox"]:checked').value } : {}) });
    modelDraft = null;
    dirty = sandboxDirty = false;
    notice(result.newConversation ? tr('设置已保存，目录已切换。下一条微信消息会新建对话。') : tr('设置已保存，将从下一条任务开始使用。'));
  });
};
let sessionsLoaded = false;
$('language').onchange = () => operation(async () => {
  try { await api('/api/language', { language: $('language').value }); }
  catch (error) { $('language').value = state.language; throw error; }
});
function renderSessions() {
  sessionsLoaded = true;
  $('session-list').replaceChildren();
  if (!sessionItems.length) { const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = tr('没有找到匹配的未归档对话。'); $('session-list').append(empty); }
  for (const item of sessionItems) {
    const row = document.createElement('div'); row.className = 'session' + (item.id === state?.status.threadId ? ' active' : '');
    const info = document.createElement('div'); info.className = 'session-info';
    const title = document.createElement('div'); title.className = 'session-title'; title.textContent = item.title; title.title = item.title;
    const meta = document.createElement('div'); meta.className = 'session-meta'; meta.textContent = `${item.source} · ${item.modelProvider || '—'} · ${item.id.slice(0, 8)} · ${item.cwd}`;
    info.append(title, meta); const button = document.createElement('button'); button.textContent = item.id === state?.status.threadId ? tr('已连接') : tr('连接');
    button.onclick = () => operation(async () => { await api('/api/switch', { threadId: item.id }); notice(tr('已切换会话。下一条微信消息会继续此对话。')); await refresh(); renderSessions(); });
    row.append(info, button); $('session-list').append(row);
  }
  $('more').hidden = !cursor; refreshButtons();
}
async function loadSessions(next = false) {
  $('refresh-sessions').disabled = true;
  try {
    const params = new URLSearchParams({ search, ...(next && cursor ? { cursor } : {}) });
    const result = await api('/api/sessions?' + params);
    cursor = result.nextCursor; sessionItems = result.items; renderSessions();
  } catch (error) { notice(error.message, true); }
  finally { $('refresh-sessions').disabled = false; }
}
$('search-form').onsubmit = event => { event.preventDefault(); search = $('search').value.trim(); loadSessions(); };
$('refresh-sessions').onclick = () => { search = $('search').value.trim(); loadSessions(); };
$('more').onclick = () => loadSessions(true);
function showTaskForm(open) {
  $('task-form').hidden = !open;
  $('task-add').setAttribute('aria-expanded', String(open));
  $('task-add').textContent = open ? tr('收起') : tr('＋ 新建任务');
  $('task-feedback').hidden = true;
  if (open) $('task-prompt').focus();
}
$('task-add').onclick = () => showTaskForm($('task-form').hidden);
$('task-cancel').onclick = () => showTaskForm(false);
$('task-period').onchange = () => {
  const period = $('task-period').value;
  for (const [field, active] of [['interval', period === '按间隔'], ['lifetime', period === '按间隔'],
    ['date', period === '仅一次'], ['time', period !== '按间隔']]) {
    $(field + '-field').hidden = !active;
    $('task-' + field).disabled = !active;
    $('task-' + field).required = active;
  }
};
$('task-period').onchange();
function taskOperation(command, added = false) {
  return operation(async () => {
    const feedback = $('task-feedback');
    try {
      const result = await api('/api/tasks', { command });
      if (added) { $('task-prompt').value = ''; $('task-lifetime').value = '12'; showTaskForm(false); }
      feedback.className = '';
      feedback.textContent = result.message.split('\n')[0];
      clearTimeout(taskOperation.timer);
      taskOperation.timer = setTimeout(() => { feedback.hidden = true; }, 5000);
    } catch (err) {
      clearTimeout(taskOperation.timer);
      feedback.className = 'error'; feedback.textContent = err.message;
    }
    feedback.hidden = false;
  });
}
$('task-form').onsubmit = event => {
  event.preventDefault();
  const period = $('task-period').value;
  const when = period === '按间隔' ? '每' + $('task-interval').value + '分钟' :
    (period === '仅一次' ? $('task-date').value : period) + ' ' + $('task-time').value;
  const lifetime = period === '按间隔' ? '--for ' + $('task-lifetime').value + 'h ' : '';
  taskOperation('/task ' + lifetime + when + ' ' + $('task-prompt').value.trim(), true);
};
function taskElement(parent, type, cls, text) {
  const el = document.createElement(type);
  el.className = cls; el.textContent = text; parent.append(el);
  return el;
}
function runLabel(entry) {
  const status = { running: tr('执行中'), success: tr('执行完成'), failed: tr('执行失败'), interrupted: tr('执行中断') };
  const delivery = { sent: tr('微信已受理'), sending: tr('推送中'), unknown: tr('推送未确认'), none: '' };
  return [entry.at, entry.manual ? tr('手动') : tr('定时'), entry.access && accessLabel(entry.access), status[entry.status], delivery[entry.delivery]].filter(Boolean).join(' · ');
}
function renderTasks() {
  const tasks = state.tasks || [];
  const s = state.status;
  $('task-count').textContent = tasks.length || '';
  $('task-note').textContent = !s.wechatPaired ? tr('请先扫码绑定微信。') :
    (s.running ? tr('北京时间 · 到点后在独立会话中执行，结果发至本人微信。') : tr('桥接已停止。启动后未到期的任务最多补跑一次。'));
  $('task-scope').textContent = tr('使用当前目录 ') + (s.workspace || state.settings.workspace) + ' · ' +
    tr('执行时继承权限，当前为') + accessLabel(accessMode(state.settings)) + tr(' · 每次调用 Codex 可能产生费用。');
  const snapshot = JSON.stringify([state.language, selectedTask, tasks]);
  if (taskSnapshot === snapshot) return;
  taskSnapshot = snapshot;
  const list = $('task-list');
  list.replaceChildren();
  if (!tasks.length) taskElement(list, 'p', 'empty', tr('暂无定时任务。也可以在微信发送「/task 每天 08:00 检查项目状态」。'));
  for (const task of tasks) {
    const row = taskElement(list, 'article', 'task-row', '');
    const head = taskElement(row, 'div', 'task-heading', '');
    const info = taskElement(head, 'div', 'task-info', '');
    const running = task.history[0]?.status === 'running' || task.history[0]?.delivery === 'sending';
    const label = running ? tr('执行中') : task.expired ? tr('已到期') : task.manual ? tr('等待执行') :
      task.paused ? tr('已暂停') : task.next ? tr('下次 ') + task.next : tr('已结束');
    const deadline = task.expiresAt ? tr(' · 截止 ') + task.expiresAt : '';
    taskElement(info, 'p', 'task-date', '#' + task.id + ' · ' + task.label + ' · ' + label + deadline);
    taskElement(info, 'strong', 'task-title', task.prompt);
    taskElement(info, 'p', 'task-path', task.workspace + ' · ' + tr('执行时继承权限，当前为') + accessLabel(task.access));
    if (task.history.length) taskElement(info, 'p', 'task-latest', runLabel(task.history[0]));
    const buttons = taskElement(head, 'div', 'actions', '');
    const action = (op, text) => {
      const btn = taskElement(buttons, 'button', 'small ' + op, text);
      btn.dataset.taskOp = op;
      btn.onclick = () => {
        if (op === 'delete' && !confirm(tr('删除任务 #') + task.id + tr(' 及其执行记录？'))) return;
        taskOperation('/' + op + ' ' + task.id);
      };
    };
    if (task.history.length) {
      const btn = taskElement(buttons, 'button', 'small', selectedTask === task.id ? tr('收起记录') : tr('执行记录'));
      btn.onclick = () => operation(async () => { selectedTask = selectedTask === task.id ? null : task.id; });
    }
    if (!task.expired) action('run', tr('立即执行'));
    if (task.next || task.paused) action(task.paused ? 'resume' : 'pause', task.paused ? tr('恢复') : tr('暂停'));
    action('delete', tr('删除'));
    if (selectedTask === task.id) {
      const log = taskElement(row, 'div', 'task-log', '');
      for (const entry of task.history) {
        taskElement(log, 'strong', '', runLabel(entry));
        if (entry.result) taskElement(log, 'pre', '', entry.result);
      }
    }
  }
}
let lastConnectionRevision, accountContext, accountData, accountRequest = 0, accountBusy = false, checking = false;
const acText = (zh,en) => enUI() ? en : zh;
function refreshAccountButtons() {
  const locked = busy || accountBusy || checking || !state || state.status.taskRunning || state.status.pendingMessages > 0;
  $('account-refresh').disabled = !state || checking || accountBusy || busy;
  $('account-test').disabled = locked || !accountData?.cli || !!accountData.issue;
  for (const id of ['account-login','account-apply','account-reset']) $(id).disabled = locked;
  $('account-edit').disabled = checking || accountBusy || !state;
  $('account-login').disabled = locked || !accountData?.cli;
}
function accountFeedback(message = '',error = false) {
  const p = $('account-feedback');
  p.hidden = !message;
  p.textContent = message;
  p.className = error ? 'error' : '';
}
function renderQuotaSource() {
  const source = $('usage-content').dataset.source;
  $('account-quota').textContent = !source ? acText('用量检测中','Checking usage') :
    source === 'unavailable' ? acText('用量暂不可用','Usage unavailable') :
    ['snapshot','widget','relay-cache'].includes(source) ? acText('用量来自历史记录','Historical usage') :
    acText('已获取用量','Usage available');
}
function renderAccount(data) {
  const t = acText;
  const auth = { environment:t('环境变量','Environment variable'),helper:t('认证命令','Auth helper'),apiKey:'API key',
    chatgpt:'ChatGPT',managed:t('服务商管理','Provider managed') };
  const status = { present:t('已检测到凭据','Credential detected'),missing:t('缺少凭据','Missing credential'),
    configured:t('已配置，尚未验证','Configured, unverified'),unknown:t('无法确认','Unverified') };
  const advice = {
    'account-env-missing':t('桥接进程未获得中转环境变量。请在启动环境中配置后，完全退出管理页和桥接再启动。','Relay variable missing. Set it in the launch environment and restart the dashboard and bridge.'),
    'account-missing':t('CLI 未登录。若桌面端已登录，请选择它使用的配置目录，或在此登录官方账号。','The CLI is signed out. Choose the directory used by the desktop app or sign in here.'),
    'desktop-confirm-required': '请核对当前对话，重新确认接管设置。',
  'desktop-binding-changed': '对话目录或服务商已变化，请重新连接后再试。',
  'desktop-queue-unavailable': '当前 CLI 不支持原生队列或对话不可用，请更新 Codex 后重试。',
  'bridge-recovering': '桥接正在恢复，请稍后再试。',
  'account-unavailable':t('无法读取 CLI 配置。请检查安装和目录，或使用“修复配置”恢复默认值。','Cannot read CLI configuration. Check installation and directory or use Repair settings.'),
    'provider-mismatch':t('当前会话与服务商不一致，已暂停向模型发送消息。请选择原服务商或新建会话。','Provider mismatch. Sending is paused. Choose the original provider or start a new chat.'),
  };
  $('account-home').textContent = data.home || '—';
  $('provider-now').textContent = data.provider || '—';
  $('provider-chat').textContent = t('当前会话 · ','Chat · ') + (data.threadProvider || '—');
  $('account-method').textContent = auth[data.method] || '—';
  $('account-credential').textContent = status[data.credential] || '—';
  $('account-cli').textContent = data.cli ? t('CLI 可用','CLI ready') : t('CLI 不可用','CLI unavailable');
  $('account-gui').textContent = data.gui ? t('检测到桌面安装痕迹','Desktop files detected') : t('未检测到桌面安装','Desktop not detected');
  $('account-result').textContent = t('未测试','Not tested');
  $('account-advice').className = data.issue ? 'warning' : '';
  $('account-advice').textContent = advice[data.issue] || (data.official ? t('官方服务','Official service') : t('自定义服务','Custom service')) +
    t(' · 仅检查本机配置，可手动测试模型连接。',' · Local configuration checked. Test the model separately.');
  $('account-dir').value = data.selectedHome || '';
  $('account-homes').replaceChildren(...(data.homes || []).map(path=>new Option(path,path)));
  const select = $('account-provider');
  select.replaceChildren(new Option(t('跟随 CLI 默认值','CLI default'),''),
    ...[...new Set([...(data.providers || []),data.selectedProvider].filter(Boolean))].map(id=>new Option(id,id)));
  select.value = data.selectedProvider || '';
  select.disabled = false;
}
async function loadAccount() {
  const id = ++accountRequest;
  checking = true;
  refreshAccountButtons();
  $('account-advice').textContent = acText('正在检查配置…','Checking configuration…');
  try {
    const data = await api('/api/account');
    if (id !== accountRequest) return;
    accountData = data;
    renderAccount(data);
  } catch {
    if (id !== accountRequest) return;
    accountData = null;
    renderAccount({ issue:'account-unavailable' });
  } finally {
    if (id === accountRequest) { checking = false; refreshAccountButtons(); }
  }
}
async function accountAction(action) {
  if (accountBusy) return;
  accountBusy = true;
  accountFeedback();
  refreshAccountButtons();
  try { await action(); }
  catch (error) { accountFeedback(error.message,true); }
  finally { accountBusy = false; refreshAccountButtons(); }
}
$('account-refresh').onclick = () => {
  accountFeedback();
  $('account-link').hidden = true;
  loadAccount();
  loadUsage();
  loadModels();
};
$('account-edit').onclick = () => {
  const form = $('account-form');
  form.hidden = !form.hidden;
  $('account-edit').setAttribute('aria-expanded',String(!form.hidden));
};
$('account-dir').oninput = () => {
  const changed = $('account-dir').value.trim() !== (accountData?.selectedHome || '');
  $('account-provider').disabled = changed;
  $('account-provider').value = changed ? '' : accountData?.selectedProvider || '';
};
function applyConnection(reset) {
  const home = reset ? reset.home : $('account-dir').value.trim();
  const provider = reset ? '' : $('account-provider').value;
  const t = acText;
  const explanation = reset ? t('建议恢复到以下 CLI 配置','Suggested CLI configuration') + '\n' +
    reset.path + ' · ' + reset.provider + '\n' + (['present','configured'].includes(reset.credential) ?
    t('已发现认证配置，尚未验证连接。','Authentication configured, connection unverified.') :
    t('仍需登录或补齐凭据。','Sign-in or credential setup is still required.')) :
    [home || t('默认目录','Default directory'),provider || t('默认服务商','Default provider')].join(' · ');
  if (!confirm(explanation + '\n' + t('新会话及定时任务将使用这套配置。更换目录或服务商不匹配时会解除当前绑定，旧对话保留。继续吗？',
    'New chats and schedules will use these settings. A directory change or provider mismatch detaches the chat without deleting it. Continue?'))) return;
  return accountAction(async () => {
    const result = await api('/api/connection',{ home,provider,expectedProvider:reset?.provider,confirm:true });
    $('account-form').hidden = true;
    $('account-edit').setAttribute('aria-expanded','false');
    $('account-link').hidden = true;
    accountContext = usageKey = catalogWorkspace = null;
    await refresh();
    accountFeedback(result.detached ? t('已应用。旧会话已保留，下一条消息将新建会话。','Applied. The old chat is preserved. The next message starts a new chat.') :
      t('已应用，正在重新检测。','Applied. Checking again.'));
  });
}
$('account-form').onsubmit = event => { event.preventDefault(); applyConnection(false); };
$('account-reset').onclick = async () => {
  let candidate;
  await accountAction(async () => {
    accountFeedback(acText('正在检查默认目录和现有认证方式…','Checking default directories and authentication…'));
    candidate = await api('/api/repair',{});
    accountFeedback();
  });
  if (candidate) applyConnection(candidate);
};
$('account-test').onclick = () => {
  if (!confirm(acText('向当前服务商发送一次临时只读测试请求？可能消耗少量额度。','Send a read-only test to the selected provider? Usage charges may apply.'))) return;
  accountAction(async () => {
    $('account-result').textContent = acText('测试中…','Testing…');
    try {
      const result = await api('/api/model-test',{confirm:true});
      $('account-result').textContent = result.ok ? acText('连接成功','Connected') : acText('测试失败','Failed');
      if (!result.ok) accountFeedback(acText('请查看日志 · ','Check logs · ') + result.code,true);
    } catch (error) { $('account-result').textContent = acText('无法确认','Unverified'); throw error; }
  });
};
$('account-login').onclick = () => {
  if (!confirm(acText('在当前配置目录启动官方登录？此操作可能更换同一目录中其他客户端的登录账号，不会切换服务商。',
    'Sign in to ChatGPT for this directory? This may change the account for other clients sharing it. The provider remains unchanged.'))) return;
  accountAction(async () => {
    const link = $('account-link');
    link.hidden = true;
    const data = await api('/api/official-login',{confirm:true});
    link.href = data.url;
    link.hidden = false;
    accountFeedback(acText('请在 5 分钟内点击登录链接，完成后重新检测。使用官方服务时请选择 openai。','Follow the link within 5 minutes, then recheck. Choose openai to use the official provider.'));
  });
};

let logData = { rows:[], days:[] }, filteredLogs = [], logPaused = false, logBusy = false, logLimit = 150;
function logDetails(row) {
  const names = enUI() ? ['Queue','First item','Run','Delivery','Total','Idle','Limit'] :
    ['排队','首个输出项','执行','发送','总计','无进展','时限'];
  const fields = ['queueMs','firstMs','runMs','deliveryMs','totalMs','idleMs','limitMs'];
  const details = [row.taskId && '#' + row.taskId, row.tool, row.code];
  if (row.part) details.push((enUI() ? 'Part ' : '分段 ') + row.part + '/' + row.parts);
  if (row.ret!=null) details.push('ret=' + row.ret);
  if (row.errcode!=null) details.push('errcode=' + row.errcode);
  if (row.service) details.unshift(row.service === 'bridge' ? tr('桥接服务') : tr('管理网页'));
  if (row.pid) details.push('PID ' + row.pid);
  if (row.signal) details.push(row.signal);
  if (row.attempt) details.push(tr('第 {n} 次重试').replace('{n}', row.attempt));
  if (row.retryMs) details.push((enUI() ? 'Delay ' : '等待 ') + row.retryMs/1000 + 's');
  if (row.exitCode != null) details.push((enUI() ? 'Exit ' : '退出码 ') + row.exitCode);
  fields.forEach((key,i) => {
    const ms = row[key];
    if (ms != null) details.push(names[i] + ' ' + (ms < 1000 ? ms + 'ms' : (ms/1000).toFixed(2) + 's'));
  });
  return details.filter(Boolean).join(' · ');
}
function renderLogs() {
  const list = $('log-list');
  const query = $('log-search').value.trim().toLowerCase();
  const level = $('log-level').value;
  const label = row => logData.labels[row.event][enUI() ? 1 : 0];
  filteredLogs = logData.rows.filter(row => (!level || row.level === level) && (!query ||
    [row.trace, row.level, row.event, label(row), logDetails(row)].join(' ').toLowerCase().includes(query)));
  const timeline = /^[a-f0-9]{12}$/.test(query);
  if (!timeline) filteredLogs.reverse();
  $('log-export').disabled = !filteredLogs.length;
  $('log-more').hidden = filteredLogs.length <= logLimit;
  $('log-pause').textContent = tr(logPaused ? '继续刷新' : '暂停刷新');
  $('log-pause').setAttribute('aria-pressed',String(logPaused));
  $('log-info').textContent = [logData.day, (enUI() ? 'Events ' : '记录 ') + filteredLogs.length + ' / ' + logData.rows.length,
    timeline ? (enUI() ? 'Timeline ↑' : '时间线 ↑') : (enUI() ? 'Newest first ↓' : '最新在前 ↓'),
    logPaused ? tr('已暂停') : (enUI() ? 'Live' : '实时更新')].filter(Boolean).join(' · ');
  const fragment = document.createDocumentFragment();
  if (!filteredLogs.length) taskElement(fragment,'p','empty',tr('没有匹配记录'));
  for (const row of filteredLogs.slice(0,logLimit)) {
    const line = taskElement(fragment,'div','log-line','');
    taskElement(line,'time','',new Date(row.at + 28800000).toISOString().slice(11,23));
    taskElement(line,'strong','severity ' + row.level,row.level);
    const info = taskElement(line,'div','log-event',label(row));
    taskElement(info,'span','',logDetails(row));
    if (row.trace) {
      const trace = taskElement(line,'button','trace',row.trace);
      trace.onclick = () => {
        $('log-search').value = row.trace;
        $('log-level').value = '';
        filterLogs();
      };
    }
  }
  list.replaceChildren(fragment);
}
function filterLogs() {
  logLimit = 150;
  renderLogs();
  $('log-list').scrollTop = 0;
}
async function refreshLogs(force = false) {
  if (!force && (logBusy || logPaused || document.hidden)) return;
  const requested = $('log-day').value;
  const params = new URLSearchParams({ day:requested, revision:logData.revision || '' });
  logBusy = true;
  try {
    const data = await api('/api/logs?' + params);
    if (requested !== $('log-day').value || (!force && logPaused)) return;
    if (data.days.join() !== logData.days.join()) {
      const menu = $('log-day');
      while (menu.length > 1) menu.remove(1);
      for (const date of data.days) menu.add(new Option(date,date));
      menu.value = data.days.includes(requested) ? requested : '';
    }
    if (data.rows || $('log-info').dataset.failed) {
      if (data.rows) logData = data;
      delete $('log-info').dataset.failed;
      renderLogs();
    }
  } catch {
    $('log-info').dataset.failed = '1';
    $('log-info').textContent = enUI() ? 'Log refresh failed. Check local storage.' : '日志刷新失败，请检查本机存储。';
  } finally { logBusy = false; }
}
$('log-day').onchange = () => { $('log-list').scrollTop = 0; refreshLogs(true); };
$('log-level').onchange = $('log-search').oninput = filterLogs;
$('log-clear').onclick = () => { $('log-level').value = $('log-search').value = ''; filterLogs(); };
$('log-more').onclick = () => { logLimit += 150; renderLogs(); };
$('log-pause').onclick = () => {
  logPaused = !logPaused;
  renderLogs();
  if (!logPaused) refreshLogs();
};
$('log-export').onclick = () => {
  const blob = new Blob(filteredLogs.map(row => JSON.stringify(row) + '\n'),{ type:'application/x-ndjson' });
  const a = document.createElement('a');
  a.download = 'bridge-' + logData.day + '.jsonl';
  a.href = URL.createObjectURL(blob);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href),10000);
};
refreshLogs();
setInterval(() => refreshLogs(),2500);
refreshButtons();
refresh().catch(() => notice(tr('无法连接本机管理服务，请确认管理页面进程仍在运行。'), true));
function refreshLive() {
  if (!busy) refresh().catch(() => notice(tr('状态刷新失败，正在等待本机服务恢复。'), true));
}
if ('EventSource' in window) {
  const changes = new EventSource('/api/permission-events');
  changes.onmessage = refreshLive;
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshLive(); });
window.addEventListener('focus', refreshLive);
setInterval(() => { renderAccess(); renderRun(); }, 1000);
setInterval(refreshLive, 2500);
