import { readUsage } from './usage.mjs';
import { modelSettings, readModels } from './models.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { stat } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { BridgeError } from './wechat.mjs';
import { classify, failureDescription } from './diagnostics.mjs';
import { translate } from './language.mjs';

export const THREAD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'unknown'];
const TITLE_LIMIT = 70;
const shanghaiClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

export function wechatForkTitle(title, now = new Date()) {
  const suffix = '_WX' + shanghaiClock.format(now).replace(/\D/g, '');
  const base = title.replace(/\s+/g, ' ').trim().replace(/(?:_WX\d{14})+$/, '').trim() || '未命名对话';
  return Array.from(base).slice(0, TITLE_LIMIT - suffix.length).join('').trimEnd() + suffix;
}

// Metadata/history calls use the supported app-server protocol, not SQLite internals.
export class AppServerClient {
  constructor({ bin = 'codex', cwd, spawnImpl = spawn, timeoutMs = 20000, connection, notify, experimentalApi = false } = {}) {
    this.options = { bin, cwd, spawnImpl, timeoutMs, connection, notify, experimentalApi };
    this.pending = new Map(); this.nextId = 1; this.closed = false;
  }
  async connect() {
    const { bin, cwd, spawnImpl, connection, notify } = this.options;
    const flags = connection?.provider ? ['-c', 'model_provider=' + JSON.stringify(connection.provider)] : [];
    const executable = typeof bin === 'function' ? await bin() : bin;
    if (this.closed) throw new BridgeError('session-server-disconnected');
    this.child = spawnImpl(executable, ['--no-daemon', ...flags, 'app-server', '--stdio'], {
      ...(connection?.home ? { env:{ ...process.env, CODEX_HOME:connection.home } } : {}),
      cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stderr.on('data', () => {});
    this.child.stdin.on('error', () => this.fail('session-server-disconnected'));
    this.child.on('error', () => this.fail('session-server-start-failed'));
    this.child.on('close', () => this.fail('session-server-disconnected'));
    this.lines = createInterface({ input: this.child.stdout });
    this.lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.method) {
        if (message.id === undefined) notify?.(message.method, message.params);
        // Metadata-only clients never approve tools or remote requests.
        if (message.id !== undefined) this.send({ id: message.id, error: { code: -32601, message: 'Unsupported request' } });
        return;
      }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      if (message.error) {
        const error = new BridgeError('session-request-rejected');
        error.methodMissing = message.error.code === -32601;
        pending.reject(error);
      }
      else pending.resolve(message.result);
    });
    await this.request('initialize', { clientInfo: { name: 'codex_wechat_bridge', version: '0.2.0' },
      ...(this.options.experimentalApi ? { capabilities: { experimentalApi: true } } : {}) });
    this.send({ method: 'initialized', params: {} });
    return this;
  }
  send(message) {
    if (this.closed || !this.child?.stdin.writable) throw new BridgeError('session-server-disconnected');
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  request(method, params) {
    if (this.closed) return Promise.reject(new BridgeError('session-server-disconnected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id); reject(new BridgeError('session-request-timeout'));
      }, this.options.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  fail(code) {
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(new BridgeError(code)); }
    this.pending.clear();
  }
  close() {
    this.closed = true;
    this.fail('session-server-closed'); this.lines?.close();
    this.child?.stdin.end(); this.child?.kill();
  }
}

export function sessionSummary(thread) {
  if (!THREAD_ID.test(thread?.id ?? '')) throw new BridgeError('invalid-session-metadata');
  const source = typeof thread.source === 'string' ? thread.source : 'unknown';
  return {
    id: thread.id,
    forkedFromId: THREAD_ID.test(thread.forkedFromId ?? '') ? thread.forkedFromId : null,
    title: Array.from(String(thread.name || thread.preview || '未命名对话').replace(/\s+/g, ' ')).slice(0, TITLE_LIMIT).join(''),
    cwd: thread.cwd,
    source,
    model: typeof thread.model === 'string' ? thread.model : null,
    modelProvider: typeof thread.modelProvider === 'string' ? thread.modelProvider : null,
    reasoningEffort: typeof thread.reasoningEffort === 'string' ? thread.reasoningEffort : null,
    status: thread.status?.type ?? 'unknown',
    canAcceptDirectInput: thread.canAcceptDirectInput !== false,
    updatedAt: thread.updatedAt,
  };
}

export async function existingWorkspace(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new BridgeError('workspace-not-absolute');
  let info;
  try { info = await stat(path); } catch { throw new BridgeError('workspace-not-found'); }
  if (!info.isDirectory()) throw new BridgeError('workspace-not-directory');
  return path;
}

export class SessionCatalog {
  constructor({ bin, workspace, connection, withClient, validateWorkspace = existingWorkspace } = {}) {
    this.bin = bin;
    this.connection = connection;
    this.validateWorkspace = validateWorkspace;
    this.withClient = withClient ?? (async (callback, cwd = workspace, signal, experimentalApi = false) => {
      const client = new AppServerClient({ bin, cwd, connection, experimentalApi });
      const cancel = () => client.close();
      signal?.throwIfAborted();
      signal?.addEventListener('abort',cancel,{ once:true });
      try { await client.connect(); return await callback(client); }
      finally { signal?.removeEventListener('abort',cancel); client.close(); }
    });
  }
  async usage(workspace, options) {
    return this.withClient(client => readUsage(client, workspace, this.connection?.home || undefined, options), workspace);
  }
  async models(workspace) {
    return this.withClient(client => readModels(client, workspace), workspace);
  }
  async list({ cursor = null, search = null } = {}) {
    return this.withClient(async client => {
      const result = await client.request('thread/list', {
        limit: 8, cursor, searchTerm: search, sortKey: 'updated_at',
        sourceKinds: SOURCE_KINDS, modelProviders: [], archived: false,
      });
      if (!Array.isArray(result?.data)) throw new BridgeError('invalid-session-list');
      return { items: result.data.map(sessionSummary), nextCursor: result.nextCursor ?? null };
    });
  }
  async read(id) {
    if (!THREAD_ID.test(id)) throw new BridgeError('invalid-session-id');
    return this.withClient(async client => {
      const result = await client.request('thread/read', { threadId: id, includeTurns: false });
      return sessionSummary(result?.thread);
    });
  }
  // Only call for IDs just created by this bridge. A successful set response
  // alone does not tell us whether the saved name can be read back.
  async tagCreated(id, title, client) {
    if (!THREAD_ID.test(id)) throw new BridgeError('invalid-session-id');
    let expected;
    const apply = async connection => {
      const read = async () => {
        const { thread } = await connection.request('thread/read', { threadId: id, includeTurns: false });
        if (thread?.id !== id || thread.ephemeral) throw new BridgeError('invalid-session-metadata');
        return thread;
      };
      let thread = await read();
      const created = Number.isFinite(thread.createdAt) ? new Date(thread.createdAt * 1000) : new Date();
      expected ??= wechatForkTitle(title || thread.name || thread.preview?.split(/\r?\n/)[0] || '未命名对话', created);
      if (thread.name !== expected) {
        await connection.request('thread/name/set', { threadId: id, name: expected });
        thread = await read();
      }
      if (thread.name !== expected) throw new BridgeError('session-name-unverified');
      return sessionSummary(thread);
    };
    try { return await (client ? apply(client) : this.withClient(apply)); }
    catch {
      // Retry just the metadata operation in a fresh app server. Never retry a fork or turn.
      await delay(200);
      return this.withClient(apply);
    }
  }
  async select(id) {
    const thread = await this.read(id);
    if (thread.id !== id || !thread.canAcceptDirectInput) throw new BridgeError('session-input-not-allowed');
    await this.validateWorkspace(thread.cwd);
    return thread;
  }
  async usable(id) {
    const thread = await this.select(id);
    if (thread.status === 'active') throw new BridgeError('session-busy');
    // Separate app servers can report notLoaded even while the GUI is running.
    // Check durable turn state too; this is conservative, not a cross-process lock.
    const last = await this.turns(id, 1, 'notLoaded');
    if (last.some(turn => turn.status === 'inProgress')) throw new BridgeError('session-busy');
    return thread;
  }
  async fork(binding, { model, reasoningEffort }, signal) {
    const id = binding.id;
    if (!THREAD_ID.test(id)) throw new BridgeError('invalid-session-id');
    return this.withClient(async client => {
      const { thread } = await client.request('thread/read', { threadId: id, includeTurns: false });
      const parent = sessionSummary(thread);
      if (parent.id !== id || !parent.canAcceptDirectInput || parent.cwd !== binding.cwd ||
            parent.modelProvider !== (binding.modelProvider ?? null)) throw new BridgeError('session-input-not-allowed');
      await this.validateWorkspace(parent.cwd);
      // Pin the snapshot even if the desktop starts another turn during the fork.
      const history = await client.request('thread/turns/list', {
        threadId: id, limit: 50, sortDirection: 'desc', itemsView: 'notLoaded',
      });
      const last = history.data?.find(turn => turn.status === 'completed' && turn.id);
      if (!last) throw new BridgeError('session-no-fork-point');
      const effective = modelSettings({ model, reasoningEffort }, parent);
      const result = await client.request('thread/fork', {
        threadId: id, lastTurnId: last.id, excludeTurns: true, ephemeral: false,
        cwd: parent.cwd, sandbox:'read-only', approvalPolicy: 'never',
        model: effective.model, modelProvider: parent.modelProvider,
        ...(effective.reasoningEffort ? { config: { model_reasoning_effort: effective.reasoningEffort } } : {}),
      });
      const branch = sessionSummary(result.thread);
      if (branch.id === id || branch.forkedFromId !== id || result.thread.ephemeral ||
          !branch.canAcceptDirectInput || branch.modelProvider !== parent.modelProvider || relative(parent.cwd, branch.cwd) !== '') {
        throw new BridgeError('session-fork-failed');
      }
      try {
        branch.title = (await this.tagCreated(branch.id, parent.title, client)).title;
      } catch {
        // The fork already exists. Keep it and never repeat the pending turn over a title failure.
        branch.nameSetFailed = true;
        branch.titleBase = parent.title;
      }
      return branch;
    }, binding.cwd, signal);
  }
  async turns(id, limit = 3, itemsView = 'summary') {
    if (!THREAD_ID.test(id)) throw new BridgeError('invalid-session-id');
    return this.withClient(async client => {
      const result = await client.request('thread/turns/list', {
        threadId: id, limit, sortDirection: 'desc', itemsView,
      }).catch(async error => {
        if (!error.methodMissing) throw error;
        const { thread } = await client.request('thread/read',{ threadId:id, includeTurns:true });
        if (thread?.id !== id || !Array.isArray(thread.turns)) throw error;
        return {data:thread.turns.slice(-limit).reverse()};
      });
      if (!Array.isArray(result?.data)) throw new BridgeError('invalid-session-history');
      return result.data;
    });
  }
}

// A separate app-server reading a live rollout may synthesize "interrupted"
// before the writer has persisted a terminal event. Both readers must agree.
export function turnStatus(turn) {
  if (turn.status === 'interrupted' && turn.completedAt == null) return 'unconfirmed';
  return turn.status ?? 'unknown';
}

function historyStatus(turn, language, tracking) {
  const status = turnStatus(turn);
  if (status !== 'unconfirmed' && status !== 'inProgress') return status;
  const t = translate(language);
  const users = turn.items?.filter(item=>item.type==='userMessage') ?? [];
  if (tracking?.clientId && users.length===1 && users[0].clientId===tracking.clientId) {
    const position = tracking.background ? t('后台','Background') : t('前台','Foreground');
    const number = tracking.number ? ' #'+tracking.number : '';
    return position+number+t(' · 正在跟踪电脑端，等待结果',' · Tracking desktop, awaiting result');
  }
  return status==='unconfirmed' ? t('状态未确认，未收到结束记录','Status unconfirmed, no end record') :
    t('执行中','In progress');
}

export function historyText(turns, language, tracking) {
  const en = language === 'en';
  if (!turns.length) return en ? 'No saved messages.' : '当前会话没有已保存的消息。';
  return [...turns].reverse().map(turn => {
    const lines = [`[${historyStatus(turn,language,tracking)}]`];
    if (turn.status === 'failed') lines.push(failureDescription(classify(turn.error?.message),translate(language)));
    for (const item of turn.items ?? []) {
      if (item.type === 'userMessage') {
        const text = (item.content ?? []).filter(x => x.type === 'text').map(x => x.text ?? '').join('\n');
        if (text) lines.push(`${en ? "You · " : "你："}${text.slice(0, 700)}`);
      } else if (item.type === 'agentMessage' && item.text) lines.push(`Codex：${item.text.slice(0, 1200)}`);
    }
    return lines.join('\n');
  }).join('\n\n');
}

export function sessionError(error, language, copies) {
  if (error?.code === 'invalid-session-id') copies?.push('/sessions');
  if (error?.code === 'session-lock-persistent') copies?.push('/sessions');
  if (language === 'en') return ({
    'invalid-session-id': 'Use /sessions to find a valid conversation ID.',
    'session-busy': 'This conversation is busy. Wait for it to finish.',
    'session-lock-persistent': 'The original chat is still locked. This message was not submitted. The foreground is free. Resend after release or use /sessions to switch chats.',
    'session-writer-conflict': 'Conversation locked. The task did not start.',
    'session-wait-timeout': 'The chat is still locked. Your message was not submitted. Release it or enable desktop takeover in the dashboard and resend.',
    'session-wait-cancelled': 'Cancelled this waiting message. The desktop task continues.',
    'session-input-not-allowed': 'This conversation does not accept input.',
    'workspace-not-found': 'Workspace unavailable. Run the bridge on the machine hosting this conversation.',
    'workspace-not-directory': 'The workspace must be a directory.',
    'workspace-not-absolute': 'Enter an absolute workspace path.',
    'session-request-rejected': 'Check the conversation ID, archive status and CODEX_HOME.',
  })[error?.code] ?? 'Cannot load conversations. Check Codex CLI and its local app server.';
  const messages = {
    'invalid-session-id': '会话 ID 格式无效，请提供完整 UUID，或先 /sessions 再 /switch 编号。',
    'session-busy': '目标会话仍在执行任务，请在电脑端完成或停止后再操作。',
    'session-lock-persistent': '原对话仍被占用，本条消息未提交，已释放前台。可在占用解除后重发，或发送 /sessions 切换对话。',
    'session-writer-conflict': '当前对话被占用，本条任务未开始。请稍后重发。',
    'session-wait-timeout': '等待超时，原对话仍被占用，本条消息未提交。请释放对话或在管理页开启电脑端接管后重发。',
    'session-wait-cancelled': '已取消本条排队消息，电脑上的任务不受影响。',
    'session-input-not-allowed': '该对话不接受直接输入，不能绑定。',
    'workspace-not-found': '该会话的工作目录在本机不存在，无法恢复；WSL/远程目录需要在对应环境运行桥接。',
    'workspace-not-directory': '目标工作路径不是目录。',
    'workspace-not-absolute': '工作目录必须是当前系统的绝对路径。',
    'session-request-rejected': '无法读取会话。请检查 ID、是否已归档，以及是否使用相同的 CODEX_HOME。',
  };
  return messages[error?.code] ?? '无法读取本机 Codex 会话，请检查 Codex CLI 与 app-server 接口是否可用。';
}
