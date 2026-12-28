import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, GitBranch, Plus, RefreshCw } from 'lucide-react';
import { batchIssues, summarizeBatch } from '../core/fixBatches.ts';
import type { BatchAction, BatchIssue, FixBatch, FixBatchBase, FixBatchPlan, FixBatchReport } from '../core/fixBatches.ts';
import type { ProjectAction } from '../core/projectTools.ts';
import type { Agent, Project } from '../core/types.ts';
import { agents, api, Dialog, ErrorLine, explain } from './shared.tsx';
import { deliveryStates } from './Delivery.tsx';
import { CheckStatus, IntegrationChecks } from './IntegrationChecks.tsx';
import { Solutions } from './Solutions.tsx';
import { elapsed, phases } from './fixStatus.ts';
import { FixAcceptance, defaultAcceptance, type AcceptanceMode } from './FixAcceptance.tsx';

function BatchBase({base}: {base: FixBatchBase}) {
  return <p className="batch-base"><GitBranch size={15} aria-hidden="true"/>{base.branch.replace(/^refs\/heads\//,'') || '分离的 HEAD'} · <code>{base.head}</code></p>;
}

function BatchEditor({projectId,actions,cancel,started}: {
  projectId: string; actions: ProjectAction[]; cancel: () => void; started: (id:string) => void;
}) {
  const [plan,setPlan] = useState<FixBatchPlan>();
  const [mode,setMode] = useState<AcceptanceMode>('ai');
  const planning = mode==='plan';
  const manual = mode==='manual';
  const aiAcceptance = mode==='ai';
  const [actionId,setAction] = useState('');
  const [pending,setPending] = useState(false);
  const [error,setError] = useState('');
  const changed = useRef(new Map<string,Partial<BatchIssue>>());
  const request = useRef(crypto.randomUUID());
  const action = actions.find(item=>item.id===actionId);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(()=>{ heading.current?.focus(); },[!!plan]);

  async function submit(data:FormData) {
    if (pending || manual&&!action) return;
    setPending(true);
    setError('');
    try {
      if (plan) {
        const items = plan.items.map(item=>({...item,scope:item.scope.trim(),acceptance:item.acceptance.trim()}));
        const empty = items.findIndex(item=>!item.scope || !item.acceptance);
        if (!planning && empty!==-1) throw new Error('请填写第 '+(empty+1)+' 项的验收条件和允许修改的路径。');
        started(await api.fixBatchStart(projectId,request.current,{...plan,items},action?.id||''));
        return;
      }
      const field = (name:string)=>String(data.get(name) ?? '').trim();
      if (!field('name')) throw new Error('请填写批次名称。');
      if (!planning && !field('scope')) throw new Error('请填写允许修改的路径。');
      if (manual && !field('acceptance')) throw new Error('请填写默认验收条件。');
      const items = batchIssues(field('issues'),field('acceptance') || (aiAcceptance ? defaultAcceptance : ''),field('scope')).map(item=>({...item,...changed.current.get(item.issue)}));
      const base = await api.fixBatchBase(projectId);
      setPlan({name:field('name'),parallel:Number(field('parallel')),agent:field('agent') as Agent,
        limit:Number(field('limit')),command:action?.command||'',aiAcceptance,automatic:planning,base,items});
    } catch (cause) { setError(explain(cause).replace('未知的服务请求','请升级开发机上的 Maestro 服务以使用所选验收方式')); }
    finally { setPending(false); }
  }

  function update(item:BatchIssue,key:'acceptance'|'scope',value:string) {
    if (!plan) return;
    const edits = {...changed.current.get(item.issue),[key]:value};
    changed.current.set(item.issue,edits);
    setPlan({...plan,items:plan.items.map(entry=>entry===item ? {...item,...edits} : entry)});
  }

  return <form className="project-tools fix-form" onChange={()=>{request.current=crypto.randomUUID();}}
    onSubmit={event=>{event.preventDefault(); void submit(new FormData(event.currentTarget));}}>
    <h3 tabIndex={-1} ref={heading}>{plan?'2 / 2 · 核对 '+plan.items.length+' 项修复':'1 / 2 · 新建批次'}</h3>
    <fieldset className="replay-inputs" hidden={!!plan} disabled={pending || !!plan}>
      <p className="fix-note">每项修复从同一提交创建独立工作树。请只安排互不依赖的缺陷。关闭桌面后，开发机将继续派发任务。</p>
      <label>批次名称<input name="name" required maxLength={80} placeholder="例如，分页回归问题"/></label>
      <label>缺陷描述或 Jira 链接<textarea name="issues" rows={4} required placeholder={'TEST-1 翻页时记录重复\nTEST-2 筛选后总数有误'}/>
        <small>每行一条，共 2 至 20 条。空行会跳过。</small>
      </label>
      <FixAcceptance mode={mode} hasCommands={!!actions.length} batch change={next=>{
        setMode(next);
        setAction('');
      }}/>
      {planning&&<p className="fix-note">为每个问题单独生成方案和测试命令。可在待处理中逐项授权。批次命令只用于组合改动后的集成验收。</p>}
      <label>{planning?'默认补充要求（可选）':manual?'默认验收条件':'默认验收条件（可选）'}<textarea name="acceptance" required={manual} maxLength={8000} placeholder={aiAcceptance ? defaultAcceptance : '写明预期结果和回归检查。下一步可以按项修改。'}/></label>
      <label>默认允许修改的路径{planning?"（可选）":""}<textarea name="scope" className="mono" required={!planning} maxLength={2000} placeholder={'src/api\ntest/api'}/>
        <small>每行一个项目相对路径。填 . 允许整个项目。</small>
      </label>
      <div className="fix-pair">
        <label>修复与审阅顺序<select name="agent">
          <option value="codex">Codex → Antigravity</option>
          <option value="agy">Antigravity → Codex</option>
        </select></label>
        {!aiAcceptance && <label>{planning?"批次集成验收命令（可选）":"验收命令"}<select value={actionId} required={!planning} onChange={event=>setAction(event.target.value)}>
          <option disabled={!planning} value="">{planning?"不安排集成验收":"选择项目命令"}</option>
          {actions.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
        <label>每项自动返修上限<input name="limit" type="number" min={0} max={5} required defaultValue={2}/></label>
        <label>批次并发数<select name="parallel">
          {[1,2,3].map(count=><option value={count} key={count}>{count} 项</option>)}
        </select></label>
      </div>
      <p className="fix-note">共用端口、数据库或测试环境时，请选择 1 项。此前逐项编辑过的条件和路径会保留。</p>
    </fieldset>
    {plan && <fieldset className="replay-inputs" disabled={pending}>
      <div className="replay-origin">
        <strong>{plan.name}</strong>
        <BatchBase base={plan.base}/>
        <p>{agents[plan.agent]} 修复 · {agents[plan.agent==='agy'?'codex':'agy']} 审阅 · 每项最多返修 {plan.limit} 次 · 并发 {plan.parallel} 项</p>
        {plan.command&&<pre>{plan.command}</pre>}
        <p>{aiAcceptance?'AI 自主验收。展开单项可修改验收条件和授权路径。若要组合验证，请返回选择「逐项规划验收」或「共用指定命令」并设置集成验收命令。':planning?'展开单项可填写补充要求和授权路径。每个任务会分别规划，启动前请核对基准。':'展开单项可修改验收条件和授权路径。所有任务都使用上面的基准和命令。'}</p>
      </div>
      {plan.items.map((item,i)=><details key={item.issue} className="batch-issue">
        <summary>{i+1} · {item.issue}<small>路径　{item.scope.split('\n').join('、') || (planning?'自动规划':'待填写')}</small>
          <small>验收　{item.acceptance || (planning?'自动规划':'待填写')}</small></summary>
        <label>验收条件<textarea maxLength={8000} value={item.acceptance} onChange={e=>update(item,'acceptance',e.target.value)}/></label>
        <label>允许修改的路径<textarea maxLength={2000} className="mono" name="scope" value={item.scope} onChange={e=>update(item,'scope',e.target.value)}/></label>
      </details>)}
      {plan.command&&<label className="lesson-option">
        <input type="checkbox" checked={!!plan.autoCheck} onChange={e=>setPlan({...plan,autoCheck:e.target.checked,autoDeliver:false})}/>
        <span>全部修复通过后自动集成验收
          <small>在临时副本中组合全部改动，额外运行一次上面的命令。遇到冲突或内容变化时停止。不会合入分支。</small>
        </span>
      </label>}
      {plan.autoCheck && <label className="lesson-option delivery-choice">
        <input type="checkbox" checked={!!plan.autoDeliver} onChange={e=>setPlan({...plan,autoDeliver:e.target.checked})}/>
        <span>集成验收通过后自动创建交付工作树
          <small>从批次基准创建独立分支和交付会话，保留通过验收的全部改动。不会启动 Agent 或自动提交。</small>
        </span>
      </label>}
      <p className="fix-note">{!aiAcceptance && '每轮修复后运行已授权的验收命令，最长 30 分钟。'}验收记录保存在开发机上，并提供给 Agent。请核对项目和授权路径。Agent 沿用 CLI 权限，工作树没有沙箱隔离。流程不安排提交、推送或合并。</p>
    </fieldset>}
    <ErrorLine>{error}</ErrorLine>
    <footer className="form-actions">
      <button type="button" className="btn" disabled={pending} onClick={()=>{
        if (!plan) return cancel();
        setError(''); setPlan(undefined);
      }}>{plan?'返回修改':'取消'}</button>
      <button type="submit" className="btn primary" disabled={pending || (manual&&!action)}>
        {plan ? pending?'正在启动…':planning?'开始规划 '+plan.items.length+' 项任务':'授权并启动 '+plan.items.length+' 项修复' : pending?'正在读取基准…':'核对批次'}
      </button>
    </footer>
  </form>;
}

function BatchProgress({batch,overview=false}: {batch:FixBatch;overview?:boolean}) {
  const running=batch.total-batch.queued-batch.completed-batch.blocked;
  return <span className="batch-progress">
    <progress aria-label={batch.name+' 已结束任务'} value={batch.completed} max={batch.total}/>
    <small>已结束 {batch.completed} / {batch.total} · 运行中 {running} · 排队 {batch.queued} · 等待决策 {batch.blocked}
      {batch.paused && ' · 已暂停派发'}</small>
    {overview && batch.checkState && <small className="batch-check-label"><CheckStatus state={batch.checkState} count={batch.checkSize!} total={batch.total}/>
      {batch.deliveryState && ' · '+deliveryStates[batch.deliveryState]}</small>}
  </span>;
}

function BatchDetails({report,change,busy,select,visit,projectId,refresh}: {
  projectId:string; refresh:()=>void;
  report:FixBatchReport; change:(key:BatchAction)=>void; busy:boolean; select:(id:string)=>void; visit:(id:string)=>void;
}) {
  const [confirm,setConfirm] = useState(false);
  const [filter,setFilter] = useState(false);
  const stats=summarizeBatch(report.items);
  const compare=report.items.some(item=>item.candidate);
  const items=filter ? stats.attention : report.items;
  return <>
    <h3>{report.name}</h3>
    <BatchBase base={report.base}/>
    <BatchProgress batch={report}/>
    <div className="fix-metrics">
      <div>验收通过<strong>{stats.passed} / {report.total}</strong></div>
      <div>零介入通过<strong>{stats.autonomous}</strong></div>
      <div>人工介入次数<strong>{stats.interventions}</strong></div>
      <div>待处理任务<strong>{stats.attention.length}</strong></div>
    </div>
    <p className="fix-note">本批次最多同时运行 {report.parallel} 项。等待审批或回答的任务占用并发名额。等待决策的任务会让出名额。</p>
    {report.queued>0 && <div className="tool-buttons">
      <button className="btn small" disabled={busy} onClick={()=>change(report.paused?'resume':'pause')}>{report.paused?'继续派发':'暂停派发'}</button>
      <button className="btn small" disabled={busy} onClick={()=>setConfirm(true)}>取消排队…</button>
      <small>只影响尚未开始的任务。</small>
    </div>}
    {confirm && report.queued>0 && <section className="fix-decision">
      <p>确认取消仍在排队的任务？正在运行和等待决策的任务会保留。取消后无法恢复这些排队任务。</p>
      <div className="tool-buttons">
        <button className="btn" disabled={busy} onClick={()=>setConfirm(false)}>保留队列</button>
        <button className="btn danger" disabled={busy} onClick={()=>{setConfirm(false);change('cancel');}}>确认取消排队</button>
      </div>
    </section>}
    {compare?<section><h3>选择方案查看变更和验收记录</h3>
      <pre>{report.checkCommand}</pre>
      <div className="fix-pair">{report.items.map(item=><button key={item.id} className="history-item" onClick={()=>select(item.id)}>
        <strong>{agents[item.candidate!]} · {phases[item.phase]}</strong>
        <small>{elapsed(item.started,item.ended)} · 返修 {item.reworks} 次 · 人工介入 {item.interventions} 次</small>
        <small>{item.paths?.join('、')||item.reason}</small>
      </button>)}</div>
      <p>在选定方案的报告中单独授权提交。两个方案不会自动合并。</p>
    </section>:<IntegrationChecks report={report} select={select} actions={{projectId,visit,refresh}}
      start={async(operation,ids,command)=>{await api.fixBatchCheck(projectId,report.id,operation,ids,command);refresh();}}
      skip={async operation=>{await api.fixBatchSkipCheck(projectId,report.id,operation);refresh();}}/>}
    {!compare && (stats.overlaps.length>0 || stats.omitted>0) && <details className="batch-overlaps">
      <summary>通过验收的修复中有 {stats.overlaps.length} 个文件被多项任务修改</summary>
      <p>以下路径相对仓库根目录。请在合并前核对改动，分别通过验收的结果仍需一起测试。</p>
      {stats.omitted>0 && <p>每项最多比对 200 个文件，另有 {stats.omitted} 条路径未比对。</p>}
      {stats.overlaps.map(([path,owners])=><div key={path}>
        <code>{path}</code>
        {owners.map(item=><button className="btn subtle small" key={item.id} onClick={()=>select(item.id)}>{item.issue}</button>)}
      </div>)}
    </details>}
    <div className="tool-buttons">
      <button className="btn small" aria-pressed={!filter} onClick={()=>setFilter(false)}>全部 {report.total}</button>
      <button className="btn small" aria-pressed={filter} onClick={()=>setFilter(true)}>待处理 {stats.attention.length}</button>
    </div>
    {!items.length && <p role="status">目前没有需要处理的任务。</p>}
    {items.map(item=><div key={item.id} className="batch-task">
      <button className="history-item fix-item" onClick={()=>select(item.id)}>
        <span><strong>{item.candidate?agents[item.candidate]+' · ':''}{item.issue}</strong><small>返修 {item.reworks} 次 · 人工介入 {item.interventions} 次</small>
          {item.reason && <small className="batch-reason">{item.reason}</small>}</span>
        <span data-phase={item.waiting?'blocked':item.phase}>{item.waiting?'等待确认':item.stopping?'本阶段后暂停':phases[item.phase]}</span>
      </button>
      {item.waiting && <button className="btn small" disabled={busy} onClick={()=>visit(item.waiting!)}>打开会话处理</button>}
    </div>)}
  </>;
}

export function FixBatches({project,id,show,back,select,visit,close}: {
  project:Project; id:string; show:(id:string)=>void; back:()=>void; select:(id:string)=>void;
  visit:(id:string)=>Promise<void>; close:()=>void;
}) {
  const [batches,setBatches]=useState<FixBatch[]>();
  const [report,setReport]=useState<FixBatchReport>();
  const [actions,setActions]=useState<ProjectAction[]>([]);
  const [editing,edit]=useState(false);
  const [comparing,compare]=useState(false);
  const [revision,reload]=useState(0);
  const [error,setError]=useState('');
  const [loadError,setLoadError]=useState('');
  const [busy,setBusy]=useState(false);
  const selected=report?.id===id ? report : undefined;
  useEffect(()=>{
    if (editing) return;
    let active=true, timer:ReturnType<typeof setTimeout>;
    async function read() {
      try {
        if (id) {
          const row=await api.fixBatchReport(project.id,id);
          if (active) setReport(row);
        } else {
          const [rows,commands]=await Promise.all([api.fixBatches(project.id),api.projectActions(project.id)]);
          if (active) { setBatches(rows); setActions(commands); }
        }
        if (active) setLoadError('');
      } catch (cause) {
        if (active) setLoadError(explain(cause).replace('未知的服务请求','请升级开发机上的 Maestro 服务以使用批量修复'));
      } finally {
        if (active) timer=setTimeout(read,3000);
      }
    }
    void read();
    return ()=>{active=false;clearTimeout(timer);};
  },[project.id,id,editing,revision]);

  async function act(work:()=>Promise<unknown>) {
    setBusy(true);setError('');
    try { await work(); }
    catch (cause) { setError(explain(cause)); }
    finally {setBusy(false);reload(n=>n+1);}
  }
  function navigate(next:string) {
    compare(false);edit(false); setReport(undefined);setLoadError('');setError('');show(next);
  }
  function previous() {
    if(comparing)compare(false);
    else if (editing) edit(false);
    else if (id) navigate('');
    else back();
  }
  return <Dialog title={'批量修复 · '+project.name} close={close} wide onEscape={previous}>
    <div className="fixes batches project-tools">
      {comparing?<Solutions projectId={project.id} actions={actions} back={previous} started={navigate}/>:editing ? <BatchEditor projectId={project.id} actions={actions} cancel={previous} started={navigate}/> : <>
        <div className="batch-nav">
          <button className="btn subtle" onClick={previous}><ArrowLeft aria-hidden="true"/>{id?'全部批次':'返回缺陷修复'}</button>
          <button className="btn small" disabled={busy} onClick={()=>reload(n=>n+1)}><RefreshCw aria-hidden="true"/>刷新</button>
        </div>
        <ErrorLine>{error || loadError}</ErrorLine>
        {id ? selected ? <BatchDetails key={selected.id} projectId={project.id} refresh={()=>reload(n=>n+1)} report={selected} busy={busy} select={select} visit={remote=>act(()=>visit(remote))}
          change={key=>act(()=>api.fixBatchChange(project.id,id,selected.revision,key))}/> :
          !loadError && <p role="status">正在读取批次…</p> : batches ? <>
          <div className="tool-buttons">
            <button className="btn primary" onClick={()=>edit(true)}><Plus aria-hidden="true"/>新建批次</button>
            <button className="btn" onClick={()=>compare(true)}>双方案并行</button>
          </div>
          <p className="fix-note">{batches.length?'显示最近 30 个批次和更早的未结束批次。':'点击「新建批次」，粘贴 2 至 20 条独立缺陷。默认由 AI 逐项制定验证方案，无需预先设置测试命令。'}</p>
          {batches.map(batch=><button key={batch.id} className="history-item batch-entry" onClick={()=>navigate(batch.id)}>
            <strong>{batch.name}</strong><small>{new Date(batch.started).toLocaleString()}</small>
            <BatchProgress batch={batch} overview/>
          </button>)}
        </> : !loadError && <p role="status">正在读取批次…</p>}
      </>}
    </div>
  </Dialog>;
}
