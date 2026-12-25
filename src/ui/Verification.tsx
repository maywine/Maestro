import { useEffect, useState } from 'react';
import type { CheckEvidence, FixRun, Project, VerificationPlan } from '../core/types.ts';
import type { ProjectAction } from '../core/projectTools.ts';
import { phases } from './fixStatus.ts';
import { api, ErrorLine, explain } from './shared.tsx';

export type Authorize = (key:'approve'|'lab', plan?:VerificationPlan, environment?:string, action?:ProjectAction)=>void;
const kinds = {fix:'修复缺陷',diagnose:'定位问题',regression:'回归验证',review:'独立审阅'};

function Evidence({label,check}:{label:string;check?:CheckEvidence}){
  if(!check)return null;
  return <details className="verification-check">
    <summary>{label} · 退出码 {check.exitCode}</summary>
    <pre>{check.command}</pre>
    <pre>{check.output||'命令没有输出'}</pre>
    <small>版本或内容指纹 <code>{check.fingerprint}</code></small>
  </details>;
}

function LabAuthorization({projectId,run,busy,authorize,settings}:{
  projectId:string; run:FixRun; busy:boolean; authorize:Authorize; settings:()=>void;
}){
  const [actions,setActions]=useState<ProjectAction[]>();
  const [id,setId]=useState('');
  const [error,setError]=useState('');
  const action=actions?.find(item=>item.id===id);
  useEffect(()=>{
    let active=true;
    api.projectActions(projectId).then(items=>{if(active)setActions(items);}).catch(e=>{if(active)setError(explain(e));});
    return ()=>{active=false;};
  },[projectId]);
  return <form className="verify-lab" onSubmit={event=>{
    event.preventDefault();
    if(action&&!busy)authorize('lab',undefined,String(new FormData(event.currentTarget).get('environment')).trim(),action);
  }}>
    <h4>核对本轮实机操作</h4>
    <ErrorLine>{error}</ErrorLine>
    <p>请确认命令会部署或验证本次版本，并核对停机、数据写入和清理范围。历史授权不会沿用。</p>
    <label>环境名称<input name="environment" maxLength={64} required defaultValue={run.planning?.environment} placeholder="如 lab-a"/></label>
    <small>命令可读取 $MAESTRO_ENVIRONMENT。同一开发机账号下的同名环境同时只允许一项验证。请勿填写凭据。</small>
    <label>已保存的项目命令<select required onChange={e=>setId(e.target.value)} value={id}>
      <option value="">选择实机回归命令</option>
      {actions?.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    {action&&<pre>{action.command}</pre>}
    <div className="tool-buttons">
      <button type="submit" className="btn primary" disabled={busy||!action}>授权执行一次</button>
      <button type="button" className="btn" disabled={busy} onClick={settings}>管理项目命令</button>
    </div>
  </form>;
}

export function Verification({run,projectId,busy,authorize,settings,redirect}:{
  run:FixRun; projectId:string; busy:boolean; authorize:Authorize; settings:()=>void; redirect:(project:Project)=>void;
}){
  const [projects,setProjects]=useState<Project[]>([]);
  const plan=run.plan;
  const cross=plan&&plan.repository!=='current';
  const [error,setError]=useState('');
  useEffect(()=>{
    if(!cross)return;
    let active=true;
    api.index().then(index=>{
      if(active)setProjects(index.projects.filter(p=>p.id!==projectId&&p.target===index.projects.find(item=>item.id===projectId)?.target&&
        (p.name===plan.repository||p.cwd.split('/').pop()===plan.repository)));
    }).catch(e=>{if(active)setError(explain(e));});
    return ()=>{active=false;};
  },[cross,projectId,plan?.repository]);
  if(!plan)return null;
  const editable=run.phase==='blocked'&&!run.approved&&!cross;
  const fix=plan.kind==='fix';
  const local=run.localCheck, base=run.baseline;
  return <section className="verify-plan" aria-label="验收方案与证据">
    <h3>{kinds[plan.kind]} · {run.approved?'已确认的方案':cross?'请核对仓库':'验收方案'}</h3>
    {run.request?.acceptance&&<p>原始要求　{run.request.acceptance}</p>}
    <p>{plan.reproduce}</p>
    {plan.external&&<p className="ci-warning">需要实机验证　{plan.external}</p>}
    {run.historyHints?.length ? <details><summary>规划参考的历史测试入口</summary><pre>{run.historyHints.join('\n')}</pre></details>:null}
    {cross&&<div>
      <p>建议仓库　{plan.repository}。重新规划只带入问题和补充要求，原任务保留。</p>
      <ErrorLine>{error}</ErrorLine>
      {run.phase==='blocked'&&projects.map(p=><button type="button" className="btn" disabled={busy} key={p.id} onClick={()=>redirect(p)}>在 {p.cwd} 重新规划</button>)}
    </div>}
    {editable?<form onSubmit={e=>{
      e.preventDefault();
      const data=new FormData(e.currentTarget);
      const field=(key:string)=>String(data.get(key)||'').trim();
      authorize('approve',{...plan,acceptance:field('criteria'),scope:field('scope'),command:String(data.get('command')),
        failure:field('failure'),tests:field('tests')});
    }}>
      <label>验收标准<textarea required name="criteria" defaultValue={plan.acceptance} maxLength={4000}/></label>
      {fix&&<label>允许修改的路径<textarea required className="mono" name="scope" defaultValue={plan.scope} maxLength={2000}/>
        <small>每行一个相对路径。填 . 将允许修改整个项目。</small>
      </label>}
      <label>本地验收命令<textarea required name="command" className="mono" defaultValue={plan.command} readOnly={!!run.request?.command} maxLength={16000}/></label>
      {fix&&<details open={!!(plan.tests||plan.failure)}>
        <summary>基准对照</summary>
        <label>预期失败特征（可选）<input name="failure" defaultValue={plan.failure} maxLength={500}/></label>
        <label>需要叠加到基准的回归文件（可选）<textarea name="tests" className="mono" defaultValue={plan.tests} maxLength={2000}/></label>
        <small>每行一个测试文件。指定后，同一用例必须在原代码上失败，在修复后通过。</small>
      </details>}
      <p className="fix-note">{fix?'命令将在基准和修复版本的独立检出目录运行。每次返修后会复测。':'仅在基准版本运行检查，随后由另一位 Agent 审阅，不会发起代码修复。'}请只授权可信的本地检查。命令以开发机账号执行，输出会提供给 Agent。禁止填写凭据或实机操作。</p>
      <button type="submit" className="btn primary" disabled={busy}>{fix?'确认方案并启动修复':'确认方案并核查'}</button>
    </form>:<>
      <p>{plan.acceptance}</p>
      {plan.failure&&<p>预期失败特征　{plan.failure}</p>}
      {plan.tests&&<pre>{plan.tests}</pre>}
    </>}
    {base&&<h4>验证证据</h4>}
    {fix&&base&&local&&<p>{base.exitCode===0?(local.exitCode===0?'两版均通过，请核对是否覆盖原问题。':'修复后新增失败。'):
      local.exitCode===0?'基准失败，修复后通过。':base.exitCode===local.exitCode&&base.output===local.output?'两版出现相同失败。':'两版均失败，结果存在差异。'}</p>}
    <Evidence label="基准" check={base}/>
    {fix&&<Evidence label="修复后" check={local}/>}
    <Evidence label={'实机 · '+run.planning?.environment} check={run.labCheck}/>
    {run.awaitingLab&&run.phase==='blocked'&&<LabAuthorization {...{projectId,run,busy,authorize,settings}}/>}
    {run.approved&&['passed','blocked','closed'].includes(run.phase)&&<details><summary>回归报告</summary>
      <pre>{[run.issue, phases[run.phase]+' · '+run.steps.at(-1)?.detail, run.gitlab?.url, '基准 '+run.baseHead,
        plan.reproduce, run.acceptance, ...(run.paths||[]), '本地命令 '+run.command,
        plan.external&&'实机要求 '+plan.external, run.planning?.environment&&'目标环境 '+run.planning.environment,
        run.labCheck&&'实机命令 '+run.labCheck.command,
        ...run.steps.filter(s=>['baseline','checking','lab','reviewing'].includes(s.phase))
          .map(step=>[phases[step.phase],step.exitCode!=null?'退出码 '+step.exitCode:'',step.detail].filter(Boolean).join(' '))].filter(Boolean).join('\n')}</pre>
    </details>}
  </section>;
}
