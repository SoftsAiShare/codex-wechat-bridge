import { randomUUID } from 'node:crypto';
import { join, isAbsolute, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { stat, mkdtemp, rmdir } from 'node:fs/promises';
import { AppServerClient, SessionCatalog } from './sessions.mjs';
import { BridgeError } from './wechat.mjs';
import { translate } from './language.mjs';
import { runCodex } from './codex.mjs';

const validId = id => typeof id === 'string' && /^[a-z0-9_][a-z0-9_.-]{0,63}$/i.test(id)
  && !/^(?:sk-|ghp_|mw_|__proto__$|constructor$|prototype$)/i.test(id);
const homeOf = connection => resolve(connection?.home || process.env.CODEX_HOME || join(homedir(), '.codex'));
const exists = path => stat(path).then(s => s.isDirectory() || s.isFile(), () => false);

async function desktopPresent() {
  const home = homedir();
  const paths = process.platform === 'win32'
    ? [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'OpenAI','Codex','bin'),
       process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA,'Microsoft','WindowsApps','Codex.exe')]
    : process.platform === 'darwin' ? ['/Applications/Codex.app',join(home,'Applications/Codex.app')]
    : ['/opt/Codex','/opt/codex','/usr/share/applications/codex.desktop',join(home,'.local/share/applications/codex.desktop')];
  return (await Promise.all(paths.filter(Boolean).map(exists))).some(Boolean);
}

// Project configuration and account/read can contain arbitrary secrets. Only expose
// fixed states and validated provider IDs, never the raw configuration or account.
export function accountSummary(config, auth, binding, env = process.env) {
  const provider = config?.model_provider || 'openai';
  if (!config || !validId(provider)) throw new BridgeError('provider-unavailable');
  const entries = config.model_providers || {};
  const custom = Object.hasOwn(entries,provider) ? entries[provider] : null;
  const providers = [...new Set(['openai',provider,...Object.keys(entries).filter(validId)])];
  const official = provider === 'openai' && !custom?.base_url && !config.openai_base_url && !env.OPENAI_BASE_URL;
  const needsLogin = custom?.requires_openai_auth ?? (provider === 'openai' || auth?.requiresOpenaiAuth);
  const threadProvider = validId(binding?.modelProvider) ? binding.modelProvider : null;
  const mismatch = !!binding?.modelProvider && threadProvider !== provider;
  let method = 'managed', credential = 'unknown';
  if (custom?.env_key) {
    method = 'environment';
    credential = Object.hasOwn(env,custom.env_key) && env[custom.env_key]?.trim() ? 'present' : 'missing';
  } else if (custom?.auth?.command) {
    method = 'helper';
    credential = 'configured';
  } else if (custom?.experimental_bearer_token || custom?.credential_file ||
      custom?.gateway_oauth || custom?.aws || Object.keys(custom?.http_headers || {}).length) {
    credential = 'configured';
  } else if (needsLogin && auth) {
    method = auth.account?.type === 'apiKey' ? 'apiKey' : 'chatgpt';
    credential = auth.account ? 'present' : auth.requiresOpenaiAuth === false ? 'unknown' : 'missing';
  }
  const issue = mismatch ? 'provider-mismatch' : credential === 'missing'
    ? method === 'environment' ? 'account-env-missing' : 'account-missing' : null;
  return { provider, providers, official, threadProvider, mismatch, method, credential, issue };
}

async function inspect(catalog, workspace, binding, signal) {
  return catalog.withClient(async client => {
    const {config} = await client.request('config/read',{ cwd:workspace, includeLayers:false });
    const auth = await client.request('account/read',{ refreshToken:false }).catch(() => null);
    const result = accountSummary(config,auth,binding);
    if (catalog.connection?.provider && result.provider !== catalog.connection.provider)
      throw new BridgeError('provider-unavailable');
    return result;
  }, workspace, signal);
}

export async function accountReport(bridge, connection = bridge.state.connection, catalog = bridge.catalog) {
  const home = homeOf(connection);
  const result = { home, selectedHome:connection?.home || '', selectedProvider:connection?.provider || '',
    homes:[...new Set([home,homeOf(),join(homedir(),'.codex')])], gui:await desktopPresent(),
    threadProvider:validId(bridge.state.binding?.modelProvider) ? bridge.state.binding.modelProvider : null };
  try {
    const details = await inspect(catalog,bridge.currentWorkspace(),bridge.state.binding);
    return { ...result, ...details, cli:true };
  } catch {
    return { ...result, cli:false, providers:['openai'], credential:'unknown', issue:'account-unavailable' };
  }
}

