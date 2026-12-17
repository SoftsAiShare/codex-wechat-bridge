import { defaultTimeouts, timeouts, validMinutes } from './timeouts.mjs';
import { checkChoice, validEffort, validModel } from './models.mjs';
import { activeGrant, recordPermission } from './permissions.mjs';
import { resolve } from 'node:path';
import { BridgeError } from './wechat.mjs';
import { configureDesktop } from './handoff.mjs';
import { existingWorkspace } from './sessions.mjs';
import { changeTask, parseTaskCommand } from './tasks.mjs';

export function sandboxMode(value = 'read-only') {
  if (!['read-only', 'workspace-write'].includes(value)) throw new BridgeError('sandbox-not-supported');
  return value;
}

export function runtimeSettings(config = {}, workspace, owner, now) {
  return { ...timeouts(config), sandbox: sandboxMode(config.sandbox), model: config.model || null,
    reasoningEffort: config.reasoningEffort || null, ...activeGrant(config, workspace, owner, now) };
}

export async function validateSettings(input, validateWorkspace = existingWorkspace) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BridgeError('invalid-settings');
  const allowed = ['workspace', 'sandbox', 'model', 'reasoningEffort', ...Object.keys(defaultTimeouts)];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new BridgeError('invalid-settings');
  const output = {};
  for (const key of Object.keys(defaultTimeouts)) {
    if (input[key] === undefined) continue;
    if (!validMinutes(input[key])) throw new BridgeError('invalid-timeout');
    output[key] = input[key];
  }
  if (input.sandbox !== undefined) output.sandbox = sandboxMode(input.sandbox);
  if (input.workspace !== undefined) {
    await validateWorkspace(input.workspace); output.workspace = resolve(input.workspace);
  }
  if (input.model !== undefined) {
    if (input.model !== '' && !validModel(input.model)) throw new BridgeError('invalid-model');
    output.model = input.model;
  }
  if (input.reasoningEffort !== undefined) {
    if (input.reasoningEffort !== '' && !validEffort(input.reasoningEffort)) throw new BridgeError('invalid-reasoning-effort');
    output.reasoningEffort = input.reasoningEffort;
  }
  return output;
}

export async function adminOperation({ action, input, store, bridge }) {
  if (bridge.state.queue.length) throw new BridgeError('bridge-task-running-wait-before-settings');
  if (action === 'tasks') {
    if (typeof input?.command !== 'string') throw new BridgeError('task-invalid');
    const command = parseTaskCommand(input.command);
    if (!command) throw new BridgeError('task-invalid');
    return { message: await changeTask(bridge, command) };
  }
  if (action === 'settings') {
    const changes = await validateSettings(input);
    const old = await store.load('config.json', {});
    const previous = bridge.currentWorkspace();
    const normalize = value => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
    const workspaceChanged = changes.workspace && normalize(changes.workspace) !== normalize(previous);
    const model = changes.model ?? old.model;
    const effort = changes.reasoningEffort ?? old.reasoningEffort;
    if ((model !== old.model || effort !== old.reasoningEffort) && (model || effort) && bridge.catalog?.models) {
      const workspace = changes.workspace || previous;
      const list = await bridge.catalog.models(workspace).catch(() => { throw new BridgeError('models-unavailable'); });
      checkChoice(list, model, effort, workspaceChanged ? null : bridge.state.binding, old.model);
    }
    if (workspaceChanged) {
      bridge.rememberCurrent(); bridge.state.workspace = changes.workspace;
      bridge.state.threadId = null; bridge.state.binding = null;
    }
    bridge.pendingPermission = null;
    const config = { ...old, ...changes };
    if (changes.sandbox) {
      delete config.chatGrant;
      recordPermission(config, 'dashboard');
    }
    await store.save('config.json', config);
    await bridge.save(bridge.state);
    return { saved: true, newConversation: Boolean(workspaceChanged), ...runtimeSettings(config, bridge.currentWorkspace(), bridge.auth?.ownerUserId), workspace: bridge.currentWorkspace() };
  }
  if (action === 'desktop') return configureDesktop(bridge, input);
  if (action === 'switch') {
    if (typeof input?.threadId !== 'string') throw new BridgeError('invalid-session-id');
    await bridge.bind(input.threadId);
    return { switched: true, threadId: bridge.state.threadId, workspace: bridge.currentWorkspace() };
  }
  if (action === 'new') {
    await bridge.command('/new'); await bridge.save(bridge.state);
    return { detached: true, workspace: bridge.currentWorkspace() };
  }
  throw new BridgeError('unknown-management-action');
}
