import { useRef, useState } from 'react';
import type { FixBatchReport, IntegrationCheck } from '../core/fixBatches.ts';
import { Delivery, type DeliveryActions } from './Delivery.tsx';
import { elapsed } from './fixStatus.ts';
import { ErrorLine, explain } from './shared.tsx';

const states = {
  waiting:'等待全批通过', running:'正在验收', passed:'通过', failed:'命令失败', conflict:'改动冲突',
  stale:'需要重新核对', invalid:'结果无效', interrupted:'服务已中断', skipped:'已跳过',
};

export function CheckStatus({state,count,total}: {state:IntegrationCheck['state']; count:number; total:number}) {
  return <span className="check-status" data-check={state}>
    {count===total?'全批':'部分'}集成验收 · {states[state]}{count!==total && '（'+count+' / '+total+' 项）'}
  </span>;
}

function Result({check,report,select,actions}: {actions:DeliveryActions;check:IntegrationCheck;report:FixBatchReport;select:(id:string)=>void}) {
  const issues = report.items.filter(item=>check.sources.includes(item.id));
  const source = issues.find(item=>item.id===check.source);
  return <div className="check-result">
    <p className="fix-note">{check.automatic?'自动':'手动'} · {new Date(check.started).toLocaleString()}
      {check.ended && check.state!=='skipped' && ' · '+elapsed(check.started,check.ended)}
      {check.exitCode!=null && ' · 退出码 '+check.exitCode}</p>
    {check.state==='running' && <p>开发机正在核对修复、组合改动并运行验收命令。关闭桌面后可以回来查看结果。</p>}
    {check.state==='passed' && <p>已一起验证 {check.sources.length} 项修复，共涉及 {check.count} 个文件。结果仅适用于此次验收的内容。</p>}
    {check.state==='failed' && <p>所选修复一起运行时未通过验收。请核对输出，也可以减少选择后重新验收。</p>}
    {check.state==='conflict' && <>
      <p>有 {check.count} 个文件无法自动合并，未执行命令。以下列出最多 50 个冲突路径。</p>
      <pre>{check.conflicts?.join('\n')}</pre>
    </>}
    {check.state==='stale' && <p>无法确认原修复的内容，未执行命令。请核对对应的工作树和单项报告。</p>}
    {source && <button className="btn small" onClick={()=>select(source.id)}>{source.issue}</button>}
    {check.state==='interrupted' && <p>开发机服务已重启。请先确认原命令已停止，再手动发起验收。</p>}
    {check.state==='skipped' && <p>已取消自动验收或有任务未通过就已结束。</p>}
    {check.detail && <p className="fix-note">{check.detail}</p>}
    <Delivery check={check} report={report} actions={actions}/>
    {check.output && <details><summary>命令输出摘要</summary><pre>{check.output}</pre></details>}
    <details><summary>核对 {issues.length} 项修复和验收命令</summary>
      {issues.map(item=><button className="btn subtle small" key={item.id} onClick={()=>select(item.id)}>{item.issue}</button>)}
      <pre>{report.checkCommand}</pre>
      {check.fingerprint && <p className="fix-note">集成内容指纹 · <code>{check.fingerprint}</code></p>}
    </details>
  </div>;
}

export function IntegrationChecks({report,select,start,skip,actions}: {
  actions:DeliveryActions;
  report:FixBatchReport; select:(id:string)=>void;
  start:(operation:string,ids:string[],command:string)=>Promise<unknown>; skip:(operation:string)=>Promise<unknown>;
}) {
  const [chosen,choose]=useState<string[]>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const request=useRef(crypto.randomUUID());
  const {checks,checkCommand:command}=report;
  if (report.aiAcceptance) return <p className="fix-note">AI 自主验收 · 打开单项报告查看验证方案、修复前后的结果和独立复验记录。本批次未设置集成验收命令。</p>;
  if (command==='') return <p className="fix-note">本批次未指定集成验收命令。可在单项报告中核对并交付。</p>;
  if (!checks || !command) return <p className="fix-note">升级开发机服务后可使用集成验收。</p>;
  const waiting=checks.find(check=>check.state==='waiting');
  const [latest,...previous]=checks.filter(check=>check.state!=='waiting');
  const passed=report.items.filter(item=>item.phase==='passed');
  const running=latest?.state==='running' || checks.some(item=>item.delivery?.state==='creating');
  const ready=report.completed+report.blocked===report.total && passed.length>=2 && !(waiting && passed.length===report.total);
  const selecting=chosen && !running && ready;
  function setSelection(ids?:string[]) {
    request.current=crypto.randomUUID();
    choose(ids);setError('');
  }
  async function act(work:()=>Promise<unknown>) {
    setBusy(true);setError('');
    try { await work(); setSelection(); }
    catch(cause) { setError(explain(cause)); }
    finally { setBusy(false); }
  }
  return <section className="integration" aria-label="集成验收">
    <div className="batch-nav">
      <strong role="status">{selecting ? '选择集成验收范围' : latest ? <CheckStatus state={latest.state} count={latest.sources.length} total={report.total}/> : '集成验收'}</strong>
      {!running && ready && !chosen && <button className="btn small" disabled={busy}
        onClick={()=>setSelection(passed.map(item=>item.id))}>选择修复验收</button>}
    </div>
    {waiting && <div className="integration-wait">
      <span>已安排全批自动验收。所有修复通过后，开发机会再运行一次批次命令。{waiting.delivery?.state==='waiting' && '通过后将自动创建交付工作树。'}</span>
      <button className="btn small" disabled={busy} onClick={()=>act(()=>skip(waiting.id))}>取消自动验收</button>
    </div>}
    {!waiting && !latest && !chosen && <p className="fix-note">{ready?'在临时副本中组合已通过的修复并运行批次命令。':'结束排队和运行后，可选择至少两项已通过的修复一起验收。'}</p>}
    {selecting && chosen && <div className="check-selection">
      <p>已选 {chosen.length} / {report.total} 项。将从本批次的基准提交创建临时副本，组合以下改动，再执行原验收命令。</p>
      {passed.map(item=><label key={item.id} className="lesson-option">
        <input type="checkbox" disabled={busy} checked={chosen.includes(item.id)} onChange={event=>setSelection(
          event.target.checked?[...chosen,item.id]:chosen.filter(id=>id!==item.id))}/>{item.issue}
      </label>)}
      <pre>{command}</pre>
      <p className="fix-note">最长运行 30 分钟。命令以开发机账号运行，输出摘要将保存在开发机上。此操作不会合入分支。</p>
      <div className="tool-buttons">
        <button className="btn primary" disabled={busy || chosen.length<2} onClick={()=>act(()=>start(request.current,chosen,command))}>
          {busy?'正在启动…':'授权并验收 '+chosen.length+' 项'}
        </button>
        <button className="btn" disabled={busy} onClick={()=>setSelection()}>取消</button>
      </div>
    </div>}
    <ErrorLine>{error}</ErrorLine>
    {!selecting && latest && <Result actions={actions} key={latest.id} check={latest} report={report} select={select}/>}
    {!selecting && previous.length>0 && <details className="check-history">
      <summary>以往的验收记录（{previous.length}）</summary>
      {previous.map(check=><details key={check.id}>
        <summary><CheckStatus state={check.state} count={check.sources.length} total={report.total}/> · {new Date(check.started).toLocaleString()}</summary>
        <Result actions={actions} check={check} report={report} select={select}/>
      </details>)}
    </details>}
  </section>;
}
