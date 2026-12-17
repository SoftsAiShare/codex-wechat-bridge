#!/usr/bin/env node
import { dirname, join, resolve } from 'node:path';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { languageOf, translate } from './language.mjs';
import QRCode from 'qrcode';
import { WechatApi, QR_BASE, trustedUrl, BridgeError } from './wechat.mjs';
import { accountReport, connectionAction } from './account.mjs';
import { monitorWorker, reportLifecycle } from './watchdog.mjs';
import { Diagnostics } from './diagnostics.mjs';
import { Store } from './store.mjs';
import { Bridge, emptyState } from './bridge.mjs';
import { SessionCatalog } from './sessions.mjs';
import { stateDirectory } from './paths.mjs';
import { createControl, controlRequest } from './control.mjs';
import { createCliResolver } from './windows-dependencies.mjs';
import { recordPermission } from './permissions.mjs';
import { runtimeSettings, adminOperation } from './settings.mjs';
import { restoreTasks, runDueTask, timeUntilTask } from './tasks.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stateDir = stateDirectory();
const store = new Store(stateDir);
const api = new WechatApi();
const diagnostics = new Diagnostics(stateDir);
const log = message => console.log(`[${new Date().toISOString()}] ${message}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const config = async () => {
  const data = await store.load('config.json', {});
  const workspace = resolve(process.env.CODEX_WECHAT_WORKSPACE || data.workspace || join(root, 'workspace'));
  await mkdir(workspace, { recursive: true });
  const resolver = createCliResolver(data.codexBin);
  return { workspace, bin:resolver.bin, resolver };
};

async function login(autoStart = false) {
  const unlock = await store.lock();
  let server;
  try {
    const qr = await api.beginLogin();
    if (typeof qr.qrcode !== 'string' || !qr.qrcode.trim()) throw new BridgeError('qr-response-invalid');
    trustedUrl(qr.qrcode_img_content);
    const qrPath = join(stateDir, 'login-qr.png');
    await QRCode.toFile(qrPath, qr.qrcode_img_content, { width: 360, margin: 3 });
    let status = 'waiting';
    let verifyCode;
    const nonce = randomUUID();
    const port = Number(process.env.CODEX_WECHAT_LOGIN_PORT || 8787);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new BridgeError('login-port-invalid');
    const origin = `http://127.0.0.1:${port}`;
    server = createServer(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'");
      if (req.headers.host !== `127.0.0.1:${port}`) { res.writeHead(403); res.end(); return; }
      try {
        if (req.method === 'GET' && req.url === '/qr.png') {
          res.setHeader('Content-Type', 'image/png'); res.end(await readFile(qrPath));
        } else if (req.method === 'GET' && req.url === '/status') {
          res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ status }));
        } else if (req.method === 'POST' && req.url === '/verify'
          && req.headers.origin === origin && req.headers['x-login-nonce'] === nonce) {
          let body = '';
          for await (const data of req) { body += data; if (body.length > 100) throw new Error(); }
          const code = JSON.parse(body).code;
          if (typeof code !== 'string' || !/^\d{4,8}$/.test(code)) { res.writeHead(400); res.end(); return; }
          verifyCode = code; res.end('OK');
        } else if (req.method === 'GET' && req.url === '/') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          const t = translate(await languageOf(store));
          res.end(`<!doctype html><meta charset="utf-8"><title>${t('Codex 微信桥接登录', 'Codex WeChat Bridge sign-in')}</title>
<style>body{font:17px system-ui;max-width:560px;margin:40px auto;padding:20px;background:#f6f8fa}main{background:white;padding:28px;border-radius:18px}img{max-width:100%}input,button{font:inherit;padding:8px}#verify{display:none}</style>
<main><h1>${t('Codex 接入微信', 'Pair WeChat with Codex')}</h1><p>${t('用你自己的微信扫描并确认。只有扫码账号本人可以向 Codex 发消息。', 'Scan the QR code with your own WeChat account. Only the paired account can send requests.')}</p><img src="/qr.png" width="360" height="360"><p id="status">${t('等待扫码…', 'Waiting for scan…')}</p>
<form id="verify"><p>${t('按微信提示填写配对码', 'Enter the pairing code from WeChat')}</p><input id="code" inputmode="numeric" autocomplete="off" maxlength="8"><button>${t('提交', 'Submit')}</button></form>
<p>${t('支持文字私聊与连续对话，执行权限在本机管理页面设置。电脑与桥接进程需保持运行。', 'Keep the computer awake and the bridge running. Manage permissions in the dashboard.')}</p></main>
<script>const labels={waiting:'${t('等待扫码…', 'Waiting for scan…')}',scaned:'${t('已扫描，请在微信确认', 'Confirm in WeChat')}',need_verifycode:'${t('需要配对码', 'Pairing code required')}',confirmed:'${t('微信已绑定，桥接正在启动', 'Paired. Starting the bridge')}',expired:'${t('二维码已过期，请重新执行登录命令', 'QR code expired. Start pairing again')}',failed:'${t('登录失败，请查看终端', 'Sign-in failed. Check the local log')}'};
const timer=setInterval(async()=>{try{const s=await fetch('/status').then(r=>r.json());document.getElementById('status').textContent=labels[s.status]||s.status;document.getElementById('verify').style.display=s.status==='need_verifycode'?'block':'none';if(['confirmed','expired','failed'].includes(s.status))clearInterval(timer);}catch{}},1500);
document.getElementById('verify').onsubmit=async e=>{e.preventDefault();await fetch('/verify',{method:'POST',headers:{'Content-Type':'application/json','X-Login-Nonce':'${nonce}'},body:JSON.stringify({code:document.getElementById('code').value})});document.getElementById('code').value='';};</script>`);
        } else { res.writeHead(404); res.end(); }
      } catch { res.writeHead(400); res.end(); }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
    log(`Open ${origin} and scan with WeChat. QR file: ${qrPath}`);
    const expires = Date.now() + 5 * 60000;
    let base = QR_BASE;
    while (Date.now() < expires) {
      let response;
      try { response = await api.pollLogin(qr.qrcode, base, verifyCode); }
      catch (error) {
        if (['wechat-timeout', 'wechat-network'].includes(error.code)) { await sleep(1500); continue; }
        status = 'failed'; throw error;
      }
      status = response.status;
      if (status === 'confirmed') {
        if (![response.bot_token, response.ilink_bot_id, response.ilink_user_id].every(x => typeof x === 'string' && x.trim())) {
          throw new BridgeError('login-credentials-incomplete');
        }
        let baseUrl = trustedUrl(response.baseurl || base).toString();
        if (!baseUrl.endsWith('/')) baseUrl += '/';
        const previous = await store.load('state.json', {});
        const taskBook = restoreTasks(previous, response.ilink_user_id);
        const cfg = await store.load('config.json', {});
        if (cfg.chatGrant) {
          delete cfg.chatGrant;
          recordPermission(cfg, 'pairing');
          await store.save('config.json', cfg);
        }
        await store.saveAuth({ token: response.bot_token, botId: response.ilink_bot_id,
          ownerUserId: response.ilink_user_id, baseUrl });
        await store.save('state.json', { ...emptyState(), taskBook, connection:previous.connection });
        reportLifecycle('paired');
        log('WeChat login confirmed. Credentials stored locally.');
        await sleep(2500);
        break;
      }
      if (['expired', 'verify_code_blocked', 'binded_redirect'].includes(status)) throw new BridgeError(`login-${status}`);
      if (status === 'scaned_but_redirect') {
        if (typeof response.redirect_host !== 'string' || !response.redirect_host) throw new BridgeError('login-redirect-invalid');
        base = trustedUrl(response.redirect_host.includes('://') ? response.redirect_host : `https://${response.redirect_host}/`).toString();
      }
      if (status === 'need_verifycode' && !verifyCode) log('Pairing code required; enter it on the local login page.');
      if (status === 'scaned') verifyCode = undefined;
      await sleep(1000);
    }
    if (status !== 'confirmed') throw new BridgeError('login-expired');
  } finally {
    server?.close();
    await unlock();
  }
  if (autoStart) await start();
}

