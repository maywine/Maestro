import { useEffect, useState } from 'react';
import type { CheckComparison, CheckEvidence, FixRun, LabPermit, VerificationStage, Project, VerificationPlan } from '../core/types.ts';
import type { ProjectAction } from '../core/projectTools.ts';
import { DeliveryOptions } from './DeliveryOptions.tsx';
import type { ShipPolicy } from '../core/automation.ts';
import { useLabs } from './Labs.tsx';
import { CapabilityList } from './Capabilities.tsx';
import { RegressionReport } from './RegressionReport.tsx';
import { api, ErrorLine, explain } from './shared.tsx';

export type Authorize = (key:'approve'|'approveDelivery'|'lab'|'planLab'|'executeLab', plan?:VerificationPlan, environment?:string, action?:ProjectAction,permit?:LabPermit,policy?:ShipPolicy)=>void;
const kinds = {fix:'修复缺陷',diagnose:'定位问题',regression:'回归验证',review:'独立审阅'};

export function Comparison({label,diff}:{label:string;diff?:CheckComparison}){
  if(!diff||(!diff.failures.length&&!diff.metrics.length))return null;
  const kinds={new:'新增失败',existing:'基准已有',changed:'原因待确认',absent:'本轮未出现'};
  return <section className="verification-check">
    <h4>{label}</h4>
    {diff.failures.map((entry,i)=><details key={i}><summary>{kinds[entry.category]} · {entry.case}</summary><pre>{entry.reason||'无详细信息'}</pre></details>)}
    {diff.metrics.map(m=><p key={m.name} className={m.regressed?'ci-warning':''}>{m.name}　{m.before} → {m.after} {m.unit} · {m.direction==='lower'?'越低越好':'越高越好'} · 容差 {m.tolerance}% · {m.regressed?'性能退化':'符合要求'}</p>)}
  </section>;
}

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
  const [manual,useManual]=useState(false);
  const [env,setEnv]=useState(run.planning?.environment||'');
  const labs=useLabs(projectId);
  const profile=labs.data?.profiles.find(p=>p.name.toLowerCase()===env.trim().toLowerCase());
  const usage=labs.data?.usage.find(p=>p.name.toLowerCase()===env.trim().toLowerCase());
  const available=labs.data&&!labs.busy&&!labs.error&&(!usage||usage.state==='ready');
  const plan=run.labPlan?.revision===profile?.revision&&run.labPlan?.target===profile?.name?run.labPlan:undefined;
  const dynamic=plan&&!manual;
  const [error,setError]=useState('');
  const action=actions?.find(item=>item.id===id);
  useEffect(()=>{
    let active=true;
    api.projectActions(projectId).then(items=>{if(active)setActions(items);}).catch(e=>{if(active)setError(explain(e));});
    return ()=>{active=false;};
  },[projectId]);
  return <form className="verify-lab" onSubmit={event=>{
    event.preventDefault();
    if(dynamic&&available&&!busy){
      authorize('executeLab',undefined,plan.target,undefined,{revision:plan.revision,restore:plan.restore,planId:plan.id});
      return;
    }
    if(available&&action&&!busy)authorize('lab',undefined,env.trim(),action,profile&&{revision:profile.revision,restore:profile.restore});
  }}>
    <h4>核对本轮实机操作</h4>
    <ErrorLine>{error}</ErrorLine>
    <p>请确认命令会部署或验证本次版本，并核对停机、数据写入和清理范围。历史授权不会沿用。</p>
    <p>预约任务 ID　<code>{run.id}</code></p>
    <ErrorLine>{labs.error}</ErrorLine>
    <label>环境名称<input name="environment" maxLength={64} list="lab-targets" value={env} onChange={e=>setEnv(e.target.value)} required placeholder="如 lab-a"/></label>
    <datalist id="lab-targets">{labs.data?.profiles.map(p=><option key={p.name} value={p.name}>{p.description}</option>)}</datalist>
    {profile?<><p>{profile.description}</p><pre>{profile.nodes}</pre></>:<p>临时环境。请自行确认节点和恢复步骤。</p>}
    {usage&&usage.state!=='ready'&&<p role="status">{usage.state==='running'?'环境正在使用':'环境需要恢复'} · {usage.detail||usage.owner}</p>}
    <button type="button" className="btn small" disabled={busy||labs.busy} onClick={labs.refresh}>刷新环境状态</button>
    <small>命令可读取 $MAESTRO_ENVIRONMENT。同一开发机账号下的同名环境同时只允许一项验证。请勿填写凭据。</small>
    {profile&&<div className="tool-buttons">
      <button type="button" disabled={busy||labs.busy} className="btn" onClick={()=>authorize('planLab',undefined,profile.name)}>{plan?'重新规划实机步骤':'让 Agent 规划实机步骤'}</button>
      {plan&&<button type="button" className="btn small" onClick={()=>useManual(!manual)}>{manual?'使用生成的步骤':'改用已保存的命令'}</button>}
    </div>}
    {dynamic?<div key={plan.id}>
      <p>核对版本 <code>{plan.candidate}</code></p>
      <p>每一步使用独立检出目录。验证脚本必须读取部署记录并输出实际版本。请勿直接回显预期版本。</p>
      {plan.compareParent&&<p className="ci-warning">将在第一父提交和当前版本上分别执行整套步骤，每轮结束后恢复环境。</p>}
      {plan.metrics&&<pre>{plan.metrics}</pre>}
      {plan.steps.map((s,i)=><fieldset key={i} className="verify-options">
        <legend>{i+1} · {s.name} · {({inspect:'检查',deploy:'部署',restart:'重启',inject:'故障注入',verify:'验证'})[s.kind]}</legend>
        <p>{s.impact}</p>
        <pre>{s.command}</pre>
        <p>输出必须包含　{s.proof}</p>
        <label className="lesson-option"><input required type="checkbox"/>已核对并授权此步骤</label>
      </fieldset>)}
      {plan.restore&&<><pre>{plan.restore}</pre>
        <label className="lesson-option"><input required type="checkbox"/>确认即使中途失败也执行此恢复命令</label></>}
      <button className="btn primary" type="submit" disabled={busy||!available}>执行本轮授权的回归</button>
    </div>:<>
    <label>已保存的项目命令<select required onChange={e=>setId(e.target.value)} value={id}>
      <option value="">选择实机回归命令</option>
      {actions?.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    {action&&<pre>{action.command}</pre>}
    {profile?.restore&&<div key={profile.revision}>
      <pre>{profile.restore}</pre>
      <label className="lesson-option"><input type="checkbox" required/>核对并授权上面的恢复命令。即使验证失败，也会尝试恢复。</label>
    </div>}
    <div className="tool-buttons">
      <button type="submit" className="btn primary" disabled={busy||!action||!available}>授权执行一次</button>
      <button type="button" className="btn" disabled={busy} onClick={settings}>管理命令与环境</button>
    </div></>}
  </form>;
}

