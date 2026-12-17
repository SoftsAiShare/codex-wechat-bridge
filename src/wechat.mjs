// iLink wire format adapted from xmanrui/dsh-im (MIT); see THIRD_PARTY_NOTICES.md.
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

export const QR_BASE = 'https://ilinkai.weixin.qq.com/';
// Only callers that know the next action supply commands. Never extract them
// from rendered text, which may include prompts, model output or chat titles.
export function suggest(copies, message, ...commands) {
  copies?.push(...commands);
  return message;
}

export class BridgeError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function trustedUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new BridgeError('invalid-wechat-url'); }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || (url.port && url.port !== '443')
      || url.username || url.password
      || !(host === 'weixin.qq.com' || host.endsWith('.weixin.qq.com')
        || host === 'wechat.com' || host.endsWith('.wechat.com'))) {
    throw new BridgeError('untrusted-wechat-url');
  }
  return url;
}

export function providerError(data) {
  for (const k of ['ret', 'errcode']) {
    if (data?.[k] !== undefined && String(data[k]) !== '0') {
      return String(data[k]) === '-14' ? 'login-expired' : 'wechat-rejected';
    }
  }
  return null;
}

const baseInfo = () => ({ channel_version: '2.4.6', bot_agent: 'CodexWeChatBridge/0.9.4' });
export class WechatApi {
  constructor(fetchImpl = fetch) { this.fetch = fetchImpl; }

  async request(base, endpoint, { token, body, signal, timeout = 15000 } = {}) {
    const url = new URL(endpoint, trustedUrl(base));
    trustedUrl(url);
    const headers = { 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': String((2 << 16) | (4 << 8) | 6) };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) {
      headers.AuthorizationType = 'ilink_bot_token';
      headers.Authorization = `Bearer ${token}`;
      headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString('base64');
    }
    try {
      const timeoutSignal = AbortSignal.timeout(timeout);
      const response = await this.fetch(url, {
        method: body === undefined ? 'GET' : 'POST', headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error', signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
      });
      if (!response.ok) throw new BridgeError(`wechat-http-${response.status}`);
      const result = await response.json();
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new BridgeError('invalid-wechat-response');
      const error = providerError(result);
      if (error) {
        const failure=new BridgeError(error);
        for (const key of ['ret','errcode']) {
          const value=result[key];
          if (Number.isSafeInteger(value) ||
              typeof value==='string' && /^-?\d{1,10}$/.test(value)) failure[key]=Number(value);
        }
        throw failure;
      }
      return result;
    } catch (error) {
      if (signal?.aborted) throw new BridgeError('stopped');
      if (error instanceof BridgeError) throw error;
      throw new BridgeError(error.name === 'TimeoutError' ? 'wechat-timeout' : 'wechat-network');
    }
  }

  beginLogin() {
    return this.request(QR_BASE, 'ilink/bot/get_bot_qrcode?bot_type=3', { body: { local_token_list: [] } });
  }
  pollLogin(qrcode, base = QR_BASE, verifyCode) {
    const query = new URLSearchParams({ qrcode });
    if (verifyCode) query.set('verify_code', verifyCode);
    return this.request(base, `ilink/bot/get_qrcode_status?${query}`, { timeout: 35000 });
  }
  async updates(auth, cursor, signal) {
    try {
      return await this.request(auth.baseUrl, 'ilink/bot/getupdates', {
        token: auth.token, body: { get_updates_buf: cursor, base_info: baseInfo() }, signal, timeout: 35000,
      });
    } catch (error) {
      if (error.code === 'wechat-timeout') return { msgs: [], get_updates_buf: cursor };
      throw error;
    }
  }
  notify(auth, start, signal) {
    return this.request(auth.baseUrl, `ilink/bot/msg/notify${start ? 'start' : 'stop'}`, {
      token: auth.token, body: { base_info: baseInfo() }, signal,
    });
  }
  startTyping(auth, message, signal) {
    const controller = new AbortController();
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    // Start in parallel with Codex. A typing failure must never fail or replay a turn.
    const worker = this.maintainTyping(auth, message.context_token, active).catch(() => {});
    return () => { controller.abort(); return worker; };
  }
  async maintainTyping(auth, context, signal) {
    const recipient = { ilink_user_id: auth.ownerUserId };
    const send = (ticket, status) => this.request(auth.baseUrl, 'ilink/bot/sendtyping', {
      token: auth.token, body: { ...recipient, typing_ticket: ticket, status, base_info: baseInfo() },
      // Cancellation needs its own deadline even when the bridge is shutting down.
      signal: status === 1 ? signal : undefined, timeout: status === 1 ? 4000 : 1200,
    });
    let ticket, lastSent;
    try {
      while (!signal.aborted) {
        try {
          if (!ticket) {
            const config = await this.request(auth.baseUrl, 'ilink/bot/getconfig', {
              token: auth.token, signal, timeout: 4000,
              body: { ...recipient, ...(context ? { context_token: context } : {}), base_info: baseInfo() },
            });
            if (signal.aborted || typeof config.typing_ticket !== 'string' || !config.typing_ticket.trim()) return;
            ticket = config.typing_ticket.trim();
          }
          lastSent = ticket;
          await send(ticket, 1);
        } catch {
          if (signal.aborted) return;
          // Refresh a rejected ticket on long tasks without hammering the service.
          ticket = null;
        }
        await sleep(ticket ? 5000 : 15000, undefined, { signal, ref: false });
      }
    } finally {
      if (lastSent) await send(lastSent, 2);
    }
  }
  // One outbound lane for foreground, background, scheduled and command
  // messages. Polling and typing use separate endpoints and never wait here.
  outbound = Promise.resolve();
  nextSendAt = 0;
  send(auth, message, text, signal) {
    const pending=this.outbound.then(async()=>{
      const wait=this.nextSendAt-Date.now();
      if (wait>0) await sleep(wait,undefined,{signal});
      if (signal?.aborted) throw new BridgeError('stopped');
      this.nextSendAt=Date.now()+1100;
      return this.sendText(auth,message,text,signal);
    });
    this.outbound=pending.catch(()=>{});
    return pending;
  }
  sendText(auth, message, text, signal) {
    // Do not auto-retry sends: a timed-out POST may already have delivered the message.
    return this.request(auth.baseUrl, 'ilink/bot/sendmessage', {
      token: auth.token, signal, body: {
        msg: { from_user_id: '', to_user_id: auth.ownerUserId,
          client_id: `codex-wechat-${randomUUID()}`, message_type: 2, message_state: 2,
          item_list: [{ type: 1, text_item: { text } }],
          ...(message.context_token ? { context_token: message.context_token } : {}),
          ...(message.run_id ? { run_id: message.run_id } : {}),
        }, base_info: baseInfo(),
      },
    });
  }
}

export function chunks(text, size = 1700) {
  // Count Unicode code points to avoid splitting surrogate pairs.
  const points = Array.from(text);
  const result = [];
  for (let i = 0; i < points.length; i += size) result.push(points.slice(i, i + size).join(''));
  return result;
}

export function incoming(message, owner) {
  if (String(message?.message_type) !== '1' || message.from_user_id !== owner) return null;
  const id = message.message_id ?? message.client_id;
  if (id === undefined || id === null || String(id) === '') return null;
  const text = (message.item_list ?? []).filter(x => x.type === 1 && typeof x.text_item?.text === 'string')
    .map(x => x.text_item.text).join('\n');
  return { id: String(id), text: text.trim() ? text : '', context_token: message.context_token, run_id: message.run_id };
}
