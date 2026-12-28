import {useState} from 'react';
import type {Project,Agent} from '../core/types.ts';
import {agents,api,Dialog,ErrorLine,explain,useRead} from './shared.tsx';

import {labels,type StepInput} from '../core/workflows.ts';
export function Workflows({project,close,open}:{project:Project;close:()=>void;open:(id:string)=>void}){
  const [steps,set]=useState<StepInput[]>([{prompt:'',agent:'codex',depends:[]}]);
  const [parallel,limit]=useState(1);
  const [busy,pending]=useState(false);
  const [error,report]=useState('');
  const [revision,refresh]=useState(0);
  const [operation,identify]=useState(()=>crypto.randomUUID());
  const [runs,problem]=useRead(read=>{
    const timer=setInterval(read,2500);
    return ()=>clearInterval(timer);
  },()=>api.workflows(project.id),[project.id,revision]);
  function update(i:number,changes:Partial<StepInput>){
    set(steps.map((step,index)=>index===i?{...step,...changes}:step));
  }
  async function start(){
    pending(true);report('');
    try{
      await api.startWorkflow(project.id,operation,{steps,parallel});
      identify(crypto.randomUUID());refresh(n=>n+1);
      set([{prompt:'',agent:'codex',depends:[]}]);
    }catch(e){report(explain(e));}finally{pending(false);}
  }
  return <Dialog title={'工作流 · '+project.name} close={close} wide>
    <form className="project-tools" onChange={()=>identify(crypto.randomUUID())} onSubmit={e=>{e.preventDefault();void start();}}>
      <p>每个步骤建立独立会话，所有步骤共用项目目录。仅在文件和测试资源互不冲突时提高并发数。</p>
      <fieldset disabled={busy}>
        {steps.map((step,i)=><section key={i} className="board-group">
          <header>步骤 {i+1}<select aria-label={'步骤 '+(i+1)+' 的 Agent'} value={step.agent} onChange={e=>update(i,{agent:e.target.value as Agent})}>
            {Object.entries(agents).map(([id,name])=><option key={id} value={id}>{name}</option>)}
          </select></header>
          <label>任务<textarea required maxLength={8000} value={step.prompt} onChange={e=>update(i,{prompt:e.target.value})}/></label>
          {!!i&&<div className="tool-buttons">依赖步骤 {steps.slice(0,i).map((_,j)=><label key={j}><input type="checkbox" checked={step.depends.includes(j+1)}
            onChange={e=>update(i,{depends:e.target.checked?[...step.depends,j+1]:step.depends.filter(n=>n!==j+1)})}/>{j+1}</label>)}</div>}
        </section>)}
        <div className="tool-buttons">
          <button type="button" className="btn" disabled={steps.length>=20} onClick={()=>set([...steps,{prompt:'',agent:'codex',depends:[steps.length]}])}>添加步骤</button>
          <button type="button" className="btn" disabled={steps.length===1} onClick={()=>set(steps.slice(0,-1))}>移除末步</button>
          <label>并发数<select value={parallel} onChange={e=>limit(Number(e.target.value))}>{[1,2,3].map(n=><option key={n}>{n}</option>)}</select></label>
          <button className="btn primary">授权并启动</button>
        </div>
      </fieldset>
    </form>
    <ErrorLine>{problem||error}</ErrorLine>
    {runs?.map(run=><section key={run.id} className="board-group"><header>{run.done?'已结束':'进行中'} · {run.id.slice(0,8)}</header>
      {run.steps.map((step,i)=><button className="history-item" disabled={!step.session} key={i} onClick={async()=>{
        try{open((await api.viewHostSession(project.target,step.session!)).id);}catch(e){report(explain(e));}
      }}><strong>{i+1} · {step.prompt.slice(0,100)}</strong><small>{agents[step.agent]} · {labels[step.status]}{step.depends?.length?' · 依赖 '+step.depends.join('、'):''}</small></button>)}
    </section>)}
  </Dialog>;
}
