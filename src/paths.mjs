import { homedir } from 'node:os';
import { join } from 'node:path';

export function stateDirectory(env = process.env) {
  return env.CODEX_WECHAT_STATE_DIR || (process.platform === 'win32'
    ? join(env.LOCALAPPDATA || homedir(), 'CodexWeChatBridge')
    : join(homedir(), '.local', 'state', 'codex-wechat-bridge'));
}
