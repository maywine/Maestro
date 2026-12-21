import { useEffect, useState } from 'react';
import { ArrowLeft, Plus, RefreshCw } from 'lucide-react';
import type { ProjectAction } from '../core/projectTools.ts';
import type { Agent, Model, Project, ReplayBatch, ReplayCase, ReplayPlan, ReplayResult, ReplayVariant } from '../core/types.ts';
import { agents, api, Dialog, ErrorLine, explain } from './shared.tsx';
import { compareReplays, elapsed, evaluations, phases, terminal } from './fixStatus.ts';

type Catalog = Awaited<ReturnType<typeof api.replayCatalog>>;
type Version = Awaited<ReturnType<typeof api.replayResolve>>;
const variantLabel = (v: ReplayVariant) => [agents[v.agent],v.model || '默认模型',v.effort,v.solo?'单 Agent':'交叉审阅',v.attempts?'返修上限 '+(v.attempts-1):''].filter(Boolean).join(' · ');
const noModel = (agent: Agent): ReplayVariant => ({agent,model:'',effort:''});

function CaseForm({projectId,actions,saved,cancel}: {
  projectId: string; actions: ProjectAction[]; saved: (id: string) => void; cancel: () => void;
}) {
  const [fixed,setFixed] = useState('');
  const [commits,setCommits] = useState<Awaited<ReturnType<typeof api.replayCommits>>>();
  const [version,setVersion] = useState<Version>();
  const [actionId,setAction] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [id,setId] = useState(() => crypto.randomUUID());
  const action = actions.find(a => a.id === actionId);
  return <form className="project-tools" onChange={() => setId(crypto.randomUUID())} onSubmit={async event => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const field = (key: string) => String(data.get(key) || '').trim();
    const tests = field('tests');
    setError('');
    setBusy(true);
    try {
      if (!version) {
        setVersion(await api.replayResolve(projectId,field('fixed').toLowerCase(),field('before').toLowerCase(),tests));
      } else if (action) {
        saved(await api.replaySave(projectId,{id, fixed:version.fixed, before:version.before, tests,
          expected:Number(field('expected')),issue:field('issue'),acceptance:field('acceptance'),
          scope:field('scope'),command:action.command},action.id));
      }
    } catch (cause) { setError(explain(cause)); }
    finally { setBusy(false); }
  }}>
    <h3>保存历史缺陷</h3>
    <p className="fix-note">选择已修复缺陷的提交，或输入哈希。默认从原修复提交的父提交开始回放。</p>
    <fieldset className="replay-inputs" disabled={busy}>
      <div onChange={() => setVersion(undefined)}>
        {!commits ? <button type="button" className="btn small" onClick={async()=>{
          setBusy(true); setError('');
          try {setCommits(await api.replayCommits(projectId));}
          catch (cause) {setError(explain(cause));}
          finally {setBusy(false);}
        }}>从最近提交选择</button> :
          <label>最近提交<select value={commits.some(c=>c.hash===fixed) ? fixed : ''} onChange={event=>setFixed(event.target.value)}>
            <option value="">选择原修复提交</option>
            {commits.map(c=><option key={c.hash} value={c.hash}>{c.hash.slice(0,9)} · {c.subject}</option>)}
          </select></label>}
        <div className="fix-pair">
          <label>原修复提交<input required autoFocus name="fixed" value={fixed} onChange={event=>setFixed(event.target.value)} pattern="[A-Fa-f0-9]{7,64}" placeholder="至少 7 位哈希"/></label>
          <label>修复前提交（可选）<input name="before" pattern="[A-Fa-f0-9]{7,64}" placeholder="多次提交或合并时填写"/></label>
        </div>
        <label>独立验收文件（可选）<textarea name="tests" rows={2} maxLength={2000} placeholder="例如 test/regression_test.go"/>
          <small>每行一个项目相对路径。仅将原修复版本中的测试文件复制到临时验收目录。</small>
        </label>
      </div>
      {version && <div className="replay-origin">
        <strong>{version.subject}</strong>
        <p>修复前 <code>{version.before}</code></p>
        <p>原修复 <code>{version.fixed}</code></p>
      </div>}
      <div hidden={!version}>
        <label>原始问题<input name="issue" required={!!version} maxLength={500} placeholder="只描述故障现象，不透露原修复方案"/></label>
        <label>复现方法和验收条件<textarea name="acceptance" required={!!version} maxLength={8000}/></label>
        <label>允许修改的路径<textarea name="scope" required={!!version} rows={2} maxLength={2000} placeholder="每行一个项目相对路径，. 表示整个项目"/></label>
        <div className="fix-pair">
          <label>独立验收命令<select value={actionId} required={!!version} onChange={event=>setAction(event.target.value)}>
            <option value="" disabled>选择项目命令</option>
            {actions.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
          </select></label>
          <label>修复前预期退出码<input type="number" required={!!version} name="expected" min={1} max={125} defaultValue={1}/></label>
        </div>
        {action && <pre>{action.command}</pre>}
        <p className="fix-note">原修复和候选修复均须返回 0。保存后案例和命令固定，当前不会运行测试。</p>
      </div>
    </fieldset>
    <ErrorLine>{error}</ErrorLine>
    <div className="tool-buttons">
      <button className="btn primary" disabled={busy}>{busy ? '处理中…' : version ? '保存案例' : '核对版本'}</button>
      <button className="btn" type="button" disabled={busy} onClick={cancel}>取消</button>
    </div>
  </form>;
}