export function Verification({run,projectId,busy,authorize,settings,redirect}:{
  run:FixRun; projectId:string; busy:boolean; authorize:Authorize; settings:()=>void; redirect:(project:Project)=>void;
}){
  const [projects,setProjects]=useState<Project[]>([]);
  const [policy,setPolicy]=useState<ShipPolicy>();
  const plan=run.plan;
  const [stages,setStages]=useState<VerificationStage[]>(()=>plan?.stages||[]);
  function updateStage(index:number,patch:Partial<VerificationStage>){
    setStages(items=>items.map((s,i)=>i===index?{...s,...patch}:s));
  }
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
    {run.autoShip&&<p className="ci-warning">已授权自动交付 · {run.autoShip.repo} · {run.autoShip.branch} → {run.autoShip.target}</p>}
    {run.request?.acceptance&&<p>原始要求　{run.request.acceptance}</p>}
    <p>{plan.reproduce}</p>
    {plan.external&&<p className="ci-warning">需要实机验证　{plan.external}</p>}
    {run.capabilities&&<details><summary>本次规划使用的验证能力</summary><CapabilityList info={run.capabilities}/></details>}
    {run.planning?.history&&<details open={!!run.methods?.some(m=>m.matches?.length)}>
      <summary>已核对的历史验证方法 · {run.methods?.length||0}</summary>
      <p>按相关场景、失败后通过的记录和成功比例排序。历史结果不能代替本轮验证。</p>
      {!run.methods?.length&&<p>未找到有成功证据的方法。可继续按当前代码规划。</p>}
      {run.methods?.map((m,i)=><section key={i} className="verification-check">
        <p>{m.source==='codex'?'Codex':'Maestro'} · 成功 {m.passed} 次 · 失败 {m.failed} 次 · 失败后通过 {m.caught} 次</p>
        <small>{m.matches?.length?'匹配 '+m.matches.join('、'):m.topics?.join('、')||'常规验证'}</small>
        {m.command&&<pre>{m.command}</pre>}
        {m.procedure?.length&&<p>{m.procedure.join(' → ')}</p>}
        {editable&&m.command&&m.command!==plan.command&&<button type="button" className="btn small" disabled={busy||stages.length>=7||stages.some(s=>s.command===m.command)}
          onClick={()=>setStages([...stages,{name:'历史检查 '+(i+1),mode:'compare',command:m.command!}])}>添加到本次方案</button>}
      </section>)}
    </details>}
    {cross&&<div>
      <p>建议仓库　{plan.repository}。重新规划只带入问题和补充要求，原任务保留。</p>
      <ErrorLine>{error}</ErrorLine>
      {run.phase==='blocked'&&projects.map(p=><button type="button" className="btn" disabled={busy} key={p.id} onClick={()=>redirect(p)}>在 {p.cwd} 重新规划</button>)}
    </div>}
    {editable?<form onSubmit={e=>{
      e.preventDefault();
      const data=new FormData(e.currentTarget);
      const field=(key:string)=>String(data.get(key)||'').trim();
      authorize(policy?'approveDelivery':'approve',{...plan,stages,acceptance:field('criteria'),scope:field('scope'),command:String(data.get('command')),
        metrics:field('metrics'),failure:field('failure'),tests:field('tests')},undefined,undefined,undefined,policy);
    }}>
      <label>验收标准<textarea required name="criteria" defaultValue={plan.acceptance} maxLength={4000}/></label>
      {fix&&<label>允许修改的路径<textarea required className="mono" name="scope" defaultValue={plan.scope} maxLength={2000}/>
        <small>每行一个相对路径。填 . 将允许修改整个项目。</small>
      </label>}
      <label>本地验收命令<textarea required name="command" className="mono" defaultValue={plan.command} readOnly={!!run.request?.command} maxLength={16000}/></label>
      {run.gitlab&&<p>授权后将同时在待审提交和第一父提交运行本地命令。请确认两个版本的代码可信。</p>}
      {(fix||run.gitlab)&&<details open={!!plan.metrics}>
        <summary>性能指标对照（可选）</summary>
        <label>指标名、单位、方向和容许退化百分比<textarea name="metrics" className="mono" maxLength={2000} defaultValue={plan.metrics} placeholder="recovery s lower 10"/></label>
        <small>每行一项。lower 越低越好，higher 越高越好。命令按行输出 MAESTRO_METRIC recovery 0.21 s。多次采样比较中位数。</small>
      </details>}
      <section className="verify-stages" aria-label="后续检查">
        <h4>后续检查 · {stages.length}</h4>
        {stages.map((stage,i)=><fieldset key={i} disabled={busy} className="verify-options">
          <legend>第 {i+2} 阶段</legend>
          <div className="fix-pair">
            <label>名称<input required maxLength={64} value={stage.name} onChange={e=>updateStage(i,{name:e.target.value})}/></label>
            <label>运行版本<select value={stage.mode} onChange={e=>updateStage(i,{mode:e.target.value as VerificationStage['mode'],metrics:''})}>
              <option value="compare">{fix?'修复前后对照':run.gitlab?'父提交与 MR':'当前基准'}</option>
              {fix&&<option value="candidate">只检查修复版</option>}
            </select></label>
          </div>
          <label>检查命令<textarea className="mono" required maxLength={16000} value={stage.command} onChange={e=>updateStage(i,{command:e.target.value})}/></label>
          {stage.mode==='compare'&&(fix||run.gitlab)&&<label>性能指标（可选）<textarea className="mono" value={stage.metrics||''} maxLength={2000} onChange={e=>updateStage(i,{metrics:e.target.value})}/></label>}
          <div className="tool-buttons">
            <button type="button" className="btn small" disabled={i===0} onClick={()=>{
              const next=stages.slice();
              [next[i-1],next[i]]=[next[i],next[i-1]];
              setStages(next);
            }}>上移</button>
            <button type="button" className="btn small" onClick={()=>setStages(stages.filter((_,j)=>j!==i))}>移除阶段</button>
          </div>
        </fieldset>)}
        <button type="button" className="btn small" disabled={busy||stages.length>=7} onClick={()=>setStages([...stages,{name:'',command:'',mode:'compare'}])}>添加检查阶段</button>
        <p className="fix-note">每条命令都在独立目录中运行。任一必需检查失败，后续检查将等待复测。</p>
      </section>
      {fix&&<details open={!!(plan.tests||plan.failure)}>
        <summary>基准对照</summary>
        <label>预期失败特征（可选）<input name="failure" defaultValue={plan.failure} maxLength={500}/></label>
        <label>需要叠加到基准的回归文件（可选）<textarea name="tests" className="mono" defaultValue={plan.tests} maxLength={2000}/></label>
        <small>每行一个测试文件。指定后，同一用例必须在原代码上失败，在修复后通过。</small>
      </details>}
      <p className="fix-note">{fix?'命令将在基准和修复版本的独立检出目录运行。每次返修后会复测。':'只运行检查和独立审阅，不会发起代码修复。'}请只授权可信的本地检查。命令以开发机账号执行，输出会提供给 Agent。禁止填写凭据或实机操作。</p>
      {run.deliveryProblem&&<p className="ci-warning">{run.deliveryProblem}</p>}
      {run.destination&&<DeliveryOptions destination={run.destination} policy={policy} change={setPolicy}/>}
      <button type="submit" className="btn primary" disabled={busy}>{policy?'授权修复及通过后自动发布':fix?'确认方案并启动修复':'确认方案并核查'}</button>
    </form>:<>
      <p>{plan.acceptance}</p>
      {plan.metrics&&<pre>{plan.metrics}</pre>}
      {plan.failure&&<p>预期失败特征　{plan.failure}</p>}
      {plan.tests&&<pre>{plan.tests}</pre>}
    </>}
    {(base||run.parentCheck)&&<h4>验证证据</h4>}
    <Evidence label="MR 第一父提交" check={run.parentCheck}/>
    <Comparison label="父提交与 MR" diff={run.mrComparison}/>
    <Comparison label="修复前后" diff={run.analysis}/>
    {fix&&base&&local&&<p>{base.exitCode===0?(local.exitCode===0?'两版均通过，请核对是否覆盖原问题。':'修复后新增失败。'):
      local.exitCode===0?'基准失败，修复后通过。':'两版均失败，请核对失败归因。'}</p>}
    <Evidence label="基准" check={base}/>
    {fix&&<Evidence label="修复后" check={local}/>}
    {run.approved&&plan.stages?.map((stage,i)=>{
      const row=run.stageRuns?.[i];
      const check=fix?row?.candidate:row?.baseline;
      return <section className="verify-options" key={stage.name}>
        <h4>{i+2} · {stage.name} · {check?'退出码 '+check.exitCode:'待验证'}</h4>
        <pre>{stage.command}</pre>
        <Evidence label="第一父提交" check={row?.parent}/>
        <Evidence label="基准" check={row?.baseline}/>
        <Evidence label="修复后" check={row?.candidate}/>
        <Comparison label="父提交与 MR" diff={row?.mrComparison}/>
        <Comparison label="修复前后" diff={row?.analysis}/>
      </section>;
    })}
    {!run.labResults?.length&&<Evidence label={'实机 · '+run.planning?.environment} check={run.labCheck}/>}
    {run.labResults?.map((r,i)=><div key={i}>
      <Evidence label={(r.parent?'父提交':'当前版本')+' · '+r.name} check={r.check}/>
      {r.error&&<ErrorLine>{r.error}</ErrorLine>}
      {!r.ended&&<p>{r.name} · 执行状态待核对</p>}
    </div>)}
    <Comparison label="实机性能对照" diff={run.labAnalysis}/>
    {!run.labResults?.length&&<Evidence label="环境恢复" check={run.restoreCheck}/>}
    {run.awaitingLab&&run.phase==='blocked'&&<LabAuthorization {...{projectId,run,busy,authorize,settings}}/>}
    {run.approved&&['passed','blocked','closed'].includes(run.phase)&&<RegressionReport projectId={projectId} run={run}/>}
  </section>;
}
