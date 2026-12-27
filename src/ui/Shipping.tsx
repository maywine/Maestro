import { useEffect, useState } from 'react';
import type { Shipment, ShipPolicy } from '../core/automation.ts';
import { MetadataFields } from './DeliveryOptions.tsx';
import { api, ErrorLine, explain } from './shared.tsx';

const stages:Record<string,string>={preflight:'核对发布目标',commit:'本地提交',push:'推送与 MR',trigger:'触发 Jenkins',poll:'跟踪检查',repair:'自动返修',reply:'回复讨论',done:'已结束'};

function Plan({projectId,id,delivery,started,cancel,local,previewMR}: {
  previewMR?:boolean;
  local?:Shipment;
  projectId:string;id:string;delivery:boolean;started:()=>void;cancel:()=>void;
}) {
  const [draft,set]=useState<Shipment>();
  const [error,fail]=useState('');
  const [busy,wait]=useState(false);
  useEffect(()=>{
    let active=true;
    api.shipPreview(projectId,id,delivery).then(row=>{if(active)set(local?{...row,title:local.title,push:true,archive:local.archive}:previewMR && row.repo && !row.pushDisabledReason?{...row,push:true}:row);}).catch(e=>active&&fail(explain(e)));
    return ()=>{active=false;};
  },[projectId,id,delivery]);
  if (!draft) return <div><ErrorLine>{error}</ErrorLine>{!error&&<p role="status">核对工作树和来源版本…</p>}
    <button className="btn small" onClick={cancel}>返回</button></div>;
  const {title,repo,branch,target,remoteKey,push,limit,review,reply,resolve,archive,jenkins,trigger}=draft;
  const pushDisabled=draft.pushDisabledReason||(!repo?'未识别唯一的 GitLab origin，仅支持本地提交':'');
  if(local&&pushDisabled)return <div>
    <p className="fix-note" role="status">{pushDisabled} 已保留原本地提交。</p>
    <button type="button" className="btn small" onClick={cancel}>返回</button>
  </div>;
  const patch=(diff:Partial<ShipPolicy>)=>set({...draft,...diff});
  return <form className="ship-plan project-tools" onSubmit={async event=>{
    event.preventDefault();
    if(busy||push&&pushDisabled)return;
    wait(true);fail('');
    const policy={metadata:push?draft.metadata:undefined,title:title.trim(),repo,remoteKey,branch,target:target.trim(),push,limit:push?limit:0,review:push&&limit>0&&review,
      reply:push&&limit>0&&review&&reply,resolve:push&&limit>0&&review&&reply&&resolve,archive,jenkins:push?jenkins.trim():'',trigger:push&&trigger};
    try{await api.shipStart(projectId,id,delivery,draft.snapshot.fingerprint,policy);started();}
    catch(e){fail(explain(e));}finally{wait(false);}
  }}>
    <fieldset disabled={busy}>
      <strong>核对发布范围</strong>
      <p className="fix-note">基准 {draft.base}</p>
      <details><summary>验收变更 · {draft.count} 个文件{draft.count>200?'，仅列出前 200 项':''}</summary><pre>{draft.paths?.join('\n')}</pre></details>
      <label>提交说明{draft.mr?.url?'':'与新 MR 标题'}<input required readOnly={!!local} maxLength={160} value={title} onChange={e=>patch({title:e.target.value})}/></label>
      <p className="fix-note">{local?'推送此前已签署的本地提交 '+local.commit:'在独立发布分支执行 git commit -s，保留原工作树。每个来源只创建一条发布记录。'}</p>
      {draft.template.aiAcceptance ? <p className="fix-note">本次使用 AI 自主验收。如需回放，提交后请在「历史回放」中添加案例并指定命令。</p> :
        <label className="lesson-option"><input type="checkbox" disabled={!!local} checked={archive} onChange={e=>patch({archive:e.target.checked})}/>提交后自动保存回放案例，预期旧版本退出码为 1</label>}
      <label className="lesson-option"><input type="checkbox" disabled={!!pushDisabled||!!local} checked={push} onChange={e=>patch({push:e.target.checked})}/>
        {pushDisabled||'推送至 '+repo+' 并'+(draft.mr?.url?'更新现有 MR':'创建 GitLab MR')}</label>
      {push && <div className="ship-remote">
        <p>{draft.mr?.url}</p><p>推送分支 <code>{branch}</code></p>
        <label>目标分支<input required readOnly={!!draft.mr?.url} maxLength={240} value={target} onChange={e=>patch({target:e.target.value})}/></label>
        <MetadataFields meta={draft.metadata} change={metadata=>patch({metadata})}/>
        <label>远端自动返修上限<input disabled={!!draft.needsLab} type="number" min={0} max={5} required value={limit} onChange={e=>patch({limit:Number(e.target.value)})}/></label>
        {draft.needsLab?<small>本次修复需要实机验证。远端只监控检查结果，返修后须重新授权实机操作。</small>:<small>0 表示只监控。大于 0 时授权按检查结果自动修复、重新验收、提交并推送至同一分支，沿用原任务的修改范围和验收方式。</small>}
        <details><summary>核对返修范围与验收方式</summary><pre>{draft.template.scope}</pre>{draft.template.aiAcceptance ? <p>AI 自主验收</p> : <pre>{draft.template.command}</pre>}{draft.template.extra&&<pre>{draft.template.extra}</pre>}
          {draft.recheck?.metrics&&<pre>{draft.recheck.metrics}</pre>}
          {draft.recheck?.stages?.map(stage=><pre key={stage.name}>{[stage.name,stage.command,stage.metrics].filter(Boolean).join('\n')}</pre>)}</details>
        <label>Jenkins 任务地址（可选）<input type="url" placeholder="https://ci.example.com/job/test/" value={jenkins} onChange={e=>patch({jenkins:e.target.value,trigger:false})}/></label>
        {jenkins&&<label className="lesson-option"><input type="checkbox" checked={trigger} onChange={e=>patch({trigger:e.target.checked})}/>每次推送后用 GIT_COMMIT 参数触发此任务</label>}
        {limit>0&&<>
          <label className="lesson-option"><input type="checkbox" checked={review} onChange={e=>patch({review:e.target.checked,reply:false,resolve:false})}/>把当前版本未解决讨论交给 Agent 返修</label>
          {review&&<label className="lesson-option"><input type="checkbox" checked={reply} onChange={e=>patch({reply:e.target.checked,resolve:false})}/>推送返修提交后在原讨论回复提交号</label>}
          {reply&&<label className="lesson-option"><input type="checkbox" checked={resolve} onChange={e=>patch({resolve:e.target.checked})}/>回复后标记对应讨论已解决</label>}
        </>}
        <p className="ci-warning">仅对可信仓库和评审人启用自动返修。开发机会持续读取远端内容，最终合并由人工批准。</p>
      </div>}
      <ErrorLine>{error}</ErrorLine>
      <div className="tool-buttons">
        <button className="btn primary" disabled={!title.trim()||push&&!!pushDisabled}>{push?'授权提交、推送并跟踪':'确认仅本地提交'}</button>
        <button type="button" className="btn" onClick={cancel}>取消</button>
      </div>
    </fieldset>
  </form>;
}