function VariantFields({projectId,slot,variant,change}: {
  projectId: string; slot: number; variant: ReplayVariant; change: (next: ReplayVariant) => void;
}) {
  const [models,setModels] = useState<Model[]>([]);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const model = models.find(m => m.id === variant.model);
  return <fieldset className="replay-variant">
    <legend>配置 {slot ? 'B' : 'A'}</legend>
    <label>修复 Agent<select value={variant.agent} disabled={busy} onChange={event=>{
      change(noModel(event.target.value as Agent)); setModels([]); setError('');
    }}><option value="codex">Codex</option><option value="agy">Antigravity</option></select></label>
    <label>模型<select value={variant.model} onChange={event=>change({...variant,model:event.target.value,effort:''})}>
      <option value="">CLI 默认模型</option>
      {variant.model && !model && <option value={variant.model}>{variant.model}</option>}
      {models.map(m=><option key={m.id} value={m.id}>{m.label}</option>)}
    </select></label>
    <button type="button" className="btn small" disabled={busy} onClick={async()=>{
      setBusy(true); setError('');
      try { setModels(await api.replayModels(projectId,variant.agent)); }
      catch (cause) { setError(explain(cause)); }
      finally { setBusy(false); }
    }}>{busy ? '读取中…' : '读取可用模型'}</button>
    <ErrorLine>{error}</ErrorLine>
    {(model?.efforts.length || variant.effort) ? <label>推理等级<select value={variant.effort} onChange={event=>change({...variant,effort:event.target.value})}>
      <option value="">默认</option>
      {variant.effort && !model?.efforts.includes(variant.effort) && <option value={variant.effort}>{variant.effort}</option>}
      {model?.efforts.map(level=><option key={level} value={level}>{level}</option>)}
    </select></label> : null}
    <label>工作流<select value={variant.solo?'solo':'review'} onChange={e=>change({...variant,solo:e.target.value==='solo'})}>
      <option value="review">{agents[variant.agent === 'agy' ? 'codex' : 'agy']} 独立审阅</option>
      <option value="solo">单 Agent，仅测试和内容复核</option>
    </select></label>
    <label>返修策略<select value={variant.attempts??0} onChange={e=>change({...variant,attempts:Number(e.target.value)})}>
      <option value={0}>使用批次上限</option>
      {[0,1,2,3,4,5].map(n=><option value={n+1} key={n}>最多返修 {n} 次</option>)}
    </select></label>
  </fieldset>;
}

function CaseInfo({item}: {item: ReplayCase}) {
  return <details className="replay-info">
    <summary>核对案例与命令</summary>
    <p>修复前 <code>{item.before}</code></p>
    <p>原修复 <code>{item.fixed}</code></p>
    <pre>{item.acceptance}</pre>
    <p>允许修改 · {item.scope.split('\n').join('、')}</p>
    {item.tests && <p>独立验收文件 · {item.tests.split('\n').join('、')}</p>}
    <p>预期退出码 · {item.expected} → 0</p><pre>{item.command}</pre>
  </details>;
}

