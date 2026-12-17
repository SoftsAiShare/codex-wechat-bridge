import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const hour = 3600000;
function formatBalance(value) {
  if (!/^\d{1,20}(\.\d{1,12})?$/.test(String(value))) return null;
  const [whole, fraction] = String(value).split('.');
  const tail = fraction?.replace(/0+$/, '');
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (tail ? '.' + tail : '');
}
const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 32);

export function currentCycle(samples, row, now) {
  if (!(row.reset > now)) return [];
  const start = Math.max(now - 168 * hour, row.reset - (row.minutes || 10080) * 60000 - 120000);
  const points = samples.filter(p => p && p.at >= start && p.at <= now + 1000 && Number.isFinite(p.at) &&
    p.key === row.key && p.name === row.name && p.minutes === row.minutes && Math.abs(p.reset - row.reset) < 120000 &&
    Number.isFinite(p.used) && p.used >= 0 && p.used <= 100).sort((a, b) => a.at - b.at);
  const result = [];
  for (const p of points) {
    if (p.used < result.at(-1)?.used - 3) result.length = 0;
    if (Math.floor(p.at / 1000) === Math.floor(result.at(-1)?.at / 1000)) result.pop();
    result.push({ at: p.at, used: p.used });
  }
  return result;
}

export function predict(points, reset, now) {
  const last = points.at(-1);
  if (!last || now - last.at > hour || !(reset > now)) return null;
  if (last.used >= 100) return { mode: 'full' };
  for (const window of [6, 24, 72, 168]) {
    const rows = points.filter(p => p.at >= now - window * hour);
    if (rows.length < 3 || last.at - rows[0].at < 2 * hour) continue;
    const mean = rows.reduce((n, p) => n + p.at, 0) / rows.length;
    let numerator = 0, denominator = 0;
    for (const p of rows) {
      const x = (p.at - mean) / hour;
      numerator += x * (p.used - last.used);
      denominator += x * x;
    }
    const rate = Math.max(0, numerator / denominator);
    if (rate < 0.02) return { mode: 'flat', window };
    const eta = last.at + (100 - last.used) / rate * hour;
    const atReset = Math.min(100, last.used + rate * (reset - last.at) / hour);
    return { mode: eta <= reset ? 'exhaust' : 'safe', window, rate, eta, atReset };
  }
  return null;
}

export function headerSample(headers, at, key = 'primary') {
  const value = name => {
    const raw = headers.get('x-codex-' + key + '-' + name);
    return raw && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : null;
  };
  const used = value('used-percent');
  const minutes = value('window-minutes');
  const reset = value('reset-at');
  if (used === null || used > 100 || !Number.isSafeInteger(minutes) || minutes < 1 ||
      !Number.isSafeInteger(reset) || reset * 1000 <= at || reset > 253402300799) throw Error('quota-headers-missing');
  return { at, used, minutes, reset: reset * 1000, key, name: '' };
}

// A private, operator-configured destination is required. Never send a key to
// an endpoint chosen by a project, request body, message or redirect.
async function probe(settings, secret, fetchFn) {
  const response = await fetchFn(settings.endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: settings.model, instructions: 'Reply OK.', input: [{ role: 'user', content: [{ type: 'input_text', text: 'ok' }] }],
      max_output_tokens: 16, stream: true, store: false }),
  });
  try {
    if (!response.ok) throw Error('quota-query-failed');
    const at = Date.now();
    const primary = headerSample(response.headers, at);
    let secondary;
    try { secondary = headerSample(response.headers, at, 'secondary'); } catch { /* Optional window. */ }
    const balance = response.headers.get('x-codex-credits-balance');
    return { primary, secondary, balance };
  } finally { await response.body?.cancel().catch(() => {}); }
}

export async function widgetSamples(file) {
  if (!file || !isAbsolute(file)) return [];
  const raw = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
  if (!Array.isArray(raw)) return [];
  return raw.slice(-3000).map(p => ({ at: Date.parse(p?.T), used: p?.U, minutes: p?.W, balance: p?.B,
    reset: Date.parse(p?.R), key: 'primary', name: '' })).filter(p =>
    Number.isFinite(p.at) && Number.isFinite(p.reset) && p.reset > p.at && p.reset < 253402300800000 &&
    Number.isInteger(p.minutes) && p.minutes > 0 && Number.isFinite(p.used) && p.used >= 0 && p.used <= 100);
}