async function start() {
  const unlock = await store.lock();
  const controller = new AbortController();
  const stop = () => { reportLifecycle('stop'); controller.abort(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  let auth;
  let closeControl, usageTimer, bridge;
  let ready = false;
  let lastPollAt = null;
  let connectionError = null;
  try {
    auth = await store.auth();
    const settings = await config();
    const state = await store.load('state.json', emptyState());
    if (state.taskBook) {
      state.taskBook = restoreTasks(state, auth.ownerUserId);
      await store.save('state.json', state);
    }
    const catalog = new SessionCatalog({ ...settings, connection:state.connection });
    const readUpdates = async signal => {
      try {
        const batch = await api.updates(auth, state.cursor, signal);
        if (connectionError) diagnostics.record('reconnected');
        ready = true; connectionError = null; lastPollAt = new Date().toISOString();
        return batch;
      } catch (error) {
        if (!signal.aborted) {
          ready = false;
          connectionError = error.code || 'wechat-network';
          diagnostics.record('disconnected',{ code:connectionError, trace:bridge.activeRun?.trace });
        }
        throw error;
      }
    };
    bridge = new Bridge({ api, diagnostics, readUpdates, auth, getLanguage: () => languageOf(store), state, ...settings, catalog, store, log, save: value => store.save('state.json', value) });
    await bridge.jobs.recover();
    let poll;
    bridge.jobs.wakePoll=()=>poll?.abort();
    const operate = async (action, input) => {
      if (action === 'cli-check') return settings.resolver.report(input?.refresh === true);
      if (action === 'interrupt') return bridge.interrupt(input?.runId);
      if (action === 'background') {
        const number=bridge.jobs.detach(input?.runId);
        if (number) await bridge.save(state);
        return {number};
      }
      if (action === 'account') return accountReport(bridge);
      if (action === 'desktop' && input?.waitId !== undefined) return bridge.enableDuringWait(input);
      if (['connection','model-test','repair'].includes(action)) return bridge.administer(() => connectionAction(bridge,action,input));
      const result = await bridge.administer(() => adminOperation({ action, input, store, bridge }),undefined,['new','switch'].includes(action));
      if (action === 'tasks') poll?.abort();
      return result;
    };
    closeControl = await createControl({ store, stop, operate, snapshot: async () => ({
      cliBin:settings.resolver.current, cliDiscovery:true, queueLimited:bridge.queueLimitedUntil > Date.now(),
      ready, supervised: !!process.connected, threadId: state.threadId, workspace: bridge.currentWorkspace(),
      lastResumeBlocked: bridge.lastResumeBlocked(),
      controlsVersion: 2, lastPollAt, connectionError, ...await bridge.getSettings(),
      activeRun: bridge.runStatus(), backgroundJobs:bridge.jobs.list(), pendingMessages: state.queue.length,
      taskRunning: Boolean(bridge.jobs.inFlight.size || bridge.activeRun || bridge.scheduledRunning || bridge.adminChange || state.queue.some(item => ['running','waiting','desktop'].includes(item.status))),
    }) });
    await api.notify(auth, true, controller.signal);
    ready = true;
    reportLifecycle('ready');
    diagnostics.record('online');
    // Credential discovery must never prevent pairing, local commands or repair.
    accountReport(bridge).then(report => diagnostics.record(report.issue ? 'accountIssue' : 'accountCheck',
      { code:report.issue })).catch(() => diagnostics.record('accountIssue'));
    log('Bridge online. Owner-only WeChat text messages; sandbox checked per turn.');
    // Collect direct account samples without blocking messages or starting paid turns.
    const sampleUsage = async () => {
      if (controller.signal.aborted) return;
      try { await bridge.catalog.usage(bridge.currentWorkspace(), { store, background: true }); }
      catch { /* A missing quota API must not affect the bridge. */ }
      if (!controller.signal.aborted) usageTimer = setTimeout(sampleUsage, 600000).unref();
    };
    usageTimer = setTimeout(sampleUsage, 15000).unref();
    let failures = 0;
    while (!controller.signal.aborted) {
      await bridge.drain(controller.signal);
      await runDueTask(bridge, controller.signal);
      if (controller.signal.aborted) break;
      if (state.queue.length && !bridge.jobs.resumed) continue;
      // Wake long polling for the next due task or a dashboard change.
      poll = new AbortController();
      const wait = timeUntilTask(bridge);
      const wake = wait < 35000 ? setTimeout(() => poll.abort(), Math.max(500, wait)) : null;
      let batch;
      try {
        batch = await readUpdates(AbortSignal.any([controller.signal, poll.signal]));
        failures = 0;
      } catch (error) {
        if (controller.signal.aborted) break;
        if (poll.signal.aborted) continue;
        if (error.code === 'login-expired') throw error;
        failures++;
        log(`WeChat connection interrupted (${error.code || 'network'}); reconnecting.`);
        await sleep(Math.min(30000, 1000 * 2 ** Math.min(failures, 5)));
        continue;
      } finally { clearTimeout(wake); poll = null; }
      await bridge.ingest(batch,{ background:true });
      if (!(batch.msgs?.length)) await sleep(500);
    }
  } finally {
    if (controller.signal.aborted) diagnostics.record('offline');
    ready = false;
    if (auth) await api.notify(auth, false).catch(() => {});
    clearTimeout(usageTimer);
    controller.abort();
    if (bridge) await Promise.allSettled([...bridge.jobs.inFlight].map(slot=>slot.completion));
    await closeControl?.();
    // A background /sessions lookup may still persist the selected page.
    await bridge?.lookups.get('sessions');
    await bridge?.lookups.get('cached');
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    await unlock();
  }
}

async function doctor() {
  const settings = await config();
  const bin = await settings.bin();
  const cli = spawnSync(bin, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (cli.error || cli.status !== 0) throw new BridgeError('codex-cli-unavailable-set-CODEX_BIN');
  const commands = spawnSync(bin, ['exec', '--help'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  if (commands.status !== 0 || !commands.stdout.includes('--json')) throw new BridgeError('codex-exec-unavailable');
  const loggedIn = await store.load('credentials.json', null);
  const cfg = await store.load('config.json', {});
  const state = await store.load('state.json', {});
  const workspace = state.workspace || settings.workspace;
  const connection = await accountReport({ state, currentWorkspace:()=>workspace,
    catalog:new SessionCatalog({ ...settings,workspace,connection:state.connection }) });
  const owner = cfg.chatGrant && loggedIn ? (await store.auth()).ownerUserId : undefined;
  console.log(JSON.stringify({ node: process.version, codex: cli.stdout.trim(),
    workspace, stateDirectory: stateDir, connection, wechatPaired: Boolean(loggedIn), ...runtimeSettings(cfg, workspace, owner) }, null, 2));
}

async function acknowledgeDelivery() {
  const unlock = await store.lock();
  try {
    const state = await store.load('state.json', emptyState());
    const item = state.queue[0];
    if (item?.status !== 'sending') throw new BridgeError('no-uncertain-delivery');
    // Explicit operator decision: skip the uncertain chunk without repeating model work.
    item.reply.shift(); item.status = 'ready';
    await store.save('state.json', state);
    log('Uncertain outbound chunk skipped. Run start to continue.');
  } finally { await unlock(); }
}

monitorWorker();
await store.init();
try {
  const action = process.argv[2];
  if (action === 'doctor') await doctor();
  else if (action === 'stop') {
    const result = await controlRequest(store, 'stop');
    log(result ? 'Stop requested.' : 'No managed bridge is running.');
  }
  else if (action === 'login') await login(process.argv.includes('--start'));
  else if (action === 'start') await start();
  else if (action === 'ack-delivery') await acknowledgeDelivery();
  else console.log('Commands: doctor | login [--start] | start | stop | ack-delivery');
} catch (error) {
  // Log only codes; fetch and child errors may otherwise contain private payloads.
  const code = error instanceof BridgeError ? error.code : 'local-operation-failed';
  reportLifecycle('failure', error?.code || code);
  diagnostics.record('fatal',{ code:error?.code || code });
  console.error(`Bridge stopped: ${code}`);
  process.exitCode = 1;
}