function PlanForm({projectId,items,initial,started,archive,cancel}: {
  projectId: string; items: ReplayCase[]; initial?: ReplayPlan; started: (id: string) => void;
  archive: (item: ReplayCase) => Promise<void>; cancel: () => void;
}) {
  const [selected,setSelected] = useState(() => initial?.cases ?? []);
  const [variants,setVariants] = useState(() => initial?.variants ?? [noModel('codex')]);
  const [limit,setLimit] = useState(initial?.limit ?? 0);
  const [id,setId] = useState(() => crypto.randomUUID());
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const active = items.filter(item => !item.archived);
  const chosen = selected.flatMap(id => active.filter(c => c.id === id));
  const duplicate = variants.length === 2 && variants[0].agent === variants[1].agent &&
    variants[0].model === variants[1].model && variants[0].effort === variants[1].effort && !!variants[0].solo===!!variants[1].solo &&
    (variants[0].attempts||limit+1)===(variants[1].attempts||limit+1);
  return <form className="project-tools" onChange={() => setId(crypto.randomUUID())} onSubmit={async event=>{
    event.preventDefault();
    if (busy || duplicate || !chosen.length) return;
    setBusy(true); setError('');
    try {
      started(await api.replayStart(projectId,id,{cases:chosen.map(item=>item.id),variants,limit}));
    } catch (cause) { setError(explain(cause)); }
    finally { setBusy(false); }
  }}>
    <fieldset className="replay-inputs" disabled={busy}>
      <div className="tool-buttons">
        <h3>选择案例 · {chosen.length} / {active.length}</h3>
        <button type="button" className="btn small" onClick={()=>{
          setSelected(chosen.length ? [] : active.slice(0,50).map(c=>c.id));
          setId(crypto.randomUUID());
        }}>{chosen.length ? '清空选择' : active.length > 50 ? '选择前 50 项' : '全选'}</button>
      </div>
      {items.map(item=><div className="replay-case" key={item.id}>
        <label>
          <input type="checkbox" checked={!item.archived && selected.includes(item.id)}
            disabled={item.archived || (!selected.includes(item.id) && chosen.length >= 50)}
            onChange={e=>setSelected(e.target.checked ? [...selected,item.id] : selected.filter(id=>id!==item.id))}/>
          <span>{item.issue}<small>{item.before.slice(0,9)} → {item.fixed.slice(0,9)}</small></span>
        </label>
        <button type="button" className="btn small" onClick={async()=>{
          setBusy(true); setError('');
          try {
            await archive(item);
            setSelected(selected.filter(id=>id!==item.id));
            setId(crypto.randomUUID());
          } catch(cause) {setError(explain(cause));}
          finally {setBusy(false);}
        }}>{item.archived ? '恢复案例' : '归档'}</button>
        <CaseInfo item={item}/>
      </div>)}
      <div className="tool-buttons">
        <h3>运行配置</h3>
        <button type="button" className="btn small" onClick={()=>{
          setId(crypto.randomUUID());
          setVariants(variants.length===2 ? [variants[0]] : [variants[0],noModel(variants[0].agent==='codex' ? 'agy' : 'codex')]);
        }}>{variants.length===2 ? '移除配置 B' : '添加对比配置'}</button>
      </div>
      <div className="fix-pair">
        {variants.map((variant,i)=><VariantFields key={i} slot={i} variant={variant} projectId={projectId}
          change={next=>setVariants(variants.map((old,k)=>i===k ? next : old))}/>)}
      </div>
      {duplicate && <ErrorLine>请使用不同的模型或工作流设置。</ErrorLine>}
      <label>每次回放的自动返修上限<input type="number" required min={0} max={5} step={1} value={limit} onChange={e=>setLimit(Number(e.target.value))}/></label>
      {!!chosen.length && <div className="replay-origin">
        <strong>待执行的命令</strong>
        {[...new Set(chosen.map(c=>c.command))].map(command=><pre key={command}>{command}</pre>)}
        <p>每组配置会在修复前、原修复和候选修复上执行同一条命令。仅授权可信的历史代码和测试。工作树不提供权限隔离。</p>
      </div>}
    </fieldset>
    <ErrorLine>{error}</ErrorLine>
    <div className="tool-buttons">
      <button className="btn primary" disabled={busy || duplicate || !chosen.length}>授权并启动 {chosen.length * variants.length} 次回放</button>
      <button type="button" className="btn" disabled={busy} onClick={cancel}>返回</button>
    </div>
  </form>;
}