export async function withHistory(data, store, identity, external = [], saved = []) {
  const now = Date.now();
  const name = identity && 'usage-' + digest(identity) + '.json';
  let samples = saved;
  if (name && !samples.length) samples = await store.load(name, []).catch(() => []);
  if (!Array.isArray(samples)) samples = [];
  samples = samples.filter(p => p?.at > now - 8 * 24 * hour && p.at <= now);
  if (name && ['live', 'relay'].includes(data.source)) {
    for (const row of data.rows) {
      if (row.reset && !samples.some(p => p.name === row.name && p.key === row.key &&
        p.reset === row.reset && p.used === row.used && data.at - p.at < 60000)) {
        samples.push({ ...row, at: data.at, ...(data.source === 'relay' && row.key === 'primary' ? { balance: data.balance } : {}) });
      }
    }
    await store.save(name, samples.slice(-6000)).catch(() => {});
  }
  for (const row of data.rows) {
    const points = currentCycle([...external, ...samples, { ...row, at: data.at }], row, now);
    row.forecast = predict(points, row.reset, now);
    // Bound chart size without discarding samples used by regression.
    row.points = points.filter((p, i) => i === 0 || i === points.length - 1 || i % Math.ceil(points.length / 700) === 0);
  }
  return data;
}

export async function relayUsage(store, config, refresh, fetchFn = fetch) {
  const settings = await store.load('usage-relay.json', null);
  if (!settings || settings.provider !== config.model_provider) return null;
  const provider = config.model_providers?.[settings.provider];
  if (!provider?.base_url || provider.requires_openai_auth !== false ||
      settings.endpoint !== provider.base_url.replace(/\/$/, '') + '/responses') return null;
  const url = new URL(settings.endpoint);
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && settings.allowHttp === true))) return null;
  const { keyFile, keyEnv } = settings;
  if (keyFile && (!isAbsolute(keyFile) || !provider.auth?.args?.includes(keyFile))) return null;
  if (!keyFile && (!keyEnv || keyEnv !== provider.env_key)) return null;
  const secret = (keyFile ? await readFile(keyFile, 'utf8') : process.env[keyEnv])?.trim();
  if (!secret || /\s/.test(secret)) return null;
  const identity = 'relay:' + settings.endpoint + ':' + digest(secret);
  const saved = await store.load('usage-' + digest(identity) + '.json', []).catch(() => []);
  const history = await widgetSamples(settings.historyFile).catch(() => []);
  const now = Date.now();
  const own = Array.isArray(saved) ? saved.filter(p => p?.at <= now && p.reset > now && Number.isFinite(p.used)) : [];
  let latest = own.filter(p => p.key === 'primary').at(-1);
  let secondary = own.filter(p => p.key === 'secondary' && p.at === latest?.at).at(-1), balance = latest?.balance;
  let source = 'relay-cache', failed = false;
  if (refresh && (!latest || now - latest.at > 60000)) {
    try {
      const result = await probe(settings, secret, fetchFn);
      latest = result.primary; secondary = result.secondary; balance = result.balance;
      source = 'relay';
    }
    catch { failed = true; }
  }
  const widget = history.filter(p => p.at <= now && p.reset > now).sort((a,b) => a.at - b.at).at(-1);
  if (source !== 'relay' && widget && (!latest || latest.at < widget.at)) {
    source = 'widget'; latest = widget; secondary = null; balance = widget.balance;
  }
  if (!latest || now - latest.at > 24 * hour) return { source: 'unavailable', rows: [], failed, relay: true };
  const { at, used, minutes, reset } = latest;
  const rows = [{ used, minutes, reset, key: 'primary', name: '' }];
  if (secondary && (secondary.minutes !== minutes || secondary.reset !== reset)) {
    rows.push({ key: 'secondary', name: '', minutes: secondary.minutes, reset: secondary.reset, used: secondary.used });
  }
  const data = await withHistory({ source, at, failed, relay: true,
    balance: /^\d{1,20}(\.\d{1,12})?$/.test(String(balance)) ? String(balance) : null, rows }, store, identity, history, own);
  data.balance = formatBalance(data.balance);
  return data;
}
