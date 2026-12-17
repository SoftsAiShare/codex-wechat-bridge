import { BridgeError } from './wechat.mjs';

export const defaultTimeouts = Object.freeze({ maxRunMinutes: 120, idleTimeoutMinutes: 15 });
export const validMinutes = value => Number.isInteger(value) && value >= 1 && value <= 1440;

export function timeouts(settings = {}) {
  const { maxRunMinutes, idleTimeoutMinutes } = settings;
  return {
    maxRunMinutes: validMinutes(maxRunMinutes) ? maxRunMinutes : defaultTimeouts.maxRunMinutes,
    idleTimeoutMinutes: validMinutes(idleTimeoutMinutes) ? idleTimeoutMinutes : defaultTimeouts.idleTimeoutMinutes,
  };
}

export function runLimits(settings) {
  const { maxRunMinutes, idleTimeoutMinutes } = timeouts(settings);
  return { timeoutMs: maxRunMinutes * 60000, idleTimeoutMs: idleTimeoutMinutes * 60000 };
}

export function timeoutError(code, ms) {
  const error = new BridgeError(code);
  error.minutes = ms / 60000;
  return error;
}

export function timeoutNotice(error, t) {
  const minutes = error?.minutes;
  if (error?.code === 'codex-idle-timeout') {
    return t('连续 ' + minutes + ' 分钟未收到 Codex CLI 的进展，已停止本次执行。请先核对进度，避免重复操作。',
      'No Codex CLI progress for ' + minutes + ' min. Run stopped. Check progress before retrying.');
  }
  if (error?.code === 'codex-run-timeout') {
    return t('已达到 ' + minutes + ' 分钟的执行时限，已停止本次执行。请先核对进度，避免重复操作。',
      'Reached the ' + minutes + ' min run limit. Run stopped. Check progress before retrying.');
  }
  return null;
}