function EvaluationSettings({projectId,batch}:{projectId:string;batch:ReplayBatch}){
  const [schedule,set]=useState<Awaited<ReturnType<typeof api.evaluationList>>>();
  const [error,fail]=useState('');
  const [hours,interval]=useState(168);
  const [busy,wait]=useState(false);
  useEffect(()=>{let active=true;api.evaluationList(projectId).then(s=>{if(active)set(s);}).catch(e=>active&&fail(explain(e)));return()=>{active=false;};},[projectId,batch.id]);
  async function save(value:number){
    wait(true);fail('');
    try{await api.evaluationSave(projectId,value?batch.id:schedule!.batch,value);set(await api.evaluationList(projectId));}
    catch(e){fail(explain(e));}finally{wait(false);}
  }
  return <details className="replay-origin"><summary>定期评估 · {schedule?.hours?'每 '+schedule.hours+' 小时':'未启用'}</summary>
    {!!schedule?.hours&&<><p>当前计划使用批次 {schedule.batch.slice(0,8)}，下次运行 {new Date(schedule.due).toLocaleString()}。</p>
      {schedule.latest&&<p>上次评估批次 {schedule.latest.slice(0,8)}</p>}<p>{schedule.detail}</p></>}
    <p>本项目保留一个计划。授权后按本批的案例、命令和模型重复执行，关闭桌面后仍会运行。</p>
    <div className="tool-buttons">
      <select aria-label="周期" className="btn" value={hours} onChange={e=>interval(Number(e.target.value))}>
        <option value={24}>每天</option><option value={168}>每周</option><option value={720}>每 30 天</option>
      </select>
      <button className="btn small" disabled={busy} onClick={()=>save(hours)}>授权使用本批配置{schedule?.hours?'替换计划':''}</button>
      {!!schedule?.hours&&<button className="btn small" disabled={busy} onClick={()=>save(0)}>停止定期评估</button>}
    </div><ErrorLine>{error}</ErrorLine>
  </details>;
}

