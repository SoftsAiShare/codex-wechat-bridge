import { relayUsage, withHistory } from './meter.mjs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { translate } from './language.mjs';

const day = 86400000;
const positive = n => Number.isSafeInteger(n) && n > 0;
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const safeLabel = s => typeof s === 'string' && /^[\w .-]{1,48}$/.test(s) ? s : '';

function windows(bucket, name = '') {
  return ['primary', 'secondary'].flatMap(key => {
    const w = bucket?.[key];
    const used = w?.usedPercent ?? w?.used_percent;
    if (!Number.isFinite(used) || used < 0) return [];
    const minutes = w.windowDurationMins ?? w.window_minutes;
    const reset = w.resetsAt ?? w.resets_at;
    return [{ name, key, used, minutes: positive(minutes) ? minutes : null,
      reset: positive(reset) && reset < 253402300800 ? reset * 1000 : null }];
  });
}

export function liveUsage(limits, tokens, now) {
  const main = limits?.rateLimits;
  const buckets = new Map(Object.entries(limits?.rateLimitsByLimitId || {}));
  if (main) buckets.set(main.limitId || 'codex', main);
  const rows = [...buckets].flatMap(([id, bucket]) =>
    windows(bucket, id === 'codex' ? '' : safeLabel(bucket?.limitName) || safeLabel(id)));
  const credits = main?.credits;
  const balance = typeof credits?.balance === 'string' && /^\d{1,20}(\.\d{1,12})?$/.test(credits.balance) ? credits.balance : null;
  const lifetime = count(tokens?.summary?.lifetimeTokens);
  const peak = count(tokens?.summary?.peakDailyTokens);
  const unlimited = credits?.unlimited === true;
  const blocked = limits?.ordinaryUsageAllowed === false;
  if (!rows.length && !unlimited && balance === null && lifetime === null && peak === null && !blocked) return null;
  return { source: 'live', at: now, rows, plan: safeLabel(main?.planType), balance, unlimited, blocked, lifetime, peak };
}

// Custom providers can publish rate windows in token_count events even when
// account APIs are unavailable. No text, identifiers or credentials leave here.
async function latestEvent(file, now) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.mtimeMs < now - 7 * day) return null;
    const tail = Buffer.alloc(Math.min(stat.size, 512 * 1024));
    await handle.read(tail, 0, tail.length, stat.size - tail.length);
    const lines = tail.toString().split('\n');
    if (tail.length < stat.size) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
      const at = Date.parse(event.timestamp);
      if (!Number.isFinite(at) || at < now - 7 * day || at > now + 60000) continue;
      const bucket = event.payload.rate_limits;
      if (bucket?.limit_id && bucket.limit_id !== 'codex') continue;
      const rows = windows(bucket).filter(w => w.reset ? w.reset > now : now - at < 3600000);
      if (rows.length) return { source: 'snapshot', at, rows };
    }
  } finally { await handle.close(); }
  return null;
}

async function providerSnapshot(client, provider, home, now) {
  const root = await realpath(join(home, 'sessions'));
  const page = await client.request('thread/list', {
    limit: 12, sortKey: 'updated_at', modelProviders: [provider], archived: false,
  });
  let latest = null;
  for (const thread of (page.data || []).slice(0, 12)) {
    if (thread.modelProvider !== provider || !thread.path || thread.ephemeral) continue;
    try {
      const path = await realpath(thread.path);
      if (!path.startsWith(root + sep) || !/^rollout-[\dT_a-f-]+\.jsonl$/i.test(basename(path)) ||
          !basename(path).includes(thread.id)) continue;
      const event = await latestEvent(path, now);
      if (event && (!latest || event.at > latest.at)) latest = event;
    } catch { /* Missing or rotated session file. */ }
  }
  return latest;
}

export async function readUsage(client, workspace, home = process.env.CODEX_HOME || join(homedir(), '.codex'), { store, refresh = false, background = false } = {}) {
  const request = (method, params) => client.request(method, params).catch(() => null);
  const result = await request('config/read', { cwd: workspace, includeLayers: false });
  const provider = result?.config?.model_provider;
  const custom = provider && provider !== 'openai' && result.config.model_providers?.[provider]?.requires_openai_auth === false;
  if (background && custom) return;
  if (store && custom) {
    const relay = await relayUsage(store, result.config, refresh).catch(() => null);
    if (relay && relay.source !== 'unavailable') return relay;
    if (relay?.failed) return relay;
  }
  // A concurrently signed-in ChatGPT account is not evidence of relay quota.
  if (custom) {
    const account = await request('account/read',{ refreshToken:false });
    if (account?.requiresOpenaiAuth === false && !account.account && !account.userId) {
      const recent = await providerSnapshot(client, provider, home, Date.now()).catch(() => null);
      if (recent) return recent;
    }
    return { source:'unavailable',rows:[],relay:true };
  }
  const [limits, account] = await Promise.all([
    request('account/rateLimits/read', { excludeResetCreditDetails: true }),
    request('account/read', { refreshToken: false }),
  ]);
  const tokens = (limits || account?.account?.type === 'chatgpt') ? await request('account/usage/read', {}) : null;
  const live = liveUsage(limits, tokens, Date.now());
  if (live) {
    const id = limits?.accountId || account?.userId;
    return store && id ? withHistory(live, store, 'cli:' + provider + ':' + id) : live;
  }
  return { source: 'unavailable', rows: [] };
}