export async function runConnection(bridge, workspace, binding, signal) {
  // Only production catalogs speak the app-server protocol.
  if (!bridge.catalog?.withClient) return {};
  let report;
  try { report = await inspect(bridge.catalog,workspace,binding,signal); }
  catch { throw new BridgeError('account-unavailable'); }
  if (report.issue) throw new BridgeError(report.issue);
  return { codexHome:bridge.state.connection?.home, modelProvider:report.provider };
}

export function accountNotice(code,t,copies) {
  if (code === 'auth') copies?.push('/doctor');
  if (code === 'provider-mismatch') copies?.push('/new');
  switch (code) {
    case 'auth': return t('CLI 认证失败。请发送 /doctor 检查，或在管理页「账号与连接」重新登录或修复中转配置。',
      'CLI authentication failed. Send /doctor or use Account & connection to sign in or repair the relay configuration.');
    case 'account-env-missing': return t('桥接没有读到中转所需的环境变量。请检查启动环境，完全退出桥接和管理页后重新启动。',
      'The relay variable is missing. Check the launch environment and restart both the bridge and dashboard.');
    case 'account-missing': return t('CLI 缺少登录凭据。请在管理页「账号与连接」登录或选择已有配置目录。',
      'CLI credentials are missing. Sign in or choose a configured directory under Account & connection.');
    case 'provider-mismatch': return t('会话与当前服务商不一致，已暂停发送。请选择原服务商，或发送 /new 开始新会话。',
      'Provider mismatch. Select the original provider or send /new to start a separate chat.');
    case 'account-unavailable': case 'provider-unavailable': return t('无法读取 CLI 配置。请检查安装和配置目录，或在管理页修复配置。',
      'Cannot read CLI configuration. Check installation and configuration directory or reset the bridge settings.');
  }
}

async function checkedConnection(input) {
  const { home = '',provider = '' } = input ?? {};
  if (typeof home !== 'string' || home.length > 2048 || (home && (!isAbsolute(home) || /^(\\\\|\/\/)|[\x00-\x1f]/.test(home))) ||
      (provider !== '' && !validId(provider))) throw new BridgeError('account-config-invalid');
  if (home && !(await stat(home).catch(() => null))?.isDirectory()) throw new BridgeError('account-config-invalid');
  return { home:home ? resolve(home) : '', provider };
}

export async function changeConnection(bridge,input) {
  if (input?.confirm !== true) throw new BridgeError('account-confirm-required');
  const connection = await checkedConnection(input);
  const workspace = bridge.currentWorkspace();
  const catalog = new SessionCatalog({ bin:bridge.bin,workspace,connection });
  const report = await accountReport(bridge,connection,catalog);
  if (!report.cli || (connection.provider && connection.provider !== report.provider))
    throw new BridgeError('provider-unavailable');
  if (input.expectedProvider && input.expectedProvider !== report.provider) throw new BridgeError('provider-unavailable');
  const next = { ...bridge.state,connection,connectionRevision:randomUUID(),sessionList:null,desktopThreads:{} };
  const moved = homeOf(bridge.state.connection) !== homeOf(connection);
  const detached = !!next.threadId && (moved || report.mismatch || (!report.threadProvider &&
    connection.provider !== (bridge.state.connection?.provider || '')));
  if (moved) next.previousBindings = [];
  if (detached) {
    next.threadId = null;
    next.binding = null;
    delete next.pendingTitle;
  }
  // Commit binding and home together. Do not write Codex's config or auth store.
  await bridge.save(next);
  Object.assign(bridge.state,next);
  bridge.pendingPermission = null;
  bridge.catalog = catalog;
  bridge.record('connectionChange');
  return { saved:true,detached };
}

export async function testModel(bridge, runner = runCodex) {
  const report = await accountReport(bridge);
  if (report.issue) {
    bridge.record('probeFailure',undefined,{ code:report.issue });
    return { ok:false, code:report.issue };
  }
  const settings = await bridge.getSettings();
  const workspace = await mkdtemp(join(tmpdir(),'bridge-check-'));
  let reason;
  try {
    // Never use a chat, task prompt, workspace files or the owner's permission grant.
    await runner({ workspace, bin:bridge.bin, codexHome:bridge.state.connection?.home,
      modelProvider:report.provider, model:settings.model || undefined, ephemeral:true,
      sandbox:'read-only', text:'Reply only OK. Do not use tools.', timeoutMs:35000, idleTimeoutMs:30000,
      onEvent:(event,data) => { if (event === 'warning' && data?.code !== 'unknown') reason = data?.code; } });
    bridge.record('probeSuccess');
    return { ok:true };
  } catch (error) {
    const code = reason || (['codex-start-failed','codex-idle-timeout','codex-run-timeout'].includes(error?.code)
      ? error.code : 'codex-turn-failed');
    bridge.record('probeFailure',undefined,{ code });
    return { ok:false,code };
  } finally { await rmdir(workspace).catch(() => {}); }
}

