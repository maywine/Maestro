import {useEffect,useState} from 'react';
import {ArrowLeft,RefreshCw} from 'lucide-react';
import {classify,efficiencySummary,type Efficiency} from '../core/automation.ts';
import type {Project,FixRun} from '../core/types.ts';
import type {LessonOption} from '../core/causes.ts';
import {scannableLessons} from '../core/causes.ts';
import type {ProjectAction} from '../core/projectTools.ts';
import {api,Dialog,ErrorLine,explain} from './shared.tsx';
import {Shipments} from './Shipping.tsx';

export function Decision({projectId,run,value,change}:{
  projectId:string;run:FixRun;value:string;change:(value:string)=>void;
}){
  const [previous,set]=useState<Efficiency[]>([]);
  const reason=run.steps.at(-1)?.detail??'';
  const plan=classify(reason);
  useEffect(()=>{
    let active=true;
    api.efficiency(projectId).then(rows=>{
      if(active)set(rows.filter(row=>row.phase==='passed'&&row.decision&&row.reason&&classify(row.reason).kind===plan.kind).slice(0,3));
    }).catch(()=>{});
    return ()=>{active=false;};
  },[projectId,plan.kind]);
  return <>
    <strong>建议分类 · {plan.kind}</strong>
    <p>{plan.advice}</p>
    <p className="fix-note">继续会在原工作树重新修复和验收，保留已用返修次数。结束会保留代码和会话。</p>
    {previous.length>0&&<details><summary>本项目同类决策</summary>
      {previous.map(item=><div className="decision-example" key={item.id}>
        <strong>{item.issue}</strong><p>{item.decision}</p>
        <button type="button" className="btn small" onClick={()=>change(item.decision!)}>填入后编辑</button>
      </div>)}
    </details>}
    <label>继续执行的说明<textarea name="answer" required maxLength={2000} placeholder="填写处理决定。继续后将重新修复、验收和审阅。" value={value} onChange={e=>change(e.target.value)}/></label>
  </>;
}

export function Minutes({projectId,run}: {projectId:string;run:FixRun}){
  const [message,set]=useState('');
  const [minutes,edit]=useState('');
  useEffect(()=>{
    let live=true;
    api.efficiency(projectId).then(rows=>{
      const item=rows.find(r=>r.id===run.id);
      if(live&&item?.minutes!=null)edit(String(item.minutes));
    }).catch(()=>{});
    return ()=>{live=false;};
  },[projectId,run.id]);
  return <details className="fix-config"><summary>记录人工投入时间</summary>
    <form onSubmit={async e=>{
      e.preventDefault();
      try{await api.effortSave(projectId,run.id,Number(minutes));set('已保存');}catch(cause){set(explain(cause));}
    }}>
      <label>累计投入分钟数<input required min={0} max={60000} type="number" value={minutes} onChange={e=>{edit(e.target.value);set('');}}/></label>
      <button className="btn small">保存</button> <span role="status">{message}</span>
    </form>
  </details>;
}