const time = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ');
function duration(row, t) {
  const m = row.minutes;
  if (!m) return row.key === 'primary' ? t('主要额度', 'Primary') : t('次要额度', 'Secondary');
  if (m === 10080) return t('每周', 'Weekly');
  if (m % 1440 === 0) return m / 1440 + t(' 天', ' days');
  if (m % 60 === 0) return m / 60 + t(' 小时', ' h');
  return m + t(' 分钟', ' min');
}

function forecastText(row, t) {
  const f = row.forecast;
  if (!f) return row.reset ? t('当前周期样本不足或已过期，暂不预测。', 'Not enough recent samples for this cycle.') : '';
  if (f.mode === 'full') return t('额度已用完。', 'Quota exhausted.');
  if (f.mode === 'flat') return t('近期用量平稳，暂不推算耗尽时间。', 'Usage is flat. No reliable depletion estimate.');
  const speed = t('近 ' + f.window + ' 小时趋势 · 每小时约 ' + f.rate.toFixed(2) + ' 个百分点',
    f.window + ' h trend · ' + f.rate.toFixed(2) + ' percentage points per hour');
  return speed + ' · ' + (f.mode === 'exhaust' ?
    t('预计 ' + time(f.eta) + ' 用完，早于重置。', 'Estimated depletion ' + time(f.eta) + ', before reset.') :
    t('预计重置时已用 ' + f.atReset.toFixed(1) + '%。', 'Projected usage at reset ' + f.atReset.toFixed(1) + '%.'));
}

export function usageView(data, language) {
  const t = translate(language);
  if (data.source === 'unavailable') return { source: data.source, relay: !!data.relay, rows: [], details: [],
    note: data.failed ? t('中继探测失败，暂无可用的历史记录。', 'Relay probe failed. No recent history available.') : t('暂时无法获取用量。请检查 Codex CLI 登录状态和服务商的用量支持。', 'Usage unavailable. Check Codex CLI sign-in and provider support.') };
  const snapshot = data.source === 'snapshot';
  const details = [];
  if (data.plan) details.push(t('套餐 ', 'Plan ') + data.plan);
  if (data.unlimited) details.push(t('积分不限', 'Unlimited credits'));
  else if (data.balance != null) details.push(t('剩余积分 ', 'Credits remaining ') + data.balance);
  if (data.lifetime != null) details.push(t('累计 Token ', 'Lifetime tokens ') + data.lifetime.toLocaleString('en-US'));
  if (data.peak != null) details.push(t('单日最高 Token ', 'Peak daily tokens ') + data.peak.toLocaleString('en-US'));
  if (data.blocked) details.push(t('常规额度暂不可用', 'Ordinary usage unavailable'));
  const rows = data.rows.map(row => ({
    used: row.used, forecast: forecastText(row, t), points: row.points || [], risk: row.forecast?.mode === 'exhaust',
    label: [row.name, duration(row, t)].filter(Boolean).join(' · '),
    amount: t('已用 ', 'Used ') + row.used + '%' + t(' · 剩余 ', ' · Remaining ') +
      Math.max(0, 100 - row.used).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '%',
    reset: row.reset ? t('重置 ', 'Resets ') + time(row.reset) : '',
  }));
  const origins = { snapshot: t('同一服务商的本机快照', 'Local provider snapshot'), live: t('Codex CLI 账号接口', 'Codex CLI account API'),
    widget: t('额度小工具探测记录', 'Quota widget probe'), relay: t('中继响应头', 'Relay response headers'),
    'relay-cache': t('中继探测记录', 'Recent relay probe') };
  const note = (data.failed ? t('探测失败，显示历史记录 · ', 'Probe failed, showing history · ') : '') + origins[data.source] +
    ' · ' + time(data.at) + t('（北京时间）', ' (Beijing time)') +
    (snapshot ? t('。无法核实是否属于当前账号，实际用量可能已变化。', '. Account identity is unverified. Usage may have changed.') : '');
  return { source: data.source, relay: !!data.relay, rows, details, note };
}

export function usageText(data, language) {
  const view = usageView(data, language);
  return [translate(language)('Codex 账号用量', 'Codex account usage'), view.note, ...view.details,
    ...view.rows.flatMap(row => [row.label + ' · ' + row.amount, row.reset, row.forecast])].filter(Boolean).join('\n');
}
