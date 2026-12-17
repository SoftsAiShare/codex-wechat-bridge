import { createHash, randomInt } from 'node:crypto';
import { resolve } from 'node:path';
import { translate } from './language.mjs';

const ownerKey = owner => createHash('sha256').update(owner).digest('hex');
const minute = 60_000;
const elevated = ['network', 'full'];
const defaultMinutes = 30;

function requestAccess(action, count, unit) {
  if (!count) return { action, minutes: action === 'write' ? null : defaultMinutes };
  const minutes = Number(count) * (/^(h|hours?|小时)$/.test(unit) ? 60 : 1);
  return minutes >= 1 && minutes <= 1440 ? { action, minutes } : { action: 'invalid' };
}
const beijing = ms => new Date(ms + 8 * 60 * minute).toISOString().slice(0, 19).replace('T', ' ');

export function parsePermission(text) {
  const input = text.trim().replace(/[。.!！]$/, '').toLowerCase();
  if (/^(?:\/permission(?:\s+status)?|(?:查看|查询)(?:当前(?:的)?)?(?:访问)?权限|当前(?:的)?(?:访问)?权限|(?:show|check) (?:current )?(?:access )?permissions?)[?？]?$/.test(input)) return { action: 'status' };
  if (/^(?:\/permission\s+read|(?:请)?(?:切换为|切换到|设为|开启)只读(?:模式)?|(?:switch to|enable) read[- ]only(?: mode)?)$/.test(input)) return { action: 'read' };
  if (/^(?:\/permission\s+cancel|取消授权申请|取消确认|cancel permission request)$/.test(input)) return { action: 'cancel' };
  const confirmation = /^(?:\/permission\s+confirm\s+|确认授权\s*|确认可写\s*|confirm write\s+)(\d{6})$/.exec(input);
  if (confirmation) return { action: 'confirm', code: confirmation[1], writeOnly: /^(确认可写|confirm write)/.test(input) };
  const extra = /^(?:\/permission[ \t]+(network|full)|(?:请)?(?:开启|允许|切换到|切换为)(联网|完全访问)(?:模式)?|enable (network|full) access)(?:[ \t]*(?:for[ \t]+)?(\d{1,4})[ \t]*(m|h|minutes?|hours?|分钟|小时))?$/.exec(input);
  if (extra) {
    const mode = extra[1] || extra[3] || (extra[2] === '联网' ? 'network' : 'full');
    return requestAccess(mode, extra[4], extra[5]);
  }
  const write = /^(?:\/permission\s+write|(?:请)?(?:允许修改当前工作目录中的文件|(?:切换为|切换到|设为|开启)(?:工作区)?可写(?:模式)?)|(?:allow|enable) workspace write)(?:\s*(?:for\s+)?(\d{1,4})\s*(m|h|minutes?|hours?|分钟|小时))?$/.exec(input);
  if (write) return requestAccess('write', write[1], write[2]);
  return /^(?:\/permission|确认授权|确认可写|confirm write\b|(?:请)?(?:开启|允许|切换到|切换为)(?:联网|完全访问)(?:模式)?\s*\d|enable (?:network|full) access for\b|允许修改当前工作目录中的文件\s*\d|(?:allow|enable) workspace write for\b)/.test(input) ? { action: 'invalid' } : null;
}

// Keep the fallback sandbox read-only. Every invocation checks the absolute deadline,
// even after sleep, a restart, or a long wait for an occupied conversation.
export function activeGrant(config, workspace, owner, now = Date.now()) {
  if (!config.chatGrant || !owner || config.chatGrant.owner !== ownerKey(owner)) return null;
  return previewGrant(config, workspace, now);
}

// Display only when the paired bridge is stopped. Re-pairing clears the saved grant.
export function previewGrant(config, workspace, now = Date.now()) {
  const grant = config.chatGrant;
  if (!grant || !workspace ||
      grant.workspace !== resolve(workspace) || config.sandbox !== 'read-only') return null;
  if (grant.expiresAt !== null && !(Number.isSafeInteger(grant.expiresAt) &&
      grant.expiresAt > now && grant.expiresAt <= now + 1440 * minute)) return null;
  // Grants saved by earlier versions only authorized workspace writes.
  const mode = grant.mode === undefined ? 'write' : grant.mode;
  if (mode !== 'write' && (!elevated.includes(mode) || grant.expiresAt === null)) return null;
  return { sandbox: mode === 'full' ? 'danger-full-access' : 'workspace-write',
    chatAccess: mode, chatWrite: true, expiresAt: grant.expiresAt };
}

export function recordPermission(config, source, now = Date.now()) {
  const history = Array.isArray(config.permissionHistory) ? config.permissionHistory : [];
  const mode = config.chatGrant?.mode;
  const sandbox = mode === 'full' ? 'danger-full-access' : config.chatGrant ? 'workspace-write' : config.sandbox;
  config.permissionHistory = [...history.slice(-49), { at: now, source, sandbox,
    ...(mode === 'network' ? { network: true } : {}), expiresAt: config.chatGrant?.expiresAt ?? null }];
}

