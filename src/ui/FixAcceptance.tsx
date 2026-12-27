export const defaultAcceptance = '根据本项缺陷复现问题，验证修复结果，并检查相关功能是否正常。';

export type AcceptanceMode = 'ai' | 'plan' | 'manual';

export function FixAcceptance({mode, batch, hasCommands, change}: {
  mode: AcceptanceMode; batch?: boolean; hasCommands: boolean; change: (mode: AcceptanceMode) => void;
}) {
  return <div className="fix-acceptance">
    <label>验收方式
      <select value={mode} onChange={event=>change(event.target.value as AcceptanceMode)}>
        <option value="ai">AI 自主验收（默认）</option>
        <option value="plan">{batch ? '逐项规划验收' : '按问题自动规划'}</option>
        <option value="manual" disabled={!hasCommands}>{batch ? '共用指定命令' : '手动指定项目命令'}</option>
      </select>
    </label>
    {mode==='ai' && <p className="fix-note">AI 根据缺陷选择并执行检查，记录修复前后的结果。另一个 AI 独立复验。证据不足时暂停。</p>}
  </div>;
}
