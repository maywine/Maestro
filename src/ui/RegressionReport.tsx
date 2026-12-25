import {useEffect,useState} from 'react';
import {formatVerificationReport,outcomeNames,verificationReport} from '../core/verificationReport.ts';
import type {FixRun} from '../core/types.ts';
import type {Shipment} from '../core/automation.ts';
import {api,ErrorLine,explain} from './shared.tsx';

export function RegressionReport({projectId,run}:{projectId:string;run:FixRun}){
  const [open,expand]=useState(false);
  const [ship,setShip]=useState<Shipment>();
  const [error,fail]=useState('');
  const [notice,notify]=useState('');
  const [gaps,filter]=useState(false);
  useEffect(()=>{
    if(!open||run.phase!=='passed')return;
    let active=true,timer:ReturnType<typeof setTimeout>;
    async function read(){
      try{
        const rows=await api.shipList(projectId);
        if(active){setShip(rows.find(x=>x.id===run.id));fail('');}
      }catch(e){if(active){setShip(undefined);fail(explain(e));}}
      finally{if(active)timer=setTimeout(read,15000);}
    }
    void read();
    return ()=>{active=false;clearTimeout(timer);};
  },[open,projectId,run.id,run.phase]);
  const report=verificationReport(run,ship);
  async function copy(json=false){
    try{
      await navigator.clipboard.writeText(json?JSON.stringify(report,null,2):formatVerificationReport(report));
      notify(json?'已复制 JSON':'已复制报告');
    }catch(e){notify(explain(e));}
  }
  return <details onToggle={e=>{if(e.currentTarget===e.target)expand(e.currentTarget.open);}}>
    <summary>回归报告与合并建议</summary>
    {open&&<>
      <ErrorLine>{error}</ErrorLine>
      <h4>{report.advice}</h4>
      {report.reasons.map((reason,i)=><p key={i}>{reason}</p>)}
      <p>基准 <code>{report.head}</code></p>
      {report.mr&&<p>{report.mr} · <code>{report.revision}</code></p>}
      {report.checked&&<p>CI 更新于 {new Date(report.checked).toLocaleString()}</p>}
      {report.paths.length>0&&<details><summary>变更路径</summary><pre>{report.paths.join('\n')}</pre></details>}
      <label className="lesson-option"><input type="checkbox" checked={gaps} onChange={e=>filter(e.target.checked)}/>只显示失败和缺少证据的项目</label>
      {report.items.filter(i=>!gaps||!['observed','passed'].includes(i.state)).map((item,i)=><details key={i} className="verification-check">
        <summary><strong data-phase={item.state==='passed'?'passed':item.state==='observed'?'':'blocked'}>{outcomeNames[item.state]}</strong> · {item.name}</summary>
        <p>{item.detail}</p>
        {item.check&&<pre>{[item.check.command,item.check.output,item.check.fingerprint].join('\n')}</pre>}
      </details>)}
      {report.findings.length>0&&<><h4>失败归因</h4><pre>{report.findings.join('\n')}</pre></>}
      {report.environment.length>0&&<><h4>环境操作和影响</h4><pre>{report.environment.join('\n')}</pre></>}
      <p className="fix-note">报告包含命令与输出摘要。对外分享前请核对内容。建议仅适用于所列版本，最终合并由人工批准。</p>
      <div className="tool-buttons">
        <button type="button" className="btn small" onClick={()=>void copy()}>复制报告</button>
        <button type="button" className="btn small" onClick={()=>void copy(true)}>复制 JSON</button>
        <span role="status">{notice}</span>
      </div>
    </>}
  </details>;
}