export function Shipments({projectId,id,delivery=false,select,previewMR=false}:{
  previewMR?:boolean;
  projectId:string; id?:string; delivery?:boolean; select?:(id:string)=>void;
}){
  const [rows,setRows]=useState<Shipment[]>();
  const [editing,edit]=useState(previewMR&&id?id:'');
  const [error,fail]=useState('');
  const [version,refresh]=useState(0);
  const [busy,wait]=useState(false);
  const [opened,open]=useState(!id||previewMR);
  useEffect(()=>{
    if(!opened)return;
    let active=true,timer:ReturnType<typeof setTimeout>;
    async function read(){
      try{
        const list=await api.shipList(projectId);
        if(active) setRows(list.filter(row=>!id||row.id===id));
      }catch(e){if(active)fail(explain(e));}
      finally{if(active)timer=setTimeout(read,4000);}
    }
    void read();
    return ()=>{active=false;clearTimeout(timer);};
  },[id,projectId,version,opened]);
  async function control(row:Shipment,key:'stop'|'continue'|'refresh'|'abandon'){
    wait(true);fail('');
    try{await api.shipControl(projectId,row.id,row.updated,key);refresh(n=>n+1);}
    catch(e){fail(explain(e));}finally{wait(false);}
  }
  const body=<>
    <ErrorLine>{error}</ErrorLine>
    {!rows&&!error&&<p role="status">读取发布记录…</p>}
    {rows?.length===0&&(id ? editing===id?<Plan previewMR={previewMR} projectId={projectId} id={id} delivery={delivery} started={()=>{edit('');refresh(n=>n+1);}} cancel={()=>edit('')}/>:
      <button className="btn small" onClick={()=>edit(id)}>核对提交与发布</button>:<p className="fix-note">在已通过的修复报告或交付工作树中选择「提交与发布」。</p>)}
    {rows?.map(row=><section key={row.id} className="ship-row">
      <div className="batch-nav"><strong>{row.title}</strong><span data-phase={row.stopped?'blocked':row.state==='done'?'passed':''}>{row.stopped&&row.state!=='done'?'已暂停 · ':''}{stages[row.state]}</span></div>
      <p className="lesson-text">{row.detail}</p>
      {row.stopped&&['trigger','push','reply','commit'].includes(row.state)&&<p className="ci-warning">上次操作可能已生效。请先核对分支、MR、讨论和构建记录，继续可能再次发起请求。</p>}
      {row.stopped&&row.state==='preflight'&&!row.busy&&
        (editing===row.id?<Plan projectId={projectId} id={row.id} delivery={delivery} started={()=>{edit('');refresh(n=>n+1);}} cancel={()=>edit('')}/>:
          <button className="btn small" onClick={()=>edit(row.id)}>更正并重新授权</button>)}
      {row.local&&<p className="fix-note">{row.local} · {row.commit}</p>}
      {(row.canPublishCommit||!row.push&&row.state==='done'&&row.commit)&&
        (editing===row.id?<Plan projectId={projectId} id={row.id} delivery={delivery} local={row} started={()=>{edit('');refresh(n=>n+1);}} cancel={()=>edit('')}/>:
          <button className="btn small" onClick={()=>edit(row.id)}>{row.push?'更正目标分支并重新核对':'核对远端并推送已有提交'}</button>)}
      {row.mr?.url&&<p>{row.mr.url}</p>}
      {row.push&&<p>返修 {row.repairs?.length??0} / {row.limit} · {row.branch} → {row.target}</p>}
      {row.checks?.map((c,i)=><p key={i}>{c.name} · {c.state} <small>{c.url}</small></p>)}
      {row.history?.length&&<details><summary>执行记录</summary><pre>{row.history.join('\n')}</pre></details>}
      <div className="tool-buttons">
        {select&&row.repairs?.map((run,i)=><button key={run} className="btn small" onClick={()=>select(run)}>查看第 {i+1} 次返修</button>)}
        {row.state!=='done'&&(row.stopped?<><button className="btn small" disabled={busy||row.busy} onClick={()=>control(row,'continue')}>已核对，继续当前步骤</button>
          <button className="btn small" disabled={busy||row.busy} onClick={()=>control(row,'abandon')}>结束跟踪</button></>:
        <><button className="btn small" disabled={busy} onClick={()=>control(row,'stop')}>本步后暂停</button>
          {row.state==='poll'&&<button className="btn small" disabled={busy||row.busy} onClick={()=>control(row,'refresh')}>立即检查</button>}</>)}
      </div>
    </section>)}
  </>;
  return id?<details open={opened} className="fix-config" onToggle={event=>open(event.currentTarget.open)}><summary>提交与发布</summary>{body}</details>:body;
}
