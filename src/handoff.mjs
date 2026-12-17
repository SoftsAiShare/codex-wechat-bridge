import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { THREAD_ID, turnStatus } from './sessions.mjs';
import { BridgeError } from './wechat.mjs';
import { inspectCli } from './windows-dependencies.mjs';
import { runLimits } from './timeouts.mjs';
import { classify, failureNotice } from './diagnostics.mjs';

export function desktopEnabled(state, thread = state.binding) {
  const id = state.threadId;
  const grant = state.desktopThreads?.[id];
  return !!(grant && THREAD_ID.test(id) && thread?.id === id && thread.cwd === grant.cwd &&
    (thread.modelProvider ?? null) === grant.provider && (state.workspace ?? thread.cwd) === grant.cwd);
}

async function queueSupported(bridge) {
  const bin = bridge.catalog.bin;
  return !bin || (await inspectCli(typeof bin === 'function' ? await bin() : bin)).features?.desktop === true;
}

export function alwaysDesktop(state) {
  return desktopEnabled(state) && state.desktopThreads[state.threadId].always === true;
}

// An explicit owner reply authorizes just the pending submission. Save the
// optional preference only after the desktop confirms it accepted the message.
export function menuDesktop(state, item, thread = state.binding) {
  const menu = item.menu;
  return !!(['2','always'].includes(item.choice) && menu && menu.id === state.threadId &&
    thread?.id === menu.id && thread.cwd === menu.cwd && state.workspace === menu.cwd &&
    (thread.modelProvider ?? null) === menu.provider);
}

export async function configureDesktop(bridge, input, stillWaiting) {
  // A stale waiting-page request must never become an ordinary idle opt-in.
  if (input?.waitId !== undefined && !stillWaiting?.()) throw new BridgeError('desktop-confirm-required');
  const { state } = bridge;
  const id = input?.threadId;
  if (!THREAD_ID.test(id ?? '') || id !== state.threadId || typeof input.enabled !== 'boolean' ||
      (input.enabled && input.confirm !== true)) throw new BridgeError('desktop-confirm-required');
  const desktopThreads = { ...state.desktopThreads };
  if (input.enabled) {
    if (!await queueSupported(bridge)) throw new BridgeError('desktop-queue-unavailable');
    const thread = await bridge.catalog.select(id);
    if (thread.id !== id || thread.cwd !== bridge.currentWorkspace() ||
        thread.cwd !== state.binding?.cwd || thread.modelProvider !== state.binding.modelProvider)
      throw new BridgeError('desktop-binding-changed');
    // Verify queue support without adding a real message.
    const queue = await bridge.catalog.withClient(client => client.request('thread/queue/list', { threadId:id, limit:1 }),
      thread.cwd, undefined, true).catch(() => { throw new BridgeError('desktop-queue-unavailable'); });
    if (!Array.isArray(queue?.data)) throw new BridgeError('desktop-queue-unavailable');
    if (stillWaiting && !stillWaiting()) throw new BridgeError('desktop-confirm-required');
    bridge.queueLimitedUntil = 0;
    desktopThreads[id] = { cwd:thread.cwd, provider:thread.modelProvider ?? null };
  } else delete desktopThreads[id];
  await bridge.save({ ...state, desktopThreads });
  state.desktopThreads = desktopThreads;
  bridge.desktopNotice = null;
  bridge.record('desktopChange');
  return { enabled:input.enabled };
}

export function desktopResult(turns, clientId, text) {
  for (const turn of turns) {
    const users = turn.items?.filter(item => item.type === 'userMessage') ?? [];
    const own = users.find(item => item.clientId === clientId);
    if (!own) continue;
    // A different app server can report a live, unflushed turn as interrupted.
    // Do not infer completion from that status or from a disappearing queue row.
    if (users.length !== 1 || own.content?.length !== 1 || own.content[0].text !== text) return { uncertain:true };
    const status = turnStatus(turn);
    if (status === 'failed') return { failed:true, code:classify(turn.error?.message) ?? 'unknown' };
    if (status === 'interrupted') return { interrupted:true };
    if (status !== 'completed') return { running:true };
    const answer = turn.items.findLast(item => item.type === 'agentMessage' &&
      (!item.phase || item.phase === 'final_answer') && item.text?.trim());
    return answer ? { answer:answer.text } : { uncertain:true };
  }
}

async function cancelQueued(bridge, ticket, workspace) {
  // Never issue turn/interrupt to a desktop. Delete just our own pending entry.
  try {
    return await bridge.catalog.withClient(async client => {
      const { threadId, clientId } = ticket;
      const { data } = await client.request('thread/queue/list', { threadId, limit:100 });
      const row = data.find(item => item.clientUserMessageId === clientId);
      if (!row || (ticket.queueId && row.id !== ticket.queueId)) return false;
      const result = await client.request('thread/queue/delete', { threadId, queuedSubmissionId:row.id });
      return result.deleted === true;
    }, workspace, undefined, true);
  } catch { return false; }
}

