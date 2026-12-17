import { launchManaged } from './watchdog.mjs';
import { BridgeError } from './wechat.mjs';

export async function ensureDashboard({ store }) {
  const port = Number(process.env.CODEX_WECHAT_DASHBOARD_PORT || 8788);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new BridgeError('dashboard-port-invalid');
  const url = `http://127.0.0.1:${port}`;
  const ping = async () => {
    try {
      const response = await fetch(url + '/api/ping', { signal: AbortSignal.timeout(1000), redirect: 'error' });
      const data = await response.json();
      return data.application === 'codex-wechat-dashboard';
    } catch { return false; }
  };
  if (await ping()) return { dashboardUrl: url, running: true };
  await launchManaged(store, 'dashboard');
  for (let i = 0; i < 35; i++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    if (await ping()) return { dashboardUrl: url, running: true };
  }
  throw new BridgeError('dashboard-start-failed-check-port');
}
