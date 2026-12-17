import { BridgeError, suggest } from './wechat.mjs';
import { translate } from './language.mjs';

export const validModel = id => typeof id === 'string' && /^[a-z0-9][a-z0-9_.:/+-]{0,159}$/i.test(id);
export const validEffort = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);

// Only expose model IDs and reasoning metadata. config/read may contain secrets.
export async function readModels(client, workspace) {
  const models = new Map();
  let cursor = null;
  const seen = new Set();
  do {
    if (seen.has(cursor) || seen.size >= 20) throw new BridgeError('models-unavailable');
    seen.add(cursor);
    const page = await client.request('model/list', { limit: 100, cursor });
    for (const row of page.data || []) {
      const id = row.model || row.id;
      if (row.hidden || !validModel(id)) continue;
      const efforts = [...new Set((row.supportedReasoningEfforts || []).map(x => x.reasoningEffort).filter(validEffort))];
      models.set(id, { id, efforts, defaultEffort: efforts.includes(row.defaultReasoningEffort) ? row.defaultReasoningEffort : null,
        isDefault: !!row.isDefault });
    }
    cursor = page.nextCursor;
  } while (cursor);
  let config;
  try { ({ config } = await client.request('config/read', { cwd: workspace, includeLayers: false })); }
  catch { /* Older CLIs can still list models. */ }
  const items = [...models.values()];
  const defaultModel = validModel(config?.model) ? config.model : items.find(x => x.isDefault)?.id;
  const defaultEffort = validEffort(config?.model_reasoning_effort) ? config.model_reasoning_effort : null;
  if (!items.length) throw new BridgeError('models-unavailable');
  return { items, defaultModel, defaultEffort };
}

export function modelSettings(settings, binding) {
  const model = settings.model || binding?.model;
  const reasoningEffort = settings.reasoningEffort || (model === binding?.model ? binding?.reasoningEffort : null);
  return { model, reasoningEffort };
}

export function modelStatus(settings, binding, t, list = {}) {
  const { model, reasoningEffort } = modelSettings(settings, binding);
  const fallback = t('默认', 'Default');
  return t('模型：', 'Model · ') + (model || list.defaultModel || fallback) +
    t('\n思考强度：', '\nReasoning effort · ') + (reasoningEffort || list.defaultEffort || fallback);
}

export function checkChoice(list, model, effort, binding, previous) {
  const id = model || binding?.model || list.defaultModel;
  const item = list.items.find(x => x.id === id);
  if (model && !item && model !== previous && model !== list.defaultModel && model !== binding?.model)
    throw new BridgeError('invalid-model');
  if (effort && !item?.efforts.includes(effort)) throw new BridgeError('invalid-reasoning-effort');
}

const defaults = /^(default|auto|默认|自动)$/i;
const aliases = new Map([['关闭','none'], ['最低','minimal'], ['低','low'], ['中','medium'], ['高','high'], ['极高','xhigh'], ['最高','max'], ['超高','ultra'], ['持续','persistent']]);

export function parseModelCommand(text) {
  const match = /^\/(models?|effort|reasoning)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (match) return [match[1].toLowerCase(), match[2]?.trim() || ''];
  const query = /^(?:查看(?:当前)?(模型|思考强度)|模型列表)$/.exec(text.trim());
  if (query) return [query[1] === '思考强度' ? 'effort' : 'model', ''];
  const change = /^(?:设置|切换)(模型|思考强度)(?:为|到|\s+)\s*(\S+)$/.exec(text.trim());
  return change && [change[1] === '模型' ? 'model' : 'effort', change[2]];
}

export async function modelCommand(bridge, name, argument, language, copies) {
  const t = translate(language);
  const isEffort = name === 'effort' || name === 'reasoning';
  const binding = bridge.state.binding;
  const old = await bridge.store.load('config.json', {});
  let model = old.model || '', reasoningEffort = old.reasoningEffort || '';
  let list;
  const save = async () => {
    await bridge.store.save('config.json', { ...old, model, reasoningEffort });
    bridge.pendingPermission = null;
    return t('已保存，下次对话和定时任务生效。\n', 'Saved for subsequent chats and scheduled runs.\n') +
      modelStatus({ model, reasoningEffort }, binding, t, list);
  };
  if (name !== 'models' && defaults.test(argument)) {
    if (!isEffort) model = '';
    reasoningEffort = '';
    return save();
  }
  try { list = await bridge.catalog.models(bridge.currentWorkspace()); }
  catch { return suggest(copies,t('无法读取 Codex 模型列表。请检查 CLI 后重试，或发送 /model default 恢复默认。', 'Cannot load Codex models. Check the CLI or send /model default to reset.'),'/model default'); }
  const selected = () => list.items.find(x => x.id === (model || binding?.model || list.defaultModel));
  const choices = () => t('可选强度：', 'Available efforts · ') + (selected()?.efforts.join(', ') || 'default');
  if (!argument || name === 'models' || argument === 'list') {
    const status = modelStatus(old, binding, t, list) + '\n' + choices();
    if (isEffort) {
      const example = selected()?.efforts.find(validEffort);
      const commands = [...new Set([example && '/effort ' + example, '/effort default'].filter(Boolean))];
      return suggest(copies, [status,...commands].join('\n'), ...commands);
    }
    bridge.modelIds = list.items.map(x => x.id);
    return status + '\n' + bridge.modelIds.map((id, i) => (i + 1) + '. ' + id).join('\n') +
      t('\n/model 编号或模型名 [强度]\n/effort 强度\n/model default 恢复两项默认设置',
        '\n/model number-or-ID [effort]\n/effort level\n/model default resets both settings');
  }
  const parts = argument.split(/\s+/);
  if (parts.length > (isEffort ? 1 : 2)) return suggest(copies,t('请发送 /model 查看用法。', 'Send /model for usage.'),'/model');
  if (!isEffort) {
    const value = parts.shift();
    const id = /^\d+$/.test(value) ? bridge.modelIds?.[Number(value) - 1] : value.toLowerCase();
    const choice = list.items.find(x => x.id === id || x.id.toLowerCase() === id);
    if (!choice) return suggest(copies,t('未找到模型，请先发送 /model 查看列表。', 'Unknown model. Send /model to list available models first.'),'/model');
    model = choice.id;
    if (!choice.efforts.includes(reasoningEffort)) reasoningEffort = '';
  }
  if (parts.length) {
    const value = parts[0].toLowerCase();
    reasoningEffort = defaults.test(value) ? '' : aliases.get(value) || value;
  }
  try { checkChoice(list, model, reasoningEffort, binding, old.model); }
  catch { return suggest(copies,t('该模型不支持此强度，设置未更改。\n', 'Unsupported effort. Settings unchanged.\n') + choices(),'/effort'); }
  return save();
}