function Results({projectId,batch,cases,select}: {
  projectId: string; batch: ReplayBatch; cases: ReplayCase[]; select: (id: string) => void;
}) {
  const [runs,setRuns] = useState<ReplayResult[]>([]);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [revision,refresh] = useState(0);
  const [confirm,setConfirm] = useState(false);
  useEffect(()=>{
    let live=true, timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const values=await api.replayResults(projectId,batch.id);
        if (!live) return;
        setRuns(values); setError('');
        if (values.some(run=>!terminal(run))) timer=setTimeout(read,3000);
      } catch (cause) { if (live) setError(explain(cause)); }
    }
    void read();
    return ()=>{live=false;clearTimeout(timer);};
  },[projectId,batch.id,revision]);
  const [category,filter]=useState('');
  const types=new Map(cases.filter(c=>batch.plan.cases.includes(c.id)).map(c=>[c.id,c.scope.split(/[\n/]/)[0]]));
  const paths=[...new Set(types.values())];
  const compared=category?batch.plan.cases.filter(id=>types.get(id)===category):batch.plan.cases;
  const groups=compareReplays({...batch.plan,cases:compared},runs);
  const [rate,price]=useState('');
  const order=[...groups].sort((a,b)=>b.passed-a.passed || (a.interventions??0)-(b.interventions??0) || (a.time??0)-(b.time??0));
  const best=order[0],second=order[1];
  const recommend=second && best.passed>0 && (best.passed>second.passed || best.interventions!==second.interventions || best.time!==second.time);
  const queued=runs.filter(run=>run.phase==='queued').length;
  const valid=runs.filter(run=>run.outcome==='passed' || run.outcome==='failed').length;
  const invalid=runs.filter(run=>run.outcome==='invalid').length;
  return <>
    <ErrorLine>{error}</ErrorLine>
    <div className="tool-buttons">
      <button className="btn small" onClick={()=>refresh(n=>n+1)}><RefreshCw aria-hidden="true"/>刷新结果</button>
      {queued > 0 && (confirm ? <>
        <button className="btn small" disabled={busy} onClick={()=>setConfirm(false)}>继续排队</button>
        <button className="btn small danger" disabled={busy} onClick={async()=>{
          setBusy(true);
          try {await api.replayCancel(projectId,batch.id); setConfirm(false); refresh(n=>n+1);}
          catch (cause) {setError(explain(cause));}
          finally {setBusy(false);}
        }}>确认取消未开始的回放</button>
      </> : <button className="btn small" onClick={()=>setConfirm(true)}>取消排队…</button>)}
    </div>
    <EvaluationSettings projectId={projectId} batch={batch}/>
    {runs.length ? <>
      <p className="fix-note" role="status">共 {runs.length} 次 · 已评分 {valid} · 无效 {invalid} · 排队 {queued} · 等待决策 {runs.filter(r=>r.phase==='blocked').length}</p>
      {paths.length>1&&<label>按首个授权路径比较 <select className="btn small" value={category} onChange={e=>filter(e.target.value)}>
        <option value="">全部模块</option>{paths.map(name=><option key={name} value={name}>{name}</option>)}
      </select></label>}
      <div className="replay-table" tabIndex={0} role="region" aria-label="配置对比">
        <table>
          <thead><tr><th>可比案例</th>{groups.map((group,i)=><th key={i}>配置 {i ? 'B' : 'A'}<small>{variantLabel(group.variant)}</small></th>)}</tr></thead>
          <tbody>
            <tr><th>通过率</th>{groups.map((g,i)=><td key={i}>{g.count ? Math.round(g.passed/g.count*100)+'%（'+g.passed+'/'+g.count+'）' : '—'}</td>)}</tr>
            <tr><th>平均介入</th>{groups.map((g,i)=><td key={i}>{g.interventions?.toFixed(1) ?? '—'}</td>)}</tr>
            <tr><th>平均返修</th>{groups.map((g,i)=><td key={i}>{g.reworks?.toFixed(1) ?? '—'}</td>)}</tr>
            <tr><th>平均用时</th>{groups.map((g,i)=><td key={i}>{g.time == null ? '—' : elapsed(0,g.time)}</td>)}</tr>
            <tr><th>平均修复 tokens</th>{groups.map((g,i)=><td key={i}>{g.tokens == null ? '—' : Math.round(g.tokens).toLocaleString()}</td>)}</tr>
            {Number(rate)>0&&<tr><th>平均估算费用</th>{groups.map((g,i)=><td key={i}>{g.tokens==null?'—':(g.tokens*Number(rate)/1000000).toFixed(4)}</td>)}</tr>}
          </tbody>
        </table>
      </div>
      {second&&<p className="replay-origin">{recommend?'本组 '+best.count+' 个可比案例建议使用配置 '+(best===groups[0]?'A':'B')+' · '+variantLabel(best.variant):'当前样本不足以推荐配置。'} 按通过数、平均介入次数和平均用时依次比较。</p>}
      <label>每百万修复 tokens 的综合单价（可选） <input className="btn small" type="number" min="0" step="any" value={rate} onChange={e=>price(e.target.value)}/></label>
      <p className="fix-note">仅统计所有配置都已评分的案例。用时含对照验证和人工等待，不含排队。用量缺失时显示「—」。</p>
      {compared.map(id=>{
        const item=cases.find(c=>c.id===id);
        return <section key={id} className="replay-group">
          <h3>{item?.issue || id}</h3>
          {item && <CaseInfo item={item}/>}
          {runs.filter(r=>r.caseId===id).map(run=>
            <button key={run.id} className="history-item fix-item" onClick={()=>select(run.id)}>
              <span>配置 {run.slot ? 'B' : 'A'} · {run.model || batch.plan.variants[run.slot].model || '默认模型'} {run.effort}
                <small>{run.phase==='queued' ? '未开始' : elapsed(run.started,run.ended)} · 人工介入 {run.interventions} 次 · 返修 {run.reworks} 次</small>
              </span>
              <span data-phase={run.outcome || run.phase}>{run.stopping ? '本阶段后暂停' : run.outcome ? evaluations[run.outcome] : phases[run.phase]}</span>
            </button>)}
        </section>;
      })}
    </> : !error && <p role="status">正在读取结果…</p>}
  </>;
}

