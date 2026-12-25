import {useEffect,useState} from 'react';
import type {JointInput,JointPlan,JointRun,Project} from '../core/types.ts';
import {api,Dialog,ErrorLine,explain} from './shared.tsx';
import {useLabs} from './Labs.tsx';
import {phases} from './fixStatus.ts';

const states={team:'协作修复',running:'验证中',failed:'未通过',passed:'通过',interrupted:'已中断'};
function Sources({plan}:{plan:JointPlan}){
  return <>{plan.members.map(m=><section className="verification-check" key={m.alias}>
    <h4>{m.project.name} · {m.alias}</h4>
    {m.fixId&&<p>修复 {m.fixId}</p>}
    {m.refs?.map(r=><p key={r.url}>{r.url} <code>{r.head}</code></p>)}
    {m.tree&&<p>联合文件树 <code>{m.tree}</code></p>}
  </section>)}<pre>{plan.command}</pre></>;
}

export function Joint({project,close,show,back}:{project:Project;close:()=>void;show:(projectId:string,id:string)=>void;back:()=>void}){
  const labs=useLabs(project.id);
  const [projects,setProjects]=useState<Project[]>([]);
  const [runs,setRuns]=useState<JointRun[]>([]);
  const [input,set]=useState<JointInput>();
  const [preview,setPreview]=useState<JointPlan>();
  const [team,setTeam]=useState(false);
  const [busy,wait]=useState(false);
  const [error,fail]=useState('');
  const [revision,refresh]=useState(0);
  useEffect(()=>{
    let active=true,timer:ReturnType<typeof setTimeout>;
    async function read(){
      try{
        const [index,history]=await Promise.all([api.index(),api.jointList(project.id)]);
        if(active){
          setProjects(index.projects.filter(p=>p.target===project.target));
          setRuns(history);
          if(!input&&history.some(r=>r.state==='running'||r.state==='team'&&r.members.some(m=>m.phase!=='closed'&&m.phase!=='passed')))timer=setTimeout(read,4500);
        }
      }catch(e){if(active)fail(explain(e));}
    }
    void read();
    return ()=>{active=false;clearTimeout(timer);};
  },[project.id,revision,!!input]);
  const projectFor=(cwd:string)=>projects.find(p=>p.cwd===cwd);
  function create(collaborate:boolean,run?:JointRun){
    setTeam(collaborate);fail('');setPreview(undefined);
    const members=run?.members.map(m=>({projectId:projectFor(m.project.cwd)?.id||'',alias:m.alias,fixId:m.fixId,references:m.refs?.map(ref=>ref.url)||[]}));
    members?.sort((a,b)=>Number(b.projectId===project.id)-Number(a.projectId===project.id));
    set({name:run?.name||'',command:run?.command||'',members:members||[{projectId:project.id,alias:'MAIN',references:[]}]});
  }
  function update(i:number,patch:Partial<JointInput['members'][number]>){
    if(input)set({...input,members:input.members.map((m,j)=>j===i?{...m,...patch}:m)});
  }
  function previous(){
    fail('');
    if(preview)setPreview(undefined);
    else if(input)set(undefined);
    else back();
  }
  async function submit(){
    if(!input||busy)return;
    wait(true);fail('');
    try{
      if(team)await api.jointFix(project.id,crypto.randomUUID(),input);
      else if(!preview){setPreview(await api.jointPreview(project.id,input));return;}
      else await api.jointStart(project.id,crypto.randomUUID(),preview);
      set(undefined);setPreview(undefined);refresh(n=>n+1);
    }catch(e){fail(explain(e));}finally{wait(false);}
  }
  return <Dialog title={'跨仓库与联合回归 · '+project.name} close={close} wide onEscape={previous}>
    <div className="project-tools fixes">
      <button className="btn subtle" disabled={busy} onClick={previous}>{input?'返回上一步':'返回缺陷修复'}</button>
      <ErrorLine>{error}</ErrorLine>
      {input?<form onSubmit={e=>{e.preventDefault();void submit();}}>
        {preview?<><h3>{preview.name} · 核对版本与命令</h3>
          <Sources plan={preview}/>
          {preview.lab&&<section className="verify-lab">
            <h4>{preview.lab.name} · 实机联合回归</h4><pre>{preview.lab.nodes}</pre>
            <p>{preview.lab.description}</p>
            {preview.lab.restore&&<><p>验证结束后执行恢复命令</p><pre>{preview.lab.restore}</pre></>}
            <label className="lesson-option"><input required type="checkbox"/>已核对实机范围和恢复措施，授权执行一次</label>
          </section>}
          <p className="ci-warning">仅授权可信版本。命令以开发机账号在主项目临时副本中运行，可访问其他副本。不会推送或合并远端分支。</p>
        </>:<>
          <h3>{team?'协作修复':'联合回归'}</h3>
          <label>任务名称<input required maxLength={100} value={input.name} onChange={e=>set({...input,name:e.target.value})}/></label>
          {team?<><label>共同问题<textarea required maxLength={500} value={input.issue||''} onChange={e=>set({...input,issue:e.target.value})}/></label>
            <label>接口约定与分工<textarea maxLength={3000} value={input.requirements||''} onChange={e=>set({...input,requirements:e.target.value})}/></label>
            <p>每个仓库独立规划、授权和审阅。会共享验收条件、状态和实现摘要。默认 Codex 修复，Antigravity 审阅，最多返修两次。</p></>:
            <p>选择同一开发机上的多个仓库，或在同一仓库填写多个开放 MR。可加入已通过的修复。合计 2 至 12 个版本。</p>}
          {input.members.map((m,i)=><fieldset className="verify-options" key={i}>
            <legend>{i===0?'主项目':'参与项目 '+(i+1)}</legend>
            <div className="fix-pair">
              <label>项目<select required disabled={i===0} value={m.projectId} onChange={e=>update(i,{projectId:e.target.value,fixId:'',references:[]})}>
                <option value="">请选择</option>{projects.map(p=><option key={p.id} value={p.id}>{p.name} · {p.cwd}</option>)}
              </select></label>
              <label>英文代号<input required pattern="[A-Z][A-Z0-9_]{0,29}" value={m.alias} onChange={e=>update(i,{alias:e.target.value.toUpperCase()})}/></label>
            </div>
            {!team&&<>
              <label>MR 编号或链接（每行一个）<textarea value={m.references.join('\n')} onChange={e=>update(i,{references:e.target.value.split('\n')})}/></label>
              <label>已通过的修复任务 ID<input value={m.fixId||''} onChange={e=>update(i,{fixId:e.target.value.trim()})}/></label>
              <p>副本路径 <code>$MAESTRO_REPO_{m.alias}</code></p>
            </>}
            {i>0&&<button type="button" className="btn small" onClick={()=>set({...input,members:input.members.filter((_,j)=>j!==i)})}>移除项目</button>}
          </fieldset>)}
          <button type="button" className="btn small" disabled={input.members.length>=6||input.members.length>=projects.length}
            onClick={()=>set({...input,members:[...input.members,{projectId:'',alias:'REPO'+(input.members.length+1),references:[]}]})}>添加项目</button>
          {!team&&<><ErrorLine>{labs.error}</ErrorLine><label>测试环境<select value={input.environment||''} onChange={e=>set({...input,environment:e.target.value})}>
            <option value="">仅在临时副本中运行</option>{labs.data?.profiles.map(l=><option key={l.name} value={l.name}>{l.name}</option>)}
          </select></label>
          {input.environment&&<small>部署时使用 $MAESTRO_CANDIDATE 标记组合版本，核对实际部署后输出 MAESTRO_OBSERVED_VERSION 空格 实际标识。</small>}</>}
          {!team&&<label>联合验收命令<textarea className="mono" required maxLength={16000} value={input.command} onChange={e=>set({...input,command:e.target.value})}/></label>}
        </>}
        <div className="tool-buttons"><button className="btn primary" disabled={busy||team&&input.members.length<2}>{busy?'正在核对…':team?'分别生成验收方案':preview?'授权联合回归':'预览组合版本'}</button></div>
      </form>:<>
        <div className="tool-buttons">
          <button className="btn primary" onClick={()=>create(false)}>新建联合回归</button>
          <button className="btn" onClick={()=>create(true)}>跨仓库协作修复</button>
          <button className="btn small" onClick={()=>refresh(n=>n+1)}>刷新</button>
        </div>
        {runs.map(r=><section key={r.id} className="verify-plan">
          <h3>{r.name} · {states[r.state]}</h3>
          <small>{new Date(r.started).toLocaleString()}</small>
          {r.state==='team'?<>
            <p>{r.issue}</p>
            <div className="tool-buttons">{r.members.map(m=><button className="btn" key={m.alias} disabled={!projectFor(m.project.cwd)}
              onClick={()=>show(projectFor(m.project.cwd)!.id,m.fixId!)}>{m.project.name} · {m.phase&&phases[m.phase]}</button>)}</div>
            <button className="btn small" disabled={!r.members.every(m=>m.phase==='passed')} onClick={()=>create(false,r)}>组合已通过的修复</button>
          </>:<><Sources plan={r}/>{r.environment&&<p>环境 {r.environment}</p>}{r.exitCode!=null&&<p>退出码 {r.exitCode}</p>}<pre>{r.detail}</pre>
            {r.state!=='running'&&<button className="btn small" onClick={()=>create(false,r)}>重新核对版本</button>}</>}
        </section>)}
      </>}
    </div>
  </Dialog>;
}