export const accountQuery = text => /^\/(account|provider|doctor)$/i.test(text.trim());
export async function accountReply(bridge,command,language,copies) {
  const t = translate(language);
  if (command === '/test') {
    const result = await testModel(bridge);
    return result.ok ? t('模型连接测试成功。','Model connection verified.') :
      accountNotice(result.code,t,copies) || t('模型测试失败，请检查日志。','Model test failed. Check logs.') + ' ' + result.code;
  }
  const data = await accountReport(bridge);
  const lines = [t('服务商','Provider') + ' · ' + (data.provider || '—'),
    t('当前会话','Current chat') + ' · ' + (data.threadProvider || '—')];
  if (command !== '/provider') {
    const state = { present:t('已检测到凭据','Credential detected'), configured:t('已配置，尚未验证','Configured, unverified'),
      missing:t('缺少凭据','Missing credential'), unknown:t('无法确认','Unknown') };
    const methods = { chatgpt:'ChatGPT', apiKey:'API key', helper:t('认证命令','Auth helper'),
      environment:t('环境变量','Environment'), managed:t('服务商管理','Provider managed') };
    lines.push([methods[data.method],state[data.credential]].filter(Boolean).join(' · '));
  }
  if (command === '/doctor') {
    lines.push('CLI · ' + (data.cli ? t('可用','Ready') : t('不可用','Unavailable')),
      'GUI · ' + (data.gui ? t('检测到安装痕迹','Installation detected') : t('未检测到','Not detected')),
      'CODEX_HOME · ' + (data.selectedHome ? t('自选目录','Selected directory') : t('随 CLI','CLI default')));
    if (!data.issue) {
      lines.push(t('发送 /test 测试模型，可能消耗额度。','Send /test to verify the model. Usage charges may apply.'));
      copies?.push('/test');
    }
  }
  if (data.issue) lines.push(accountNotice(data.issue,t,copies));
  return lines.join('\n');
}

// Keep the CLI login server alive while the user completes the official browser flow.
// Only the authenticated loopback dashboard ever receives the authorization URL.
export async function startOfficialLogin({ bin,connection,workspace }, Client = AppServerClient) {
  let timer, closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    client.close();
  };
  const client = new Client({ bin,cwd:workspace,connection:{ ...connection,provider:'openai' },
    notify:method => { if (method === 'account/login/completed') close(); } });
  try {
    await client.connect();
    const {config} = await client.request('config/read',{ cwd:workspace, includeLayers:false });
    if (!accountSummary(config,null,null).official) throw new BridgeError('account-login-failed');
    const response = await client.request('account/login/start',{ type:'chatgpt' });
    const url = new URL(response.authUrl);
    if (closed || response.type !== 'chatgpt' || url.origin !== 'https://auth.openai.com' || url.username || url.password)
      throw new BridgeError('account-login-failed');
    timer = setTimeout(close,300000).unref();
    return { url:url.href, close };
  } catch {
    close();
    throw new BridgeError('account-login-failed');
  }
}

export async function findRepair(bridge) {
  const workspace = bridge.currentWorkspace();
  const homes = [...new Set([homeOf(),join(homedir(),'.codex')])];
  let fallback;
  for (const home of homes) {
    if (!await exists(home)) continue;
    const connection = { home:home === homeOf() ? '' : home,provider:'' };
    const catalog = new SessionCatalog({ bin:bridge.bin,workspace,connection });
    const report = await accountReport(bridge,connection,catalog);
    if (!report.cli) continue;
    const candidate = { home:connection.home,path:home,provider:report.provider,credential:report.credential };
    fallback ??= candidate;
    if (['present','configured'].includes(candidate.credential)) return candidate;
  }
  if (!fallback) throw new BridgeError('account-unavailable');
  return fallback;
}

export async function connectionAction(bridge, action, input) {
  if (action === 'account') return accountReport(bridge);
  if (action === 'repair') return findRepair(bridge);
  if (action === 'connection') return changeConnection(bridge,input);
  if (action !== 'model-test' || input?.confirm !== true) throw new BridgeError('account-confirm-required');
  return testModel(bridge);
}
