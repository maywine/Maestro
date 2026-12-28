import { useState } from 'react';
import type { Project, Session, Worktree } from '../core/types.ts';
import { agents, api, Dialog, ErrorLine, sessionStatus, useRead } from './shared.tsx';
import { phases, terminal } from './fixStatus.ts';

export function TaskBoard({ project, sessions, trees, open, show, fix, close }: {
  project: Project; sessions: Session[]; trees: Worktree[]; open: (id:string)=>void;
  show: (page:string)=>void; fix:(id:string)=>void; close:()=>void;
}) {
  const [query,setQuery]=useState('');
  const [active,setActive]=useState(false);
  const [tasks,error]=useRead(refresh=>{
    const timer=setInterval(refresh,5000);
    return ()=>clearInterval(timer);
  },async()=>Promise.all([api.fixList(project.id),api.routineList(project.id)]),[project.id]);
  const [fixes,routines]=tasks??[[],[]];
  const matches=(...fields:string[])=>fields.join(' ').toLowerCase().includes(query.trim().toLowerCase());
  const groups=[{id:'',branch:'项目目录',cwd:project.cwd},...trees.filter(t=>t.status==='open'||sessions.some(s=>s.worktree?.id===t.id))]
    .map(tree=>({tree,items:sessions.filter(s=>(s.worktree?.id??'')===tree.id &&
      (!active||s.state!=='idle'||s.queue?.length||s.outcome==='failed') &&
      matches(s.title,tree.cwd,tree.branch,agents[s.agent],sessionStatus(s)))}))
    .filter(({items,tree})=>items.length||!active&&matches(tree.cwd,tree.branch));
  const pending=fixes.filter(f=>!sessions.some(s=>s.fixId===f.id)&&(!active||!terminal(f))&&matches(f.issue,phases[f.phase]));
  const plans=routines.filter(r=>!active&&matches(r.name,r.prompt));
  return <Dialog title={'任务中心 · '+project.name} close={close} wide>
    <div className="tool-buttons">
      <button className="btn primary" onClick={()=>show('session')}>新建会话</button>
      <button className="btn" onClick={()=>show('trees')}>管理工作树</button>
      <button className="btn" onClick={()=>show('routines')}>项目任务</button>
      <button className="btn" onClick={()=>show('flows')}>工作流</button>
      <button className="btn" onClick={()=>fix('')}>缺陷修复</button>
    </div>
    <label>查找工作树或任务<input autoFocus type="search" value={query} onChange={e=>setQuery(e.target.value)} placeholder="分支、目录、Agent 或任务名称"/></label>
    <label><input type="checkbox" checked={active} onChange={e=>setActive(e.target.checked)}/> 只看进行中和待处理</label>
    <ErrorLine>{error}</ErrorLine>
    {groups.map(({tree,items})=><section key={tree.id} className="board-group">
      <header><strong>{tree.branch}</strong> <code>{tree.cwd}</code></header>
      {items.map(s=><div key={s.id} className="inbox-row">
        <button className="history-item" onClick={()=>open(s.id)}><strong>{s.title}</strong>
          <small>{agents[s.agent]} · {sessionStatus(s)}{s.queue?.length?' · 排队 '+s.queue.length:''}</small></button>
        {s.fixId&&<button className="btn small" onClick={()=>fix(s.fixId!)}>{s.fixPhase?phases[s.fixPhase]:'修复报告'}</button>}
      </div>)}
      {!items.length&&<small>没有匹配的会话</small>}
    </section>)}
    {pending.map(f=><button className="history-item" key={f.id} onClick={()=>fix(f.id)}>{f.issue}<small>{phases[f.phase]}</small></button>)}
    {plans.map(r=><button className="history-item" key={r.id} onClick={()=>show('routines')}>{r.name}<small>{r.minutes?'每 '+r.minutes+' 分钟':'手动执行'}</small></button>)}
    {!groups.length&&!plans.length&&!pending.length&&<p role="status">{tasks?'没有匹配的任务':'正在读取任务…'}</p>}
  </Dialog>;
}
