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

export function agyModels(rows: AgyModel[]): Model[] {
  const groups = new Map<string, {modelId: string; name: string; effort: string; baseName: string}[]>();
  for (const { modelId, name } of rows) {
    const match = / \((minimal|low|medium|high|xhigh)\)$/i.exec(name);
    const effort = match?.[1].toLowerCase();
    const suffix = effort && '-' + effort;
    const variant = suffix && modelId.endsWith(suffix);
    const base = variant ? modelId.slice(0, -suffix.length) : modelId;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base)!.push({ modelId, name, effort: variant ? effort : '', baseName: variant ? name.slice(0, match!.index) : name });
  }
  return Array.from(groups, ([base, variants]) => {
    const first = variants[0], grouped = variants.length > 1;
    return { id: grouped ? base : first.modelId, label: grouped ? first.baseName : first.name,
      efforts: variants.map(v => v.effort).filter(Boolean) };
  });
}
