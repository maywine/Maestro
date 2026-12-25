import { useState } from 'react';
import { Shipments } from './Shipping.tsx';
import { GitBranch } from 'lucide-react';
import { deliverySummary, type DeliveryInfo, type FixBatchReport, type IntegrationCheck } from '../core/fixBatches.ts';
import { api, ErrorLine, explain } from './shared.tsx';

export interface DeliveryActions {
  projectId:string;
  refresh:()=>void;
  visit:(session:string)=>void;
}

export const deliveryStates:Record<DeliveryInfo['state'],string> = {
  waiting:'已安排自动创建交付工作树', creating:'正在创建交付工作树', ready:'已创建交付工作树',
  failed:'交付工作树创建失败', interrupted:'交付中断', cleaned:'已清理交付工作树', skipped:'已跳过交付',
};

export function Delivery({check,report,actions}: {
  check:IntegrationCheck; report:FixBatchReport; actions:DeliveryActions;
}) {
  const [confirm,setConfirm]=useState(false);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const delivery=check.delivery;
  const tree=delivery?.tree;
  const issues=report.items.filter(item=>check.sources.includes(item.id));
  const creating=report.checks?.some(item=>item.delivery?.state==='creating' || item.state==='running');
  async function act(action:'create'|'verify'|'copy') {
    if (busy || !check.fingerprint) return;
    setError(''); setMessage(''); setBusy(true);
    try {
      const args=[actions.projectId,report.id,check.id,check.fingerprint] as const;
      if (action==='create') {
        await api.fixBatchDeliver(...args);
        setConfirm(false);
        actions.refresh();
      } else {
        if (!await api.fixDeliveryVerify(...args)) throw new Error('无法核对交付内容。');
        if (action==='copy') await navigator.clipboard.writeText(deliverySummary(report,check));
        setMessage(new Date().toLocaleTimeString()+' · 与验收记录一致'+(action==='copy'?'，已复制交付摘要':''));
      }
    } catch (cause) {
      setError(explain(cause).replace('未知的服务请求','请升级开发机服务后再创建交付工作树'));
    } finally { setBusy(false); }
  }
  if (check.state!=='passed' || !check.fingerprint) return null;
  return <section className="delivery" aria-label="交付工作树">
    {delivery && <strong role="status" data-check={delivery.state}><GitBranch size={15} aria-hidden="true"/>{deliveryStates[delivery.state]}</strong>}
    {delivery?.detail && <p className="fix-note">{delivery.detail}</p>}
    {delivery?.state==='creating' && <p className="fix-note">正在核对来源和集成内容。关闭桌面后，开发机会继续创建。</p>}
    {delivery?.state==='cleaned' && <p className="fix-note">如需再次创建，请重新集成验收。</p>}
    {delivery?.state==='ready' && tree && <>
      <p className="fix-note">本地分支</p><code>{tree.branch}</code>
      <p className="fix-note">工作目录</p><code>{tree.cwd}</code>
      <div className="tool-buttons">
        {delivery.session && <button className="btn small primary" onClick={()=>actions.visit(delivery.session!)}>打开交付会话</button>}
        <button className="btn small" disabled={busy} onClick={()=>act('verify')}>核对当前内容</button>
        <button className="btn small" disabled={busy} onClick={()=>act('copy')}>核对并复制摘要</button>
      </div>
      <Shipments projectId={actions.projectId} id={check.id} delivery/>
      <p className="fix-note">摘要包含缺陷标题、基准提交、分支和验收信息。复制前会核对工作树，不会重新运行命令。</p>
    </>}
    {(!delivery || delivery.state==='failed' || delivery.state==='interrupted') &&
      (confirm ? <div className="delivery-confirm">
        <p>将从批次基准创建独立分支，带入本次通过的 {issues.length} / {report.total} 项修复。</p>
        <ul>{issues.map(item=><li key={item.id}>{item.issue}</li>)}</ul>
        <p className="fix-note">系统重新核对内容并创建交付会话。改动保留为未提交状态，不推送、不合并。来源变化时停止。</p>
        <div className="tool-buttons">
          <button className="btn small primary" disabled={busy || creating} onClick={()=>act('create')}>确认创建</button>
          <button className="btn small" disabled={busy} onClick={()=>{setConfirm(false);setError('');}}>取消</button>
        </div>
      </div> : <button className="btn small" disabled={busy || creating} onClick={()=>setConfirm(true)}>
        {delivery?'重试创建交付工作树':'创建交付工作树'}
      </button>)}
    {(busy || message) && <p className="fix-note" role="status">{busy?'正在核对…':message}</p>}
    <ErrorLine>{error}</ErrorLine>
  </section>;
}
