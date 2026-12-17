import { createInterface } from 'node:readline';
import { readFile, stat } from 'node:fs/promises';
import { join, isAbsolute, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const actions = {
  wechat_status: 'status', wechat_start: 'start', wechat_stop: 'stop',
  wechat_login: 'login', wechat_sessions: 'sessions',
  wechat_dashboard: 'dashboard',
};
export const tools = [
  { name: 'wechat_dashboard', description: '启动或获取本机微信管理页面，返回 dashboardUrl。用户可在页面查看实时状态、扫码、启停、切换会话，并设置工作目录、模型与只读/工作区可写权限。用户要求打开管理页面时调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'wechat_status', description: '查看本机微信桥接后台的连接状态、任务状态和当前会话，不显示微信凭据。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: 'wechat_start', description: '启动已经扫码绑定的微信桥接。保持后台运行，复用现有账号与对话。仅在用户要求启动时调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'wechat_stop', description: '停止本机微信桥接后台。正在执行 Codex 任务时拒绝停止，请等待任务完成。仅在用户要求停止时调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'wechat_login', description: '在电脑上生成微信扫码页面，返回本机登录链接。需要用户扫码确认，成功后后台开始收发微信消息。已连接时保留连接。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'wechat_sessions', description: '列出与桥接使用同一本机 CODEX_HOME 的 GUI/CLI 会话元数据。不要自动将这些数据发送给第三方。',
    inputSchema: { type: 'object', properties: { search: { type: 'string', maxLength: 1000 }, cursor: { type: 'string', maxLength: 1000 } }, additionalProperties: false },
    annotations: { readOnlyHint: true } },
];

async function engineRoot() {
  const dir = process.env.CODEX_WECHAT_STATE_DIR || (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA || homedir(), 'CodexWeChatBridge')
    : join(homedir(), '.local', 'state', 'codex-wechat-bridge'));
  let cfg = {};
  try { cfg = JSON.parse(await readFile(join(dir, 'config.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw new Error('bridge-config-invalid'); }
  const root = process.env.CODEX_WECHAT_ENGINE_ROOT || cfg.engineRoot;
  if (typeof root !== 'string' || !isAbsolute(root)) throw new Error('engine-not-configured-run-npm-run-install-plugin');
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (pkg.name !== 'codex-wechat-bridge') throw new Error('invalid-engine-package');
  await stat(join(root, 'src', 'manage.mjs'));
  return root;
}

export function validateArguments(name, args) {
  if (!actions[name]) throw new Error('unknown-tool');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('invalid-tool-arguments');
  const allowed = name === 'wechat_sessions' ? ['search', 'cursor'] : [];
  for (const [key, value] of Object.entries(args)) {
    if (!allowed.includes(key) || typeof value !== 'string' || value.length > 1000) throw new Error('invalid-tool-arguments');
  }
}

export async function callTool(name, args = {}) {
  validateArguments(name, args);
  const root = await engineRoot();
  const output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'src', 'manage.mjs'), actions[name], JSON.stringify(args)], {
      cwd: root, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let text = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('management-timeout')); }, 35000);
    child.stderr.on('data', () => {});
    child.stdout.on('data', data => {
      text += data;
      if (text.length > 1024 * 1024) { child.kill(); reject(new Error('management-output-limit')); }
    });
    child.once('error', () => { clearTimeout(timer); reject(new Error('management-start-failed')); });
    child.once('close', () => { clearTimeout(timer); resolve(text); });
  });
  let result;
  try { result = JSON.parse(output); } catch { throw new Error('management-response-invalid'); }
  return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(result.error ? { isError: true } : {}) };
}

export async function handle(message, handler = callTool) {
  if (message.id === undefined) return null;
  const response = { jsonrpc: '2.0', id: message.id };
  try {
    if (message.method === 'initialize') response.result = {
      protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18'].includes(message.params?.protocolVersion)
        ? message.params.protocolVersion : '2024-11-05',
      capabilities: { tools: {} }, serverInfo: { name: 'codex-wechat', version: '0.4.0' },
    };
    else if (message.method === 'ping') response.result = {};
    else if (message.method === 'tools/list') response.result = { tools };
    else if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      validateArguments(name, args);
      response.result = await handler(name, args);
    } else response.error = { code: -32601, message: 'Method not found' };
  } catch (error) {
    const code = /^[a-z0-9-]+$/.test(error.message) ? error.message : 'wechat-tool-failed';
    response.result = { isError: true, content: [{ type: 'text', text: code }] };
  }
  return response;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); }
    catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); return; }
    handle(message).then(response => { if (response) process.stdout.write(JSON.stringify(response) + '\n'); });
  });
}
