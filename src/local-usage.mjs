import { homedir } from 'node:os';
import { join } from 'node:path';
import { opendir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';

const hour = 3600000, day = 24 * hour, offset = 8 * hour;
const cache = new Map();
const marker = Buffer.from('"token_count"');

// Cache only counters and timestamps. Read appended complete events on refresh.
async function counters(file, info, now) {
  let entry = cache.get(file);
  if (entry && entry.size === info.size && entry.mtime === info.mtimeMs) return entry.events;
  if (!entry || info.size <= entry.size || info.ino !== entry.ino) entry = { pos: 0, events: [], previous: 0 };
  const events = entry.events.filter(e => e.at >= now - 7 * day);
  let pos = entry.pos, previous = entry.previous, tail = Buffer.alloc(0), skip = false;
  for await (const chunk of createReadStream(file, { start: pos, end: info.size - 1, highWaterMark: 256 * 1024 })) {
    const buf = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    let i = 0, end;
    while ((end = buf.indexOf(10, i)) !== -1) {
      const line = buf.subarray(i, end);
      pos += end - i + 1;
      i = end + 1;
      if (skip) { skip = false; continue; }
      if (!line.includes(marker) || line.length > 256 * 1024) continue;
      let event;
      try { event = JSON.parse(line.toString()); } catch { continue; }
      if (event.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
      const at = Date.parse(event.timestamp);
      const usage = event.payload.info;
      const total = usage?.total_token_usage?.total_tokens;
      if (!Number.isSafeInteger(total) || total < 0 || total === previous) continue;
      // A fork can start with a large inherited total. Charge only the latest call.
      const last = usage.last_token_usage?.total_tokens;
      const delta = total > previous ? total - previous : total;
      const tokens = Number.isSafeInteger(last) && last > 0 ? Math.min(delta, last) : delta;
      previous = total;
      if (tokens && at >= now - 7 * day && at <= now) events.push({ at, total, tokens });
    }
    tail = buf.subarray(i);
    if (tail.length > 256 * 1024) { pos += tail.length; tail = Buffer.alloc(0); skip = true; }
  }
  cache.set(file, { events, previous, pos, ino: info.ino, size: info.size, mtime: info.mtimeMs });
  return events;
}

export async function localUsage(home = process.env.CODEX_HOME || join(homedir(), '.codex'), now = Date.now()) {
  const buckets = (step, count) => Array.from({ length: count }, (_, i) => ({
    at: Math.floor((now + offset) / step) * step - offset - (count - 1 - i) * step, tokens: 0,
  }));
  const hourly = buckets(hour, 24), daily = buckets(day, 7);
  const seen = new Set(), active = new Set();
  let partial = false;
  const dir = await opendir(join(home, 'sessions'), { recursive: true });
  for await (const file of dir) {
    if (!file.isFile() || !/^rollout-.*\.jsonl$/.test(file.name)) continue;
    const path = join(file.parentPath, file.name);
    try {
      const info = await stat(path);
      if (info.mtimeMs < now - 7 * day || !info.size) continue;
      active.add(path);
      for (const e of await counters(path, info, now)) {
        const key = e.at + ':' + e.total;
        if (seen.has(key)) continue;
        seen.add(key);
        const h = hourly[Math.floor((e.at - hourly[0].at) / hour)];
        const d = daily[Math.floor((e.at - daily[0].at) / day)];
        if (h) h.tokens += e.tokens;
        if (d) d.tokens += e.tokens;
      }
    } catch { partial = true; }
  }
  for (const path of cache.keys()) if (!active.has(path)) cache.delete(path);
  return { hourly, daily, partial };
}