export function permissionLabel(settings, t) {
  if (elevated.includes(settings.chatAccess)) {
    const label = settings.chatAccess === 'full' ? t('完全访问', 'full access') : t('工作区可写并联网', 'workspace write + network');
    const end = beijing(settings.expiresAt);
    return label + t('，至北京时间 ' + end, ' until ' + end + ' Beijing time');
  }
  if (settings.sandbox !== 'workspace-write') return t('只读', 'read-only');
  if (!settings.chatWrite) return t('工作区可写', 'workspace write');
  if (!settings.expiresAt) return t('当前目录可写，长期有效', 'workspace write until revoked');
  const end = beijing(settings.expiresAt);
  return t('当前目录可写，至北京时间 ' + end, 'workspace write until ' + end + ' Beijing time');
}

function validRequest(bridge,pending,now) {
  return pending && pending.owner === bridge.auth?.ownerUserId && pending.thread === bridge.state.threadId &&
    pending.workspace === resolve(bridge.currentWorkspace()) && now < pending.until;
}

export function pendingConfirmation(bridge) {
  const pending = bridge.pendingPermission;
  if (validRequest(bridge,pending,bridge.clock())) return '/permission confirm ' + pending.code;
}

export async function permissionCommand(bridge, command, language, copies) {
  const t = translate(language);
  const help = t('/permission read 切回只读\n/permission write 30m 临时可写\n/permission write 长期可写\n/permission network 30m 工作区可写并联网（含 SSH）\n/permission full 30m 完全访问（可修改目录外文件）\n联网和完全访问默认 30 分钟。\n/permission cancel 取消待确认的申请',
    '/permission read  Switch to read-only\n/permission write 30m  Temporary write\n/permission write  Write until revoked\n/permission network 30m  Workspace write + network (SSH)\n/permission full 30m  Full access including files outside this workspace\nNetwork and full access default to 30 minutes.\n/permission cancel  Cancel a pending request');
  const status = async () => t('当前权限 · ', 'Access · ') + permissionLabel(await bridge.getSettings(), t) + '\n' + bridge.currentWorkspace();
  if (command.action === 'status') return await status() + '\n' + help;
  if (command.action === 'invalid') return t('权限指令无效。临时授权支持 1 分钟至 24 小时，例如 30m 或 2h。\n', 'Invalid command. For temporary access use 1 minute to 24 hours, e.g. 30m or 2h.\n') + help;
  const owner = bridge.auth?.ownerUserId;
  if (!owner || !bridge.store) return t('微信未绑定或无法修改本机设置。', 'Pair WeChat and check the local settings.');
  const pending = bridge.pendingPermission;
  bridge.pendingPermission = null;
  if (command.action === 'cancel') return t('已取消待确认的申请。现有权限不变。', 'Pending request cancelled. Current access is unchanged.');
  const workspace = resolve(bridge.currentWorkspace());
  const thread = bridge.state.threadId;
  if (command.action === 'write' || elevated.includes(command.action)) {
    const code = String(randomInt(100000, 1000000));
    const duration = command.minutes ? command.minutes + t(' 分钟，到期恢复只读', ' min, then read-only') : t('长期有效，直到撤销', 'until revoked');
    bridge.pendingPermission = { code, owner, workspace, thread, mode: command.action, minutes: command.minutes, until: bridge.clock() + 2 * minute };
    const warning = command.action === 'full'
      ? t('完全访问：Codex 可联网，并以当前系统账户的权限执行命令、读写工作区以外的文件。', 'Full access lets Codex connect to the network, run commands and edit files outside the workspace as your OS user.')
      : command.action === 'network'
        ? t('工作区可写并联网：Codex 可修改工作区文件，使用 SSH 和其他网络服务。', 'Codex can edit workspace files and use SSH and other network services.')
        : t('允许 Codex 修改工作区文件。', 'Allow Codex to edit workspace files.');
    const details = warning + '\n' + duration + '\n' + workspace +
      t('\n授权会替换原权限，此目录的对话和所有定时任务（含已有任务、手动执行）都将继承。',
        '\nReplaces current access for chats and all tasks in this workspace, including existing schedules and manual runs.');
    const confirm = '/permission confirm ' + code;
    const cancel = '/permission cancel';
    if (!copies) return details + t('\n请在 2 分钟内回复完整指令\n','\nReply within 2 minutes with\n') +
      confirm + t('\n取消请发 ', '\nTo cancel, send ') + cancel;
    copies.push(confirm, cancel);
    return details + t('\n请在 2 分钟内长按复制并发送以下两条命令中的一条。第一条确认授权，第二条取消申请。',
      '\nWithin 2 minutes, copy and send just one of the next two messages. The first grants access. The second cancels the request.');
  }
  const config = await bridge.store.load('config.json', {});
  const now = bridge.clock();
  if (command.action === 'confirm') {
    if (!validRequest(bridge,pending,now) || (command.writeOnly && pending.mode !== 'write') || pending.code !== command.code) {
      return t('确认码无效或已过期，权限未更改。请重新申请。', 'Invalid or expired confirmation. Access unchanged. Request write access again.');
    }
    config.chatGrant = { mode: pending.mode, grantedAt: now, owner: ownerKey(owner), workspace, expiresAt: pending.minutes ? now + pending.minutes * minute : null };
  } else if (command.action === 'read') {
    delete config.chatGrant;
  } else return help;
  config.sandbox = 'read-only';
  recordPermission(config, 'wechat', now);
  await bridge.store.save('config.json', config);
  return await status() + t('\n从下一条任务生效。', '\nApplies to the next task.');
}
