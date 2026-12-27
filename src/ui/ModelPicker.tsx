import type { FormEvent, RefObject } from 'react';
import type { Model, Session } from '../core/types.ts';
import { useEffect, useRef, useState } from 'react';
import { api, ErrorLine, explain } from './shared.tsx';

export function useModelCatalog(id: string, binary: string, target: string, cwd: string, enabled: boolean) {
  const [catalog, setCatalog] = useState<{models: Model[]; error: string}>({ models: [], error: '' });
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setCatalog({ models: [], error: '' });
    async function load() {
      try {
        const cached = await api.cachedModels(id);
        if (!current) return;
        setCatalog({ models: cached, error: '' });
        const models = await api.refreshModels(id);
        if (current) setCatalog({ models, error: '' });
      } catch (error) {
        if (current) setCatalog(old => ({ ...old, error: explain(error) }));
      }
    }
    load();
    return () => { current = false; };
  }, [id, binary, target, cwd, retry, enabled]);
  return { ...catalog, retry: () => setRetry(n => n + 1) };
}

export function ModelPicker({ catalog, session, canSwitchModel, onSave, onCancel, modelRef }: {
  catalog: ReturnType<typeof useModelCatalog>; session: Session; canSwitchModel: boolean; onSave: (model: string, effort: string, applyNow: boolean) => Promise<void>;
  onCancel: () => void; modelRef: RefObject<HTMLSelectElement | null>;
}) {
  const { models, error, retry } = catalog;
  const [choice, setChoice] = useState<{model: string; effort?: string} | null>(null), [saving, setSaving] = useState(false);
  const [applyNow, setApplyNow] = useState(true);
  const busy = useRef(false);
  const reported = session.agent === 'agy' ? session.agyStatus : session.codexStatus;
  const previousModel = session.model || reported?.model;
  const model = models.find(m => m.id === (choice?.model ?? previousModel)) || models.find(m => m.isDefault) || models[0];
  const previousEffort = model?.id === previousModel
    ? session.effort ?? (reported?.model === previousModel ? reported?.effort : undefined)
    : undefined;
  const preferred = choice ? choice.effort : previousEffort;
  const defaults = model?.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : model?.efforts.length === 1 ? model.efforts[0] : '';
  const effort = preferred !== undefined && (preferred === '' || model?.efforts.includes(preferred)) ? preferred : defaults;
  async function apply(event: FormEvent) {
    event.preventDefault();
    if (!model || busy.current) return;
    busy.current = true; setSaving(true);
    try { await onSave(model.id, effort, canSwitchModel && applyNow); }
    finally { busy.current = false; setSaving(false); }
  }
  return <form className="model-picker" aria-label="会话模型设置" onSubmit={apply}
    onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); if (!saving) onCancel(); } }}>
    {model ? <div className="model-fields">
      <label>模型<select ref={modelRef} disabled={saving} value={model.id} onChange={e => setChoice({ model: e.target.value })}>
        {models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
      </select></label>
      <label>推理等级<select disabled={saving || !model.efforts.length} value={effort}
        onChange={e => setChoice({ model: model.id, effort: e.target.value })}>
        <option value="">Agent 默认</option>{model.efforts.map(level => <option key={level} value={level}>{level}</option>)}
      </select></label>
    </div> : !error && <span role="status">正在读取模型列表…</span>}
    {error && <ErrorLine>{model ? '列表刷新失败，当前显示缓存。' : error}</ErrorLine>}
    <div className="model-actions">
      {canSwitchModel && <label className="model-scope">
        <input type="checkbox" checked={applyNow} disabled={saving} onChange={e => setApplyNow(e.target.checked)}/>
        同时应用到本轮后续步骤
      </label>}
      {error && <button className="btn small" type="button" onClick={retry}>重新读取</button>}
      <button className="btn small" type="button" disabled={saving} onClick={onCancel}>取消</button>
      <button className="btn small primary" type="submit" disabled={!model || saving}>{saving ? '应用中…' : '应用'}</button>
    </div>
  </form>;
}