export async function handoff(bridge, item, signal, t, onEvent, notify, copies) {
  const { state, catalog } = bridge;
  const workspace = bridge.currentWorkspace();
  const fresh = item.status !== 'desktop';
  const limit = runLimits(await bridge.getSettings()).timeoutMs;
  const ticket = item.desktop ?? { threadId:state.threadId, clientId:randomUUID(), until:Date.now() + limit };
  const { threadId, clientId, until } = ticket;
  const unknown = () => {
    onEvent('desktopUnknown');
    if (threadId === state.threadId || bridge.jobs.forThread(threadId)) copies?.push('/history 1');
    return t('未能确认电脑端结果，消息可能仍在排队或执行。请先在电脑端或 /history 1 核对，不要直接重发。',
      'Desktop result unconfirmed. The message may still be queued or running. Check the desktop or /history 1 before resending.');
  };
  if (threadId !== state.threadId || !(menuDesktop(state,item) || desktopEnabled(state)) || !THREAD_ID.test(clientId) || !Number.isSafeInteger(until))
    return unknown();
  // Only fall back before submission or after an explicit method-not-found
  // response. Lost acknowledgements and recovered tickets must never replay.
  const fallback = () => {
    bridge.queueLimitedUntil = Date.now()+60000;
    bridge.desktopNotice = null;
    item.localWait = true;
    delete item.menu;
    delete item.choice;
    delete item.desktop;
    item.status = 'waiting';
    onEvent('desktopFallback');
    return null;
  };
  if (fresh && !await queueSupported(bridge)) return fallback();
  const deadline = AbortSignal.timeout(Math.max(1, Math.min(limit, until - Date.now())));
  const watching = AbortSignal.any([signal, deadline]);
  let submitted = !fresh, started = false, adding = false;
  try {
    return await catalog.withClient(async client => {
      if (fresh) {
        const queue = await client.request('thread/queue/list', {threadId,limit:1});
        if (!Array.isArray(queue?.data)) return fallback();
        // Persist the attempt BEFORE submitting. After any crash or ambiguous
        // transport error, this ID is only observed, never submitted again.
        item.desktop = ticket;
        item.status = 'desktop';
        await bridge.save(state);
        watching.throwIfAborted();
        submitted = adding = true;
        const result = await client.request('thread/queue/add', { threadId, clientUserMessageId:clientId,
          input:[{ type:'text', text:item.text, text_elements:[] }] });
        adding = false;
        bridge.queueLimitedUntil = 0;
        if (result?.queuedSubmission?.clientUserMessageId !== clientId) return unknown();
        ticket.queueId = result.queuedSubmission.id;
        const remember = item.choice === 'always' && menuDesktop(state,item);
        if (remember) {
          const desktopThreads = { ...state.desktopThreads, [threadId]: {
            cwd:item.menu.cwd, provider:item.menu.provider, always:true,
          }};
          await bridge.save({ ...state, desktopThreads });
          state.desktopThreads = desktopThreads;
          bridge.record('desktopChange');
        } else await bridge.save(state);
        const prefix = remember ? t('已为当前对话开启永远接管。发送 /取消永远接管 可关闭。\n',
          'Always take over enabled for this chat. Disable with /takeover off.\n') : '';
        // Suppress repeated queue receipts only. Consent and outcomes stay visible.
        const now = bridge.clock();
        const previous = bridge.desktopNotice;
        const first = !previous || previous.threadId !== threadId || now < previous.at || now - previous.at >= 30 * 60000;
        bridge.desktopNotice = {threadId, at:now};
        if (first || remember) notify(prefix + t('已排入电脑端原对话，使用电脑端权限和模型。/stop 可取消排队，开始后请在电脑端中断。',
          'Queued in the original chat using desktop permissions and model. /stop cancels pending input. Interrupt a started turn on the desktop.'),
          ...(remember ? [t('/取消永远接管','/takeover off')] : []), '/stop');
      }
      onEvent('desktopQueued');
      for (;;) {
        watching.throwIfAborted();
        const { data } = await client.request('thread/turns/list', {threadId, limit:5, sortDirection:'desc', itemsView:'summary'});
        const match = desktopResult(data,clientId,item.text);
        if (match?.answer) {
          if (bridge.desktopNotice?.threadId === threadId) bridge.desktopNotice.at = bridge.clock();
          onEvent('response');
          return match.answer;
        }
        if (match?.uncertain) return unknown();
        if (match?.failed) {
          onEvent('failed',{code:match.code});
          return failureNotice(match.code,t,item.trace,'desktop',copies);
        }
        if (match?.interrupted) {
          onEvent('interrupted');
          copies?.push('/history 1');
          return t('电脑端执行已中断。请用 /history 1 核对已完成的操作。','Desktop run interrupted. Check /history 1 for completed actions.');
        }
        if (match?.running && !started) { started = true; onEvent('desktopRunning'); }
        await delay(2000, undefined, { signal:watching });
      }
    }, workspace, watching, true);
  } catch (error) {
    if (!watching.aborted && fresh && ((adding && error?.methodMissing) || (!submitted && !item.desktop))) return fallback();
    if (!submitted) return t('未提交电脑端，本条消息已取消。','Cancelled before submission to the desktop.');
    if (watching.aborted && !started && await cancelQueued(bridge,ticket,workspace)) {
      onEvent('desktopCancelled');
      return deadline.aborted ? t('等待超时，已从电脑端队列移除本条消息。','Wait timed out. Removed this pending message from the desktop queue.') :
        t('已从电脑端队列取消本条消息，未中断其他任务。','Removed this pending message from the desktop queue. Other tasks continue.');
    }
    if (signal.aborted && started) {
      onEvent('desktopUntracked');
      return t('已停止跟踪，电脑端仍可能在执行。请在原对话中查看或中断。','Tracking stopped. The desktop may still be running. Check or interrupt it in the original chat.');
    }
    return unknown();
  }
}
