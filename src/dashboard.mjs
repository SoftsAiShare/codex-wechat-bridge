import { monitorWorker, reportLifecycle } from './watchdog.mjs';
import { Diagnostics, labels } from './diagnostics.mjs';
import { startOfficialLogin } from './account.mjs';
import { localUsage } from './local-usage.mjs';
import { usageView } from './usage.mjs';
import { SessionCatalog } from './sessions.mjs';
import { createServer } from 'node:http';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Store } from './store.mjs';
import { stateDirectory } from './paths.mjs';
import { manage, serviceAction } from './manage.mjs';
import { previewGrant } from './permissions.mjs';
import { inspectCli, checkedBin } from './windows-dependencies.mjs';
import { alwaysDesktop, desktopEnabled } from './handoff.mjs';
import { runtimeSettings } from './settings.mjs';
import { BridgeError } from './wechat.mjs';
import { dashboardTasks } from './tasks.mjs';
import { attachTray } from './windows-tray.mjs';
import { languageOf } from './language.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const assets = join(root, 'web');

export async function createDashboard({ store, port = 8788, manageFn = manage, inspect = inspectCli }) {
  const instance = randomBytes(12).toString('hex');
  const csrf = randomBytes(32).toString('hex');
  let actualPort = port;
  let changing = false;
  let cliMissing = process.env.CODEX_WECHAT_CLI_MISSING === '1';
  let localRead, activeProbe, officialLogin;
  const resolveBin = async () => checkedBin(await manageFn('cli-check'));
  async function compatibility(refresh = false, acknowledge = null) {
    const [status,seen] = await Promise.all([manageFn('status'),
      store.load('cli-notice.json',[]).catch(()=>[])]);
    const report = status.cliBin && !status.cliDiscovery ? await inspect(status.cliBin,refresh) :
      await manageFn('cli-check',{refresh});
    cliMissing = report.code !== 0;
    const features = report.features && {...report.features};
    if (features && status.queueLimited) features.desktop = false;
    const issues = report.code ? ['base-'+report.code] : !features ? ['unknown'] :
      Object.keys(features).filter(key=>!features[key]);
    const key = issues.join(',');
    const read = new Set(Array.isArray(seen) ? seen : []);
    if (key && acknowledge === key) {
      for (const issue of issues) read.add(issue);
      await store.save('cli-notice.json',[...read]);
    }
    return { version:report.version, bin:report.bin, code:report.code, pinned:!!report.pinned, features, issues, key,
      unread:issues.some(issue=>!read.has(issue)) };
  }

  async function usage(refresh) {
    const cfg = await store.load('config.json', {});
    const state = await store.load('state.json', {});
    const workspace = state.workspace || process.env.CODEX_WECHAT_WORKSPACE || cfg.workspace || join(root, 'workspace');
    const catalog = new SessionCatalog({ bin:resolveBin, workspace, connection:state.connection });
    const data = await catalog.usage(workspace, { store, refresh }).catch(() => ({ source: 'unavailable' }));
    return usageView(data, await languageOf(store));
  }
  async function change(operation) {
    if (changing) throw new BridgeError('dashboard-busy');
    changing = true;
    try { return await operation(); } finally { changing = false; }
  }
  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${actualPort}`;
    const url = new URL(req.url, origin);
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (req.headers.host !== `127.0.0.1:${actualPort}` || (req.headers.origin && req.headers.origin !== origin)
      || req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403); res.end(); return; }
    const json = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
    try {
      if (req.method === 'GET' && url.pathname === '/api/ping') return json({ application: 'codex-wechat-dashboard' });
      if (req.method === 'GET' && url.pathname === '/') {
        const html = (await readFile(join(assets, 'index.html'), 'utf8')).replace('__CSRF_TOKEN__', csrf)
          .replace('lang="zh-CN"', 'lang="' + await languageOf(store) + '"');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return;
      }
      if (req.method === 'GET' && ['/app.js', '/i18n.js', '/app.css'].includes(url.pathname)) {
        res.writeHead(200, { 'Content-Type': url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8' });
        res.end(await readFile(join(assets, url.pathname.slice(1)))); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/permission-events') {
        // Notify local tabs on atomic config saves. Send no private data on this stream.
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        res.write(': listening\n\n');
        let watcher, timer;
        try {
          watcher = watch(store.dir, { persistent: false }, (_, file) => {
            if (file && file !== 'config.json') return;
            clearTimeout(timer);
            timer = setTimeout(() => { if (!res.destroyed) res.write('data: refresh\n\n'); }, 60);
          });
          watcher.on('error', () => watcher.close());
        } catch { /* Periodic refresh still works on filesystems without watch support. */ }
        res.once('close', () => { clearTimeout(timer); watcher?.close(); });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        const [status, cfg, state, language] = await Promise.all([
          manageFn('status'), store.load('config.json', {}), store.load('state.json', { queue: [] }), languageOf(store),
        ]);
        const workspace = status.workspace || state.workspace || process.env.CODEX_WECHAT_WORKSPACE || cfg.workspace || join(root, 'workspace');
        const access = status.running
          ? { sandbox: status.sandbox ?? cfg.sandbox ?? 'read-only', chatWrite: !!status.chatWrite, chatAccess: status.chatAccess ?? null, expiresAt: status.expiresAt ?? null }
          : status.wechatPaired && previewGrant(cfg, workspace);
        const lastChange = cfg.permissionHistory?.at(-1);
        const grantedAt = access?.expiresAt && access.expiresAt === cfg.chatGrant?.expiresAt
          ? cfg.chatGrant.grantedAt ?? (lastChange?.expiresAt === access.expiresAt ? lastChange.at : null) : null;
        const settings = { ...runtimeSettings(cfg), ...access, workspace, grantedAt, permissionUpdatedAt: lastChange?.at ?? null };
        const { cliBin, ...visible } = status;
        return json({ status:visible, instance, desktopEnabled:desktopEnabled(state), desktopAlways:alwaysDesktop(state), connectionRevision:state.connectionRevision, serverTime: Date.now(), language, tasks: req.headers['x-csrf-token'] === csrf && status.wechatPaired
          ? dashboardTasks(state.taskBook, Number(url.searchParams.get('task')), language, settings) : [],
          cliMissing, settings,
          binding: state.binding ? { id: state.binding.id, title: state.binding.title, source: state.binding.source,
          model: state.binding.model, reasoningEffort: state.binding.reasoningEffort, forkedFromId: state.binding.forkedFromId || null } : null,
        environmentOverrides: { workspace: Boolean(process.env.CODEX_WECHAT_WORKSPACE) }, changing });
      }
      if (req.method === 'GET' && url.pathname === '/api/compatibility') {
        if (req.headers['x-csrf-token'] !== csrf) return json({error:'forbidden'},403);
        return json(await compatibility());
      }
      if (req.method === 'GET' && ['/api/models', '/api/usage', '/api/local-usage', '/api/logs', '/api/account'].includes(url.pathname)) {
        if (req.headers['x-csrf-token'] !== csrf) return json({ error: 'forbidden' }, 403);
        if (url.pathname === '/api/account') return json(await manageFn('account'));
        if (url.pathname === '/api/logs') {
          const data = await new Diagnostics(store.dir).read(url.searchParams.get('day'),url.searchParams.get('revision'));
          return json({ ...data, labels:data.rows ? labels : undefined });
        }
        if (url.pathname === '/api/usage') return json(await usage(false));
        if (url.pathname === '/api/local-usage') {
          const home = (await store.load('state.json', {})).connection?.home || undefined;
          if (!localRead || localRead.home !== home) {
            const entry = { home, data:localUsage(home).finally(() => { if (localRead === entry) localRead = null; }) };
            localRead = entry;
          }
          return json(await localRead.data);
        }
        const cfg = await store.load('config.json', {});
        const state = await store.load('state.json', {});
        const workspace = state.workspace || process.env.CODEX_WECHAT_WORKSPACE || cfg.workspace || join(root, 'workspace');
        const catalog = new SessionCatalog({ bin:resolveBin, workspace, connection:state.connection });
        try { return json(await catalog.models(workspace)); }
        catch { return json({ error: 'models-unavailable' }, 503); }
      }
      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        return json(await manageFn('sessions', { search: url.searchParams.get('search') || '', cursor: url.searchParams.get('cursor') || '' }));
      }
      if (req.method === 'GET' && url.pathname === '/api/qr') {
        const loginPort = Number(process.env.CODEX_WECHAT_LOGIN_PORT || 8787);
        const response = await fetch(`http://127.0.0.1:${loginPort}/status`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
        if (!response.ok) throw new BridgeError('login-page-not-running');
        res.writeHead(200, { 'Content-Type': 'image/png' }); res.end(await readFile(join(store.dir, 'login-qr.png'))); return;
      }
      if (req.method !== 'POST' || !['/api/compatibility', '/api/start', '/api/stop', '/api/restart', '/api/interrupt', '/api/background', '/api/login', '/api/settings', '/api/desktop', '/api/switch', '/api/new', '/api/tasks', '/api/language', '/api/usage', '/api/connection', '/api/repair', '/api/model-test', '/api/official-login'].includes(url.pathname)) {
        return json({ error: 'not-found' }, 404);
      }
      const supplied = Buffer.from(String(req.headers['x-csrf-token'] || ''));
      const expected = Buffer.from(csrf);
      if (req.headers.origin !== origin || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return json({ error: 'forbidden' }, 403);
      if (changing) return json({ error: 'dashboard-busy' }, 409);
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return json({ error: 'json-required' }, 400);
      let body = ''; req.setEncoding('utf8');
      for await (const data of req) { body += data; if (body.length > 8192) return json({ error: 'request-too-large' }, 413); }
      const input = body ? JSON.parse(body) : {};
      const action = url.pathname.slice(5);
      if (action === 'restart') return json(await change(() => serviceAction('restart',manageFn)));
      if (action === 'compatibility') {
        if (input.refresh === true) return json(await compatibility(true));
        if (!input.seen || typeof input.seen !== 'string') return json({error:'invalid-notice'},400);
        return json(await change(()=>compatibility(false,input.seen)));
      }
      if (action === 'official-login') {
        if (input?.confirm !== true) throw new BridgeError('account-confirm-required');
        return json(await change(async () => {
          const status = await manageFn('status');
          if (status.taskRunning || status.pendingMessages) throw new BridgeError('bridge-task-running-wait-before-settings');
          const cfg = await store.load('config.json',{});
          const state = await store.load('state.json',{});
          const workspace = state.workspace || process.env.CODEX_WECHAT_WORKSPACE || cfg.workspace || join(root,'workspace');
          officialLogin?.close();
          officialLogin = await startOfficialLogin({ bin:resolveBin,
            connection:state.connection, workspace });
          return { url:officialLogin.url };
        }));
      }
      if (['connection','model-test'].includes(action) && input?.confirm !== true)
        throw new BridgeError('account-confirm-required');
      if (action === 'connection') officialLogin?.close();
      if (action === 'usage') {
        activeProbe ??= usage(true).finally(() => { activeProbe = null; });
        return json(await activeProbe);
      }
      if (action === 'language') {
        if (!['zh-CN', 'en'].includes(input?.language)) return json({ error: 'invalid-language' }, 400);
        await change(() => store.save('language.json', input.language));
        return json({ language: input.language });
      }
      if (action === 'settings' && process.env.CODEX_WECHAT_WORKSPACE && input.workspace !== process.env.CODEX_WECHAT_WORKSPACE) throw new BridgeError('workspace-overridden-by-environment');
      return json(await change(() => manageFn(action, input)));
    } catch (error) {
      const code = error instanceof BridgeError ? error.code : 'dashboard-request-failed';
      json({ error: code }, 409);
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  server.once('close',() => officialLogin?.close());
  actualPort = server.address().port;
  return { server, port: actualPort, change, close: () => { server.close(); server.closeAllConnections(); } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  monitorWorker();
  try {
    const store = new Store(stateDirectory()); await store.init();
    const port = Number(process.env.CODEX_WECHAT_DASHBOARD_PORT || 8788);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new BridgeError('dashboard-port-invalid');
    const dashboard = await createDashboard({ store, port });
    dashboard.server.once('close', () => reportLifecycle('stop'));
    attachTray({ root, dashboard, manage, language: () => languageOf(store) });
    reportLifecycle('ready');
    console.log(`Dashboard: http://127.0.0.1:${dashboard.port}`);
  } catch (error) {
    reportLifecycle('failure', error.code);
    console.error(error instanceof BridgeError ? error.code : 'dashboard-start-failed'); process.exitCode = 1;
  }
}
