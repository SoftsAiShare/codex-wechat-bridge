import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { translate } from './language.mjs';
import { serviceAction as trayAction } from './manage.mjs';
export { trayAction };

// All native menus receive one localized view, never prompts, tokens, paths or session IDs.
export function trayStatus(status, language = 'zh-CN', override, error) {
  const t = translate(language);
  const mode = override || (status.recovering ? 'recovering' : status.running
    ? status.ready ? 'online' : status.connectionError ? 'reconnecting' : 'connecting'
    : status.legacyOrLoginProcessRunning ? 'login' : status.wechatPaired ? 'stopped' : 'unpaired');
  const pending = Number.isSafeInteger(status.pendingMessages) ? Math.max(0, status.pendingMessages) : 0;
  const busy = status.taskRunning || pending > 0;
  const state = {
    recovering: t('等待自动重启', 'Restart pending'),
    online: t('微信已连接', 'Connected'), connecting: t('正在连接', 'Connecting'),
    reconnecting: t('正在重连', 'Reconnecting'), stopped: t('桥接已停止', 'Stopped'),
    login: t('等待扫码或已有进程', 'Waiting for login'), unpaired: t('微信未绑定', 'Not paired'),
    working: t('正在处理', 'Working'), unavailable: t('状态暂不可用', 'Unavailable'),
  }[mode];
  const until = status.expiresAt && new Date(status.expiresAt + 8 * 3600000).toISOString().slice(11, 16);
  const access = status.chatAccess === 'full' ? t('完全访问至 ', 'Full to ') + until :
    status.chatAccess === 'network' ? t('可写联网至 ', 'Net+write to ') + until :
    status.sandbox !== 'workspace-write' ? t('只读', 'Read-only') :
    until ? t('可写至 ', 'Write to ') + until : status.chatWrite ? t('微信可写', 'Chat write') : t('工作区可写', 'Write');
  const detail = status.running ? [
    status.taskRunning ? t('执行中', 'Busy') : t('空闲', 'Idle'),
    t('消息 ', 'Queue ') + pending,
    access,
  ].join(' · ') : mode === 'working' ? t('请稍候', 'Please wait') : t('打开管理界面', 'Open dashboard');
  return {
    mode, state, detail, title: t('Codex 微信桥接', 'WeChat Bridge'),
    color: mode === 'online' ? 'green' : ['stopped', 'unpaired'].includes(mode) ? 'grey' : 'amber',
    open: t('打开管理界面', 'Open dashboard'), tasks: t('定时任务', 'Scheduled tasks'),
    start: t('启动桥接', 'Start bridge'), stop: t('停止桥接', 'Stop bridge'),
    restart: t('重启桥接', 'Restart bridge'), exit: t('退出程序', 'Quit'),
    hint: t('停止微信桥接和本机管理服务，保留配对与会话', 'Stop the bridge and dashboard. Keep pairing and conversations.'),
    canStart: mode === 'stopped', canStop: !!(status.running || status.recovering) && !busy,
    canExit: !busy && !['login', 'working'].includes(mode),
    error: ({
      busy: t('请等待当前任务或操作完成。', 'Wait for the current task or operation to finish.'),
      login: t('请在管理界面扫码连接微信。', 'Pair WeChat on the dashboard.'),
      open: t('无法打开默认浏览器。', 'Could not open the default browser.'),
      failed: t('操作未完成，请查看管理界面。', 'Operation failed. Check the dashboard.'),
    })[error] || '',
  };
}

function openPage(port, tasks) {
  const url = 'http://127.0.0.1:' + port + (tasks ? '/#tasks' : '/');
  return new Promise((resolve, reject) => {
    const win = process.platform === 'win32';
    const command = win ? join(process.env.SystemRoot, 'System32', 'rundll32.exe') :
      process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open';
    const child = spawn(command, win ? ['url.dll,FileProtocolHandler', url] : [url], { shell: false, detached: true, windowsHide: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

export function attachTray({ root, dashboard, manage, language = async () => 'zh-CN', launch = spawn, open = openPage }) {
  const linux = process.platform === 'linux';
  if (linux && (!process.env.DBUS_SESSION_BUS_ADDRESS || !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY))) return;
  const exe = join(root, process.platform === 'win32' ? 'CodexWeChatTray.exe' :
    linux ? 'ubuntu-tray.py' : 'CodexWeChatTray');
  if (!existsSync(exe)) return;
  let retries = 0;
  function connect() {
    if (!dashboard.server.listening) return;
    const child = launch(linux ? '/usr/bin/python3' : exe, linux ? [exe] : [], { cwd: root, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const input = createInterface({ input: child.stdout });
    let locale = 'zh-CN', status = {}, last;
    const send = (mode, error) => {
      const line = JSON.stringify(trayStatus(mode ? {} : status, locale, mode, error));
      if (child.stdin.writable && (last !== line || error)) child.stdin.write(line + '\n');
      last = line;
    };
    let generation = 0, changing = false;
    async function refresh() {
      if (changing) return;
      const id = ++generation;
      try {
        const [snapshot, preferred] = await Promise.all([manage('status'), language()]);
        if (id === generation) { status = snapshot; locale = preferred; send(); }
      } catch { if (id === generation) send('unavailable'); }
    }
    const timer = setInterval(refresh, 4000);
    const shutdown = () => { clearInterval(timer); child.stdin.end(); };
    dashboard.server.once('close', shutdown);
    child.stdin.on('error', () => {});
    child.on('error', () => console.error('Windows tray unavailable.'));
    child.once('close', () => {
      clearInterval(timer);
      input.close();
      dashboard.server.off('close', shutdown);
      if (dashboard.server.listening && retries++ < 3) setTimeout(connect, 1500).unref();
    });
    input.on('line', async action => {
      if (!dashboard.server.listening) return;
      if (action === 'ready' || action === 'refresh') return refresh();
      if (action === 'open' || action === 'tasks') {
        try { await open(dashboard.port, action === 'tasks'); } catch { send(null, 'open'); }
        return;
      }
      if (changing) return;
      changing = true;
      generation++;
      send('working');
      try {
        await dashboard.change(async () => {
          await trayAction(action, manage);
          if (action === 'exit') dashboard.close();
        });
      } catch (error) {
        const reason = ['bridge-busy', 'dashboard-busy', 'bridge-task-running-wait-before-stop'].includes(error.code)
          ? 'busy' : error.code === 'login-required' ? 'login' : 'failed';
        send(null, reason);
      } finally {
        changing = false;
        if (dashboard.server.listening) await refresh();
      }
    });
  }
  connect();
}