export function Replays({project,initial,close,back,select,settings}: {
  project: Project; initial: string; close: () => void; back: () => void; select: (id: string) => void; settings: () => void;
}) {
  const [catalog,setCatalog] = useState<Catalog>();
  const [actions,setActions] = useState<ProjectAction[]>([]);
  const [selected,setSelected] = useState(initial);
  const [page,setPage] = useState<'results' | 'create' | 'plan'>('results');
  const [error,setError] = useState('');
  const [preset,setPreset] = useState<ReplayPlan>();
  const [revision,refresh] = useState(0);
  const batch=catalog?.batches.find(b=>b.id===selected) ?? catalog?.batches[0];
  useEffect(()=>{
    let live=true;
    Promise.all([api.replayCatalog(project.id),api.projectActions(project.id)]).then(([items,commands])=>{
      if (live) {setCatalog(items); setActions(commands); setError('');}
    }).catch(cause=>{if(live) setError(explain(cause).replace('未知的服务请求','请升级开发机服务以使用历史回放'));});
    return ()=>{live=false;};
  },[project.id,revision]);
  function results() {setPage('results'); setPreset(undefined);}
  function reload() {setCatalog(undefined); refresh(n=>n+1);}
  return <Dialog title={'历史回放 · '+project.name} wide close={close} onEscape={page==='results'?back:results}>
    <div className="fixes replays">
      <ErrorLine>{error}</ErrorLine>
      {error && <button className="btn" onClick={reload}>重新读取</button>}
      {!catalog ? !error && <p role="status">正在读取案例和批次…</p> :
        page==='create' ? <CaseForm projectId={project.id} actions={actions} cancel={results} saved={id=>{
          setPreset({cases:[id],variants:[noModel('codex')],limit:0}); setPage('plan'); reload();
        }}/> :
        page==='plan' ? <PlanForm projectId={project.id} items={catalog.cases} initial={preset} cancel={results}
          archive={async item=>{
            await api.replayArchive(project.id,item.id,!item.archived);
            setCatalog({...catalog,cases:catalog.cases.map(c=>c.id===item.id?{...c,archived:!item.archived}:c)});
          }}
          started={id=>{setSelected(id); results(); reload();}}/> :
        <section className="project-tools">
          <button className="btn subtle" onClick={back}><ArrowLeft aria-hidden="true"/>返回缺陷修复</button>
          <div className="tool-buttons">
            {actions.length ? <button className="btn" onClick={()=>setPage('create')}><Plus aria-hidden="true"/>新建案例</button> :
              <button className="btn" onClick={settings}>在项目设置添加验收命令</button>}
            {!!catalog.cases.length && <button className="btn primary" onClick={()=>setPage('plan')}>选择案例与模型</button>}
            {batch && <button className="btn" onClick={()=>{setPreset(batch.plan); setPage('plan');}}>复用本批配置</button>}
          </div>
          {batch ? <>
            <label>回放批次<select value={batch.id} onChange={event=>setSelected(event.target.value)}>
              {catalog.batches.map(b=><option key={b.id} value={b.id}>{new Date(b.started).toLocaleString()} · {b.plan.cases.length} 个案例 · {b.plan.variants.length} 组配置</option>)}
            </select></label>
            <Results key={batch.id} batch={batch} cases={catalog.cases} projectId={project.id} select={select}/>
          </> : <p className="fix-note">保存一个真实缺陷。Maestro 会先验证修复前失败、原修复通过，再让各组 Agent 从修复前的代码开始。回放结果单独统计。</p>}
        </section>}
    </div>
  </Dialog>;
}
