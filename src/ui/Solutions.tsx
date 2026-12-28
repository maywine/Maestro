import {useState} from 'react';
import type {FixBatchPlan} from '../core/fixBatches.ts';
import type {ProjectAction} from '../core/projectTools.ts';
import {api,ErrorLine,explain} from './shared.tsx';

export function Solutions({projectId,actions,back,started}:{
  projectId:string;actions:ProjectAction[];back:()=>void;started:(id:string)=>void;
}) {
  const [preview,setPreview]=useState<{plan:FixBatchPlan;operation:string;action:string}>();
  const [error,report]=useState('');
  const [busy,setBusy]=useState(false);
  async function submit(data:FormData){
    setBusy(true);report('');
    try {
      if(preview){
        started(await api.fixBatchStart(projectId,preview.operation,preview.plan,preview.action));
        return;
      }
      const value=(key:string)=>String(data.get(key)??'').trim();
      const action=actions.find(a=>a.id===value('action'));
      if(!action)throw new Error('请在项目设置中添加验收命令。');
      const issue=value('issue'),item={issue,acceptance:value('acceptance'),scope:value('scope')};
      const base=await api.fixBatchBase(projectId);
      setPreview({action:action.id,operation:crypto.randomUUID(),plan:{compare:true,name:'双方案 · '+issue.replace(/\s+/g,' ').slice(0,60),
        base,agent:'codex',command:action.command,limit:1,items:[item,item],parallel:2}});
    }catch(e){report(explain(e));}finally{setBusy(false);}
  }
  return <form className="project-tools" onSubmit={e=>{e.preventDefault();void submit(new FormData(e.currentTarget));}}>
    <h3>同一需求 · 双方案并行</h3>
    <p>Codex 和 Antigravity 各自在独立工作树中实现需求，使用同一命令验收并交叉审阅。每项最多返修一次。请确保命令支持并行执行。</p>
    <fieldset disabled={busy||!!preview}>
      <label>需求<textarea name="issue" required maxLength={500}/></label>
      <label>验收条件<textarea name="acceptance" required maxLength={8000}/></label>
      <label>允许修改的路径<textarea name="scope" required placeholder="每行一个相对路径"/></label>
      <label>验收命令<select name="action" required>{actions.map(a=><option value={a.id} key={a.id}>{a.name}</option>)}</select></label>
    </fieldset>
    {!actions.length&&<p>请先在项目设置添加验收命令。</p>}
    {preview&&<><code>基准 {preview.plan.base.head}</code><pre>{preview.plan.command}</pre></>}
    <ErrorLine>{error}</ErrorLine>
    <footer className="form-actions"><button className="btn" disabled={busy} type="button" onClick={()=>preview?setPreview(undefined):back()}>返回</button>
      <button className="btn primary" disabled={busy||!actions.length}>{preview?'授权并启动两个方案':'核对基准与命令'}</button></footer>
  </form>;
}
