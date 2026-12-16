import type { AgyModel, AgySession, Notification } from './protocol.ts';
import type { AgentStatus, QuotaBucket } from './types.ts';
import { agyVariant } from './models.ts';

type Settings = Pick<AgySession, 'configOptions' | 'models'>;

export function agyOption(settings: Settings, key: string) {
  return settings?.configOptions?.find(option =>
    option.type === 'select' && (option.category === key || option.id === key));
}

export function agyModelOptions(settings: Settings): AgyModel[] {
  const config = agyOption(settings, 'model');
  if (!config) return settings?.models?.availableModels ?? [];
  return config.options.flatMap(o => o.options ?? [o]).map(o => ({ modelId: o.value, name: o.name }));
}

function currentSettings(settings: Settings): Partial<AgentStatus> {
  const model = agyOption(settings, 'model')?.currentValue ?? settings?.models?.currentModelId;
  const effort = agyOption(settings, 'thought_level')?.currentValue;
  if (model && !effort) {
    const selected = agyModelOptions(settings).find(o => o.modelId === model);
    const variant = selected && agyVariant(model, selected.name);
    if (variant) return variant;
  }
  return { model, effort };
}

export function agySessionStatus(previous?: AgentStatus, publish?: (value: AgentStatus) => void) {
  let id: string | undefined;
  let status: AgentStatus = previous || {};
  const pending = new Map<string, Partial<AgentStatus>>();
  function merge(base: AgentStatus, patch: Partial<AgentStatus>) {
    const reset = !!base.model && 'model' in patch && patch.model !== base.model;
    return { ...base, ...(reset ? {context: undefined} : {}), ...patch };
  }
  function update(patch: Partial<AgentStatus>) {
    const next = merge(status, patch);
    if (JSON.stringify(status) !== JSON.stringify(next)) publish?.(next);
    status = next;
    return status;
  }
  return {
    notify(...[method, params]: Notification) {
      if (method !== 'session/update' || (id && id !== params.sessionId)) return;
      const u = params.update;
      let patch: Partial<AgentStatus>;
      if (u?.sessionUpdate === 'usage_update' && Number.isSafeInteger(u.used) && u.used >= 0 &&
          Number.isSafeInteger(u.size) && u.size > 0) {
        patch = {context: {tokens: u.used, window: u.size}};
      } else if (u?.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) {
        patch = currentSettings(u);
      } else return;
      if (id) update(patch);
      else pending.set(params.sessionId, merge(pending.get(params.sessionId) || {}, patch));
    },
    open(sessionId: string, settings: Settings, environment: AgentStatus) {
      id = sessionId;
      const early = pending.get(id);
      pending.clear();
      return update({...environment, ...currentSettings(settings), ...early});
    },
    settings(settings: Settings) { update(currentSettings(settings)); },
  };
}

interface UsageGroup {
  name?: string;
  buckets?: { name?: string; window?: string; remaining_fraction?: number; reset_time?: string }[];
}

export function agyQuotaBuckets(json: string): QuotaBucket[] {
  let groups: UsageGroup[] | undefined;
  try { groups = JSON.parse(json)?.command?.data?.groups; } catch {}
  if (!Array.isArray(groups)) throw new Error('agy 未返回可识别的额度信息，请检查 agy 版本和登录状态。');
  return groups.flatMap(group => {
    if (!group || typeof group.name !== 'string' || !Array.isArray(group.buckets)) return [];
    const name = group.name;
    return group.buckets.flatMap(bucket => {
      const fraction = bucket?.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return [];
      const window = bucket.window === 'weekly' ? '周额度' : bucket.window === 'five_hour' ? '5 小时额度' : bucket.name || bucket.window;
      if (typeof window !== 'string' || !window) return [];
      const resetsAt = typeof bucket.reset_time === 'string' && Number.isFinite(Date.parse(bucket.reset_time)) ? bucket.reset_time : undefined;
      return [{ group: name, window, remaining: Math.round(fraction * 1000) / 10, resetsAt }];
    });
  });
}