type Group={project:Project;rows:Efficiency[];error?:string};
const reasons:Record<string,string>={answer:'审批或回答',answerQuestion:'补充回答',steer:'追加说明',stop:'停止',pause:'暂停',close:'结束',resume:'继续',legacy:'旧记录未分类'};
function Dashboard({project,select}:{project:Project;select:(id:string)=>void}){
  const [other,include]=useState(false);
  const [days,range]=useState(30);
  const [version,reload]=useState(0);
  const [groups,set]=useState<Group[]>();
  const [error,fail]=useState('');
  useEffect(()=>{
    let live=true;
    set(undefined);fail('');
    async function read(){
      const projects=other?(await api.index()).projects:[project];
      const rows=await Promise.all(projects.map(async p=>{
        try{return {project:p,rows:await api.efficiency(p.id)};}
        catch(cause){return {project:p,rows:[],error:explain(cause)};}
      }));
      if(live)set(rows);
    }
    read().catch(cause=>live&&fail(explain(cause)));
    return ()=>{live=false;};
  },[project.id,other,version]);
  const all=groups?.flatMap(g=>g.rows)??[];
  const now=Date.now(),span=days*86400000;
  const current=(row:Efficiency)=>row.started>=now-span;
  const stats=efficiencySummary(all.filter(current));
  const prior=efficiencySummary(all.filter(row=>!current(row)&&row.started>=now-span*2));
  return <>
    <div className="batch-nav">
      <label className="lesson-option"><input type="checkbox" checked={other} onChange={e=>include(e.target.checked)}/>统计此桌面的所有项目</label>
      <select className="btn" aria-label="统计周期" value={days} onChange={e=>range(Number(e.target.value))}>{[7,30,90].map(d=><option key={d} value={d}>最近 {d} 天</option>)}</select>
      <button className="btn small" onClick={()=>reload(n=>n+1)}><RefreshCw aria-hidden="true"/>刷新</button>
    </div>
    <ErrorLine>{error}</ErrorLine>
    {!groups&&!error&&<p role="status">读取修复记录…</p>}
    {groups?.map(g=>g.error&&<ErrorLine key={g.project.id}>{g.project.name+' 未计入 · '+g.error}</ErrorLine>)}
    {groups&&<>
      <div className="fix-metrics">
        <div>通过 / 启动<strong>{stats.passed} / {stats.total}</strong></div>
        <div>零介入通过<strong>{stats.zero}</strong></div>
        <div>人工介入<strong>{stats.interventions} 次</strong></div>
        <div>已记录投入<strong>{stats.logged?stats.minutes+' 分':'—'}</strong></div>
      </div>
      <p className="fix-note">上期启动 {prior.total} 项，通过 {prior.passed} 项，人工介入 {prior.interventions} 次。本期 {stats.logged} 项填写投入时间，已完成的审批和决策等待共 {Math.round(stats.wait/60000)} 分钟。各项目按最近 500 项常规任务的启动时间统计。</p>
      <div className="replay-table"><table>
        <thead><tr><th>项目</th><th>启动</th><th>通过</th><th>介入</th><th>投入分钟</th></tr></thead>
        <tbody>{groups.filter(g=>!g.error).map(g=>{
          const s=efficiencySummary(g.rows.filter(current));
          return <tr key={g.project.id}><th>{g.project.name}</th><td>{s.total}</td><td>{s.passed}</td><td>{s.interventions}</td><td>{s.logged?s.minutes:'—'}</td></tr>;
        })}</tbody>
      </table></div>
      <h3>介入原因</h3>
      <p>{Object.entries(stats.reasons).map(([k,n])=>(reasons[k]||k)+' '+n+' 次').join(' · ')||'本期暂无介入记录'}</p>
      <h3>本项目等待决策</h3>
      {groups.find(g=>g.project.id===project.id)?.rows.filter(r=>r.phase==='blocked').map(r=><button key={r.id} className="history-item fix-item" onClick={()=>select(r.id)}>
        <span><strong>{r.issue}</strong><small>{r.reason}</small></span><span data-phase="blocked">{classify(r.reason||'').kind}</span>
      </button>)}
    </>}
  </>;
}

