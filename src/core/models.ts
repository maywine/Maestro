import type { Rpc } from './rpc.ts';
import type { Model } from './types.ts';
import type { AgyModel } from './protocol.ts';
export async function codexModelCatalog(rpc: Pick<Rpc, 'request'>) {
  const models = [], seen = new Set();
  let cursor: string | undefined;
  do {
    const page = await rpc.request('model/list', { cursor, limit: 100 });
    models.push(...page.data.filter(m => !m.hidden && m.model));
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('模型列表返回了重复的分页游标。');
    seen.add(cursor);
  } while (cursor);
  return models;
}

export async function codexModels(rpc: Rpc): Promise<Model[]> {
  const catalog = await codexModelCatalog(rpc);
  return catalog.map(m => ({ id: m.model, label: m.displayName || m.model, isDefault: m.isDefault,
    defaultEffort: m.defaultReasoningEffort, efforts: (m.supportedReasoningEfforts || []).map(e => e.reasoningEffort) }));
}

export function agyVariant(modelId: string, name?: string) {
  const match = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/u.exec(modelId);
  if (!match) return;
  const [, model, effort] = match;
  if (name && !name.toLowerCase().endsWith(' (' + effort + ')') &&
      !(effort === 'xhigh' && name.toLowerCase().endsWith(' (extra)'))) return;
  return { model, effort };
}

export function agyModels(rows: AgyModel[]): Model[] {
  const groups = new Map<string, Model>();
  for (const { modelId, name } of rows) {
    const variant = agyVariant(modelId, name);
    const id = variant?.model ?? modelId;
    const label = variant ? name.slice(0, name.lastIndexOf(' (')) : name;
    const group: Model = groups.get(id) ?? { id, label, efforts: [] };
    if (variant && !group.efforts.includes(variant.effort)) group.efforts.push(variant.effort);
    groups.set(id, group);
  }
  return [...groups.values()];
}

export function agyModelTarget(choices: AgyModel[], current: string | undefined, model: string, effort?: string) {
  const ids = new Set(choices.map(choice => choice.modelId));
  if (effort && ids.has(model + '-' + effort)) return { model: model + '-' + effort };
  if (ids.has(model)) return { model, effort: effort && !model.endsWith('-' + effort) ? effort : undefined };
  const saved = agyVariant(model);
  if (saved && ids.has(saved.model)) return { model: saved.model, effort: effort || saved.effort };
  if (!effort) {
    const variants = choices.filter(o => agyVariant(o.modelId, o.name)?.model === model);
    const selected = variants.find(o => o.modelId === current) ?? variants[0];
    if (selected) return { model: selected.modelId };
  }
  throw new Error('此 agy 会话未提供所选模型或推理等级。请使用 /model 重新选择。');
}
