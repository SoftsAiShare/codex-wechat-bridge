import { randomUUID } from 'node:crypto';
import { chunks } from './wechat.mjs';

export const cacheCommand = /^\/(last|next|resend)(?:\s+([a-f0-9]{12}))?$/i;
const active = new WeakSet();
const pageSize = 3;
const maxRecords = 8;

// Persist only reply text and offsets. Never retain a context token, an
// approval action or a prompt to replay. Pairing resets the entire inbox.
function keep(state, record) {
  const list = state.replyCache ??= [];
  list.unshift(record);
  while (list.length > maxRecords) {
    let i = list.findLastIndex(r => r!==record && !active.has(r) && r.next>=r.parts.length);
    if (i<0) i = list.findLastIndex(r => r!==record && !active.has(r));
    if (i<0) break;
    list.splice(i,1);
  }
  return record;
}

export function cacheReply(state, text, {kind='chat',heading='',id=randomUUID().slice(-12),taskId}={}) {
  const capacity = 3000-Array.from(heading).length;
  const parts = chunks(text,capacity).map(part=>heading+part);
  return keep(state,{id,kind,at:Date.now(),parts,next:0,uncertain:false,...(taskId ? {taskId} : {})});
}

// A legacy queue entry may only retain the tail. Never re-send it on startup.
export function recoverDelivery(state,item) {
  if (item.pageId || state.replyCache?.some(r=>r.id===item.trace) || (item.text?.startsWith('/') && !item.desktop)) return;
  const parts = (item.reply ?? []).filter(p=>typeof p==='string' && !/^\/permission confirm\b/i.test(p));
  if (parts.length) keep(state,{id:item.trace,kind:'tail',at:Date.now(),parts,next:0,uncertain:true});
}

export function deliveryDetails(error,record) {
  return {code:error?.code || 'unknown',ret:error?.ret,errcode:error?.errcode,
    ...(record ? {part:record.next+1,parts:record.parts.length,taskId:record.taskId} : {})};
}

// Only the owner can request another page. A timed-out POST might already
// have reached the phone, so /next must never retry an uncertain part.
export async function sendPage(bridge,item,record,signal,t,from=record.next) {
  if (active.has(record)) return false;
  active.add(record);
  try {
    const end=Math.min(from+pageSize,record.parts.length);
    const command='/next '+record.id;
    for (let i=from;i<end;i++) {
      record.next=i;
      record.uncertain=true;
      await bridge.save(bridge.state);
      try {
        await bridge.api.send(bridge.auth,item,record.parts[i],signal);
      } catch (error) {
        bridge.record('delivery',record.id,deliveryDetails(error,record));
        if (error?.code==='login-expired') throw error;
        return false;
      }
      record.next=i+1;
      record.uncertain=false;
      await bridge.save(bridge.state);
    }
    if (end<record.parts.length) {
      const hint=t('已发至第 '+end+' 段，共 '+record.parts.length+' 段。继续查看请发送 ',
        'Sent through part '+end+' of '+record.parts.length+'. Continue with ')+command;
      await bridge.sendCopies(item,[hint,command],signal,record.id);
    }
    return true;
  } finally { active.delete(record); }
}

export async function readCached(bridge,item,t) {
  const [,op,id]=cacheCommand.exec(item.text.toLowerCase());
  const list=bridge.state.replyCache ?? [];
  const record=id ? list.find(r=>r.id===id) : op==='last' ? list.find(r=>r.kind==='chat') :
    list.find(r=>r.next<r.parts.length && (op==='resend' ? r.uncertain : !r.uncertain));
  if (!record || (op!=='last' && record.next>=record.parts.length))
    return op==='last' ? t('暂无缓存的对话回复。','No cached chat reply.') :
      op==='resend' ? t('没有待补发的回复。','No unconfirmed reply.') :
      t('没有下一页。若有消息未送达，请发送 /resend。','No more pages. Use /resend for an unconfirmed reply.');
  if (active.has(record)) return t('这条回复正在发送，请稍后再试。','This reply is being sent. Try again shortly.');
  if (op==='next' && record.uncertain)
    return t('上次发送未确认。核对后如需补发，请发送 ','Delivery unconfirmed. Check first, then use ')+'/resend '+record.id;
  if (op==='resend' && !record.uncertain) return t('这条回复没有待补发的内容。','No unconfirmed parts for this reply.');
  // Reviewing a full reply must not consume its pending /resend offset.
  const page=op==='last' && record.uncertain ?
    keep(bridge.state,{...record,kind:'review',id:randomUUID().slice(-12),next:0,uncertain:false}) : record;
  await sendPage(bridge,item,page,undefined,t,op==='last'?0:page.next);
  return null;
}
