import type { ProjectAction } from '../core/projectTools.ts';

export const defaultAcceptance = '根据本项缺陷复现问题，验证修复结果，并检查相关功能是否正常。';

export function FixAcceptance({actions, actionId, change}: {
  actions: ProjectAction[]; actionId: string; change: (id: string) => void;
}) {
  return <div className="fix-acceptance">
    {actions.length ? <label>验收方式
      <select value={actionId} onChange={event=>change(event.target.value)}>
        <option value="">AI 自主验收（默认）</option>
        <optgroup label="固定命令验收">
          {actions.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </optgroup>
      </select>
    </label> : <strong>AI 自主验收</strong>}
    {!actionId && <p className="fix-note">AI 为每个缺陷选择并执行检查，记录修复前后的结果。另一个 AI 独立复验。证据不足时，任务会暂停。</p>}
  </div>;
}