function Prevention({project,select}:{project:Project;select:(id:string)=>void}){
  const [options,set]=useState<LessonOption[]>([]);
  const [auto,enable]=useState(false);
  const [watch,setWatch]=useState<Awaited<ReturnType<typeof api.preventionWatch>>>();
  const [actions,commands]=useState<ProjectAction[]>([]);
  const [error,fail]=useState('');
  const [busy,wait]=useState(false);
  const [note,notify]=useState('');
  const [hits,results]=useState<{option:LessonOption;paths:string[]}[]>([]);
  const [choice,pick]=useState<string>();
  const [actionId,action]=useState('');
  const [request,reset]=useState(()=>crypto.randomUUID());
  const command=actions.find(a=>a.id===actionId);
  const match=hits.find(row=>row.option.id===choice);
  useEffect(()=>{
    let live=true;
    Promise.all([api.lessonOptions(project.id),api.projectActions(project.id),api.collectionSetting(project.id)]).then(([items,commandsList,setting])=>{
      if(live)enable(setting);
      if(live){set(items);commands(commandsList);}
    }).catch(cause=>live&&fail(explain(cause)));
    return ()=>{live=false;};
  },[project.id]);
  useEffect(()=>{
    let live=true;
    let previous=0;
    const read=()=>api.preventionWatch(project.id).then(state=>{
      if(!live)return;
      setWatch(state);
      if(state.time && state.time>previous){
        previous=state.time;results(state.matches);notify('自动检查发现 '+state.matches.length+' 条可能适用的建议。');
      }
    }).catch(e=>live&&fail(explain(e)));
    void read();
    const timer=setInterval(read,6000);
    return ()=>{live=false;clearInterval(timer);};
  },[project.id]);
  async function collect(){
    wait(true);fail('');
    try{const count=await api.collectLessons(project.id);set(await api.lessonOptions(project.id));notify('已收录 '+count+' 条本项目建议，默认不共享。');}
    catch(cause){fail(explain(cause));}finally{wait(false);}
  }
  async function scan(){
    wait(true);fail('');pick(undefined);results([]);notify('');
    try{
      const matches=[];
      const {valid,warning}=scannableLessons(options);
      for(const option of valid){
        const rows=await api.preventionScan(project.id,option);
        const paths=[...new Set(rows.map(row=>row.path))];
        if(paths.length)matches.push({option,paths});
      }
      matches.sort((a,b)=>b.paths.length-a.paths.length);
      results(matches);notify(warning+'发现 '+matches.length+' 条可能适用的建议。请核对触发条件。');
    }catch(cause){fail(explain(cause));}finally{wait(false);}
  }
  return <>
    <p>从通过验收的修复总结中提取完整的预防建议。检查项目时，仅将下方关键词发送到本项目开发机，搜索 HEAD 中已提交的文件。</p>
    <label className="lesson-option"><input type="checkbox" checked={auto} onChange={async event=>{
      try{enable(await api.collectionSetting(project.id,event.target.checked));}catch(e){fail(explain(e));}
    }}/>桌面运行时每分钟自动收录本项目的完整修复经验，仅保存在本机</label>
    <label className="lesson-option"><input type="checkbox" checked={!!watch?.watching} onChange={async e=>{
      try{setWatch(await api.preventionWatch(project.id,e.target.checked));}catch(cause){fail(explain(cause));}
    }}/>每 30 分钟用本项目和共享建议的关键词检查此项目，仅推荐，修复前需确认</label>
    {watch?.time&&<small>最近自动检查 · {new Date(watch.time).toLocaleString()}</small>}
    <ErrorLine>{watch?.error}</ErrorLine>
    <div className="tool-buttons">
      <button className="btn" disabled={busy} onClick={collect}>收录修复经验</button>
      <button className="btn primary" disabled={busy||!options.length} onClick={scan}>检查本项目</button>
    </div>
    <details><summary>可用建议与关键词 · {options.length}</summary>
      {options.map(o=><p key={o.id}>{o.local?'本项目':'跨项目'} · {o.cause} · {o.keywords}</p>)}
    </details>
    <p role="status">{busy?'正在处理…':note}</p><ErrorLine>{error}</ErrorLine>
    {hits.map(row=><button className="history-item fix-item" key={row.option.id} onClick={()=>{pick(row.option.id);reset(crypto.randomUUID());}}>
      <span><strong>{row.option.cause}</strong><small>{row.option.local?'本项目':'跨项目'} · {row.option.prevention}</small></span>
      <span>{row.paths.length} 个文件</span>
    </button>)}
    {match&&<form className="replay-origin" key={match.option.id} onChange={()=>reset(crypto.randomUUID())} onSubmit={async e=>{
      e.preventDefault(); if(!command||busy)return;
      const data=new FormData(e.currentTarget);
      wait(true);fail('');
      try{
        const id=await api.fixStart(project.id,request,{issue:'预防性检查 · '+match.option.cause,acceptance:String(data.get('acceptance')),
          scope:[String(data.get('scope')).trim(),String(data.get('testPath')).trim()].join('\n'),testPath:String(data.get('testPath')).trim(),agent:'codex',limit:1,regression:true,command:command.command},command.id,[match.option]);
        select(id);
      }catch(cause){fail(explain(cause));}finally{wait(false);}
    }}>
      <strong>{match.option.cause}</strong>
      <label>回归检查要求<textarea required name="acceptance" maxLength={8000} defaultValue={match.option.prevention+'\n复现风险并增加自动回归测试。无法确认风险时暂停。'}/></label>
      <label>授权路径（按需删减）<textarea required name="scope" maxLength={2000} defaultValue={match.paths.slice(0,8).join('\n')}/></label>
      <label>一并授权的回归测试文件<input name="testPath" required maxLength={300} placeholder="例如 test/pagination.test.ts"/></label>
      <label>验收命令<select required value={actionId} onChange={e=>action(e.target.value)}><option value="">选择可信的项目命令</option>{actions.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      {command&&<pre>{command.command}</pre>}
      <p>Codex 调查与修复，Antigravity 审阅，最多返修一次。Agent 和命令沿用开发机权限。</p>
      <button className="btn primary" disabled={!command||busy}>授权并启动预防性修复</button>
    </form>}
  </>;
}

export function Operations({project,back,close,select}:{project:Project;back:()=>void;close:()=>void;select:(id:string)=>void}){
  const [page,show]=useState('发布跟踪');
  return <Dialog title={'交付与效率 · '+project.name} wide onEscape={back} close={close}>
    <div className="fixes operations project-tools">
      <button className="btn subtle" onClick={back}><ArrowLeft aria-hidden="true"/>返回缺陷修复</button>
      <div className="tool-buttons">{['发布跟踪','异常与效率','预防性检查'].map(name=><button key={name} className="btn small" aria-pressed={name===page} onClick={()=>show(name)}>{name}</button>)}</div>
      {page==='发布跟踪'?<Shipments projectId={project.id} select={select}/>:page==='异常与效率'?<Dashboard project={project} select={select}/>:<Prevention project={project} select={select}/>}
    </div>
  </Dialog>;
}
