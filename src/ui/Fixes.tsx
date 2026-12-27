import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CheckCircle2, Circle, CirclePause, GitBranch, Plus } from 'lucide-react';
import type { FixInput, FixRun, FixSummary, Project } from '../core/types.ts';
import type { ProjectAction } from '../core/projectTools.ts';
import { agents, api, Dialog, ErrorLine, explain } from './shared.tsx';

import { phases, terminal, elapsed, evaluations } from './fixStatus.ts';
import type { LessonRef } from '../core/causes.ts';
import { Causes, LessonPicker } from './Causes.tsx';
import { FixAcceptance, defaultAcceptance, type AcceptanceMode } from './FixAcceptance.tsx';
import { FixBatches } from './FixBatches.tsx';
import { Operations, Decision, Minutes } from './Operations.tsx';
import { RegressionReport } from './RegressionReport.tsx';
import { Joint } from './Joint.tsx';
import { LabName } from './Labs.tsx';
import { Verification, type Authorize } from './Verification.tsx';
import { Shipments } from './Shipping.tsx';
import { Replays } from './Replays.tsx';

const duration = (run: FixRun) => elapsed(run.steps[0].started, terminal(run) ? run.steps.at(-1)?.ended : undefined);
const status = (run: Pick<FixRun,'phase' | 'stopping'>) => run.stopping ? '本阶段结束后暂停' : phases[run.phase];

export type MergeFix = Required<Pick<FixInput, 'gitlab' | 'issue' | 'acceptance'>>;

function FixForm({ projectId, actions, busy, start, cancel, merge }: {
  projectId: string; merge?: MergeFix;
  actions: ProjectAction[]; busy: boolean; start: (id: string, input: FixInput, actionId: string, lessons: LessonRef[],extraId:string) => void; cancel: () => void;
}) {
  const [id, setId] = useState(() => crypto.randomUUID());
  const [lessons,setLessons] = useState<LessonRef[]>([]);
  const [description,setDescription] = useState([merge?.issue,merge?.acceptance].join('\n'));
  const [mode,setMode] = useState<AcceptanceMode>('ai');
  const planning = mode==='plan';
  const manual = mode==='manual';
  const aiAcceptance = mode==='ai';
  const [kind,setKind] = useState<NonNullable<FixInput['planning']>['kind']>('auto');
  const [scope,setScope] = useState('');
  const [actionId, setAction] = useState('');
  const [extraId,setExtra]=useState('');
  const extra=actions.find(item=>item.id===extraId);
  const action = actions.find(item => item.id === actionId);
  return <form className="project-tools fix-form" onChange={event => {
    setId(crypto.randomUUID());
    const data = new FormData(event.currentTarget);
    setDescription(['issue','acceptance','scope'].map(key => data.get(key) || '').join('\n'));
  }} onSubmit={event => {
    event.preventDefault();
    if ((manual && !action) || busy) return;
    const data = new FormData(event.currentTarget);
    const field = (key: string) => String(data.get(key) || '').trim();
    start(id, {gitlab:merge?.gitlab,issue:field('issue'),acceptance:field('acceptance') || (aiAcceptance ? defaultAcceptance : ''),scope:scope.trim(),aiAcceptance,
      agent:field('agent') as FixInput['agent'],limit:Number(field('limit')),command:action?.command||'',
      planning:planning?{kind,history:data.has('history'),autoRun:data.has('autoRun'),environment:field('environment'),delivery:data.has('mr')?'mr':undefined}:undefined,
      extra:manual?extra?.command:undefined,retryInfra:manual&&data.has('retryInfra')},action?.id||'',lessons,manual?extraId:'');
  }}>
    {merge && <div className="fix-decision">
      <p>从指定的 GitLab MR 提交开始，先核对来源和版本。</p>
      <p>{merge.gitlab.url}</p><code>{merge.gitlab.head}</code>
    </div>}
    <label>Issue、MR 链接或问题描述<textarea required autoFocus name="issue" defaultValue={merge?.issue} maxLength={500} rows={2} placeholder="粘贴工单链接，或描述遇到的问题"/></label>
    <label>{planning?'补充要求（可选）':manual?'验收条件':'验收条件（可选）'}<textarea required={manual} name="acceptance" defaultValue={merge?.acceptance} maxLength={8000} placeholder={aiAcceptance ? defaultAcceptance : '例如，只修后端，核对工单备注，保留现有接口兼容性'}/></label>
    <div className="fix-pair">
      <FixAcceptance mode={mode} hasCommands={!!actions.length} change={next=>{
        setMode(next);
        setAction('');
        setExtra('');
      }}/>
      {planning && <label>任务类型<select value={kind} onChange={e=>setKind(e.target.value as typeof kind)}>
        <option value="auto">自动判断</option><option value="fix">修复缺陷</option><option value="diagnose">定位问题</option>
        <option value="regression">回归验证</option><option value="review">独立审阅</option>
      </select></label>}
    </div>
    {planning&&<p className="fix-note">先读取工单和当前项目，提出复现步骤、修改范围及检查命令。新命令经你核对后才会执行。仅在可信项目中启动，Agent 沿用开发机账号权限。</p>}
    <details open={planning?undefined:true} key={mode} className="verify-options">
      <summary>范围、环境与执行选项</summary>
      <label>允许修改的路径{planning?'（留空自动建议）':''}<textarea required={!planning} className="mono" name="scope" maxLength={2000} rows={2} placeholder={'src/api\ntest/api'} value={scope} onChange={e=>setScope(e.target.value)}/>
        <small>每行一个项目相对路径。填 . 允许整个项目。</small>
      </label>
      <LessonPicker projectId={projectId} description={description} selected={lessons}
        change={items => { setId(crypto.randomUUID()); setLessons(items); }}/>
    <div className="fix-pair">
      <label>修复与审阅顺序<select name="agent">
        <option value="codex">Codex → Antigravity</option>
        <option value="agy">Antigravity → Codex</option>
      </select></label>
      <label>自动返修上限<input name="limit" type="number" required defaultValue={2} min={0} max={5} step={1}/></label>
    </div>
    {!aiAcceptance && <>
    <label>{planning?'指定本地命令（可选）':'验收命令'}<select required={!planning} value={actionId} onChange={e => setAction(e.target.value)}>
      <option value="" disabled={!planning}>{planning?'由 Agent 根据问题提出':'选择已保存的项目命令'}</option>
      {actions.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label>
    {action && <pre>{action.command}</pre>}
    {planning ? <>
      {action && scope.trim() && kind==='fix' && <label className="lesson-option"><input type="checkbox" name="autoRun"/>方案符合以上范围且仅使用此命令时，授权自动修复和验收</label>}
      <LabName projectId={projectId}/>
      <small>填入环境名后，实机验证需单独授权。同一开发机账号下的同名环境互斥使用。</small>
      <label className="lesson-option"><input type="checkbox" name="history"/>参考本项目 Codex 和 Maestro 的成功验证方法，不沿用授权</label>
      {(kind==='auto'||kind==='fix') && <label className="lesson-option"><input type="checkbox" name="mr"/>在验收方案中核对 GitLab MR 交付选项，默认仅预览</label>}
    </> : <>
    <h4>分级验收与临时故障重试</h4>
      <label>第一级通过后执行<select value={extraId} onChange={e=>setExtra(e.target.value)}>
        <option value="">直接进入审阅</option>
        {actions.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
      </select></label>
      {extra&&<pre>{extra.command}</pre>}
      <label className="lesson-option"><input type="checkbox" name="retryInfra"/>第一级命令返回 75 时自动重试一次</label>
    </>}
    </>}
    </details>
    {aiAcceptance && <p className="fix-note">请核对项目和授权路径。Agent 沿用开发机的 CLI 权限，工作树不提供沙箱隔离。流程不安排提交、推送或合并。</p>}
    {manual&&<p className="fix-note">每轮修复后自动运行此命令，最长 30 分钟。命令输出会提供给 Agent 并保存在报告中。请只使用可信的测试命令。流程不安排提交、推送或合并。Agent 沿用开发机的 CLI 权限，工作树不提供沙箱隔离。</p>}
    <footer className="form-actions end">
      <button className="btn" type="button" disabled={busy} onClick={cancel}>取消</button>
      <button className="btn primary" disabled={busy || (manual&&!action)}>{busy ? '正在启动…' : planning?'生成验收方案':'授权并启动修复'}</button>
    </footer>
  </form>;
}

function FixReport({ projectId,run, busy, visit, decide, authorize, settings, redirect }: {
  authorize:Authorize; settings:()=>void; redirect:(project:Project)=>void;
  projectId:string;
  run: FixRun; busy: boolean; visit: (id: string) => void;
  decide: (key: 'pause' | 'resume' | 'close' | 'replan', answer?: string) => void;
}) {
  const [answer,setAnswer]=useState('');
  const [closing, setClosing] = useState(false);
  const last = run.steps.at(-1)!;
  const replan=run.request&&!run.steps.some(step=>step.phase==='implementing');
  const execution = run.steps.find(step => step.phase === 'reproducing');
  return <section className="project-tools fix-report">
    <h3>{run.issue}</h3>
    <details><summary>任务 ID</summary><code>{run.id}</code>{run.team&&<p>协作组 {run.team}</p>}</details>
    {run.guidance && <details className="fix-config"><summary>本次采用的预防建议</summary><pre>{run.guidance}</pre></details>}
    {run.replay && <div className="replay-origin">
      <p>回放 · 配置 {run.replay.slot === 0 ? 'A' : 'B'} · {agents[run.agent]} · {run.reportedModel || run.replay.model || '默认模型'} {run.reportedEffort || run.replay.effort}</p>
      <p>修复前 <code>{run.replay.before}</code></p>
      <p>原修复 <code>{run.replay.fixed}</code></p>
      <p>预期失败退出码 {run.replay.expected} · 修复会话用量 {run.tokens == null ? '未报告' : run.tokens.toLocaleString() + ' tokens'}</p>
      {run.replay.tests && <pre>独立验收文件{'\n'}{run.replay.tests}</pre>}
    </div>}
    {run.gitlab && <p className="fix-note">来源 MR · {run.gitlab.url} · {run.gitlab.head.slice(0,12)}</p>}
    <div className="fix-summary">
      <strong role="status" data-phase={run.evaluation || run.phase}>{run.evaluation ? evaluations[run.evaluation] : status(run)}</strong>
      <span>用时 {execution ? elapsed(execution.started,terminal(run) ? last.ended : undefined) : duration(run)}</span><span>返修 {run.reworks} / {run.limit}</span><span>人工介入 {run.interventions} 次</span>
    </div>
    {!run.request&&!run.replay&&['passed','blocked','closed'].includes(run.phase)&&<RegressionReport run={run} projectId={projectId}/>}
    {run.request && <Verification key={run.id+':'+run.steps.length} run={run} projectId={projectId} busy={busy} authorize={authorize} settings={settings} redirect={redirect}/>}
    {run.phase === 'blocked' && <div className="fix-decision">
      <p>{last.detail}</p>
      {run.tree && !closing && <form onSubmit={e => {
        e.preventDefault();
        decide(replan?'replan':'resume', String(new FormData(e.currentTarget).get('answer') || '').trim());
      }}>
        {replan?<label>补充信息后重新规划<textarea name="answer" required value={answer} maxLength={2000} onChange={e=>setAnswer(e.target.value)} placeholder="指出需要修正的复现步骤、仓库或验证方式"/></label>:<Decision projectId={projectId} run={run} value={answer} change={setAnswer}/>}
        <button className="btn primary" disabled={busy}>{replan?'重新规划':run.awaitingLab?'重新修复并复测，实机操作另行授权':'已核对，继续执行'}</button>
      </form>}
      {closing ? <div className="tool-buttons">
        <span>结束后保留工作树和会话，无法继续此任务。</span>
        <button className="btn" disabled={busy} onClick={() => setClosing(false)}>返回</button>
        <button className="btn danger" disabled={busy} onClick={() => decide('close')}>确认结束</button>
      </div> : <button className="btn subtle" disabled={busy} onClick={() => setClosing(true)}>结束任务…</button>}
    </div>}
    {terminal(run) && <p>{last.detail}</p>}
    {run.phase==='passed' && !run.replay && (!run.plan||run.plan.kind==='fix') && <Shipments projectId={projectId} id={run.id} previewMR={!!run.autoShip||run.planning?.delivery==='mr'}/>}
    {!run.replay && <Minutes projectId={projectId} run={run}/>}
    <div className="tool-buttons">
      {run.main && <button className="btn" disabled={busy} onClick={() => visit(run.main!)}>{agents[run.agent]} 修复会话</button>}
      {run.reviewer && <button className="btn" disabled={busy} onClick={() => visit(run.reviewer!)}>{agents[run.agent === 'codex' ? 'agy' : 'codex']} 审阅会话</button>}
      {!terminal(run) && run.phase !== 'queued' && run.phase !== 'blocked' && !run.stopping &&
        <button className="btn" disabled={busy} onClick={() => decide('pause')}>本阶段后暂停</button>}
    </div>
    <details className="fix-config">
      <summary>验收条件、方式与工作树</summary>
      <p>{run.acceptance}</p>
      {run.aiAcceptance ? <p>AI 自主验收</p> : <pre>{run.command}</pre>}{run.extra&&<><p>第二级验收</p><pre>{run.extra}</pre></>}
      <p>允许修改的路径</p><pre>{run.scope}</pre>
      {run.tree && <><p><GitBranch size={14} aria-hidden="true"/> {run.tree.branch}</p>
        <p>基准提交 {run.baseHead}</p><pre>{run.tree.cwd}</pre></>}
    </details>
    <h3>{run.aiAcceptance ? 'AI 自主验收与执行记录' : '执行记录'}</h3>
    <ol className="fix-steps">
      {run.steps.map((step,i) => <li key={i}>
        <details>
          <summary>
            <span>{phases[step.phase]}{step.stage&&" · "+step.stage}{step.exitCode !== undefined && <b data-failed={step.exitCode !== (step.phase === 'reproducing' ? run.replay?.expected : 0)}> · 退出码 {step.exitCode}</b>}</span>
            <small>{step.ended ? elapsed(step.started,step.ended) : '进行中'}</small>
          </summary>
          <small>{new Date(step.started).toLocaleString()}</small>
          {step.detail && <pre>{step.detail}</pre>}
          {step.fingerprint && <small>内容指纹 {step.fingerprint}</small>}
        </details>
      </li>)}
    </ol>
  </section>;
}

function FixOverview({ runs, select }: {runs: FixSummary[]; select: (id: string) => void}) {
  const passed = runs.filter(r => r.phase === 'passed');
  const completed = runs.filter(terminal);
  const zero = passed.filter(r => !r.interventions).length;
  const first = passed.filter(r => r.firstPass).length;
  const average = passed.length ? (passed.reduce((n,r) => n + r.interventions,0) / passed.length).toFixed(1) : '—';
  return <>
    <div className="fix-metrics">
      <div>验收通过<strong>{passed.length} / {completed.length}</strong></div>
      <div>首轮通过<strong>{first}</strong></div>
      <div>零介入通过<strong>{zero}</strong></div>
      <div>平均介入次数<strong>{average}</strong></div>
    </div>
    <p className="fix-note">统计最近任务中已结束的记录。平均介入次数仅计算验收通过的任务。</p>
    {runs.map(run => {
      const Icon = run.phase === 'passed' ? CheckCircle2 : run.phase === 'blocked' ? CirclePause : Circle;
      return <button className="history-item fix-item" key={run.id} onClick={() => select(run.id)}>
        <Icon size={17} data-phase={run.phase} aria-hidden="true"/>
        <span><strong>{run.issue}</strong><small>{run.batch && '批量修复 · '}{new Date(run.started).toLocaleString()} · {elapsed(run.started,run.ended)}</small></span>
        <span data-phase={run.phase}>{status(run)}</span>
      </button>;
    })}
  </>;
}

export function Fixes({ project, initial, open, settings, close, seed, showTask }: {
  seed?: MergeFix; showTask:(projectId:string,id:string)=>void;
  project: Project; initial: string; open: (id: string, projectId: string) => void; settings: () => void; close: () => void;
}) {
  const [joint,setJoint]=useState(false);
  const [batchId,setBatchId] = useState<string>();
  const [operations,setOperations]=useState(false);
  const [causes,setCauses] = useState(false);
  const [replayBatch,setReplayBatch] = useState<string>();
  const [runs,setRuns] = useState<FixSummary[]>();
  const [report,setReport] = useState<FixRun>();
  const [actions,setActions] = useState<ProjectAction[]>([]);
  const [selected,select] = useState(initial);
  const [merge,setMerge] = useState(seed);
  const [editing,edit] = useState(!!seed);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [loadError,setLoadError] = useState('');
  const [revision,refresh] = useState(0);
  const back = useRef<HTMLButtonElement>(null);
  const run = report?.id === selected ? report : undefined;
  useEffect(() => {
    let current = true, timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        if (selected) {
          const item = await api.fixReport(project.id,selected);
          if (current) setReport(item);
        } else {
          const [items, commands] = await Promise.all([api.fixList(project.id),api.projectActions(project.id)]);
          if (current) { setRuns(items); setActions(commands); }
        }
        if (current) setLoadError('');
      } catch (e) {
        if (current) setLoadError(explain(e).replace('未知的服务请求','请升级开发机上的 Maestro 服务以使用缺陷修复'));
      } finally {
        if (current && !editing) timer = setTimeout(read,3000);
      }
    }
    if ((selected || (replayBatch === undefined && batchId === undefined && !causes && !operations)) && (!editing || !runs)) void read();
    return () => {current = false; clearTimeout(timer);};
  },[project.id,revision,editing,selected,replayBatch,causes,batchId,operations]);
  useEffect(() => { if (run && !editing) back.current?.focus(); },[run?.id,editing]);
  async function act(work: () => Promise<void>, feature = '缺陷修复') {
    setBusy(true);
    setError('');
    try { await work(); }
    catch (cause) { setError(explain(cause).replace('未知的服务请求','请升级开发机上的 Maestro 服务以使用'+feature)); }
    finally { setBusy(false); refresh(n => n + 1); }
  }
  function overview() {if(run?.replay) setReplayBatch(run.replay.batch); setMerge(undefined); select(''); setReport(undefined); edit(false); setError(''); setLoadError('');}
  async function visit(id:string) {
    const session = await api.viewHostSession(project.target,id);
    open(session.id,session.projectId);
  }
  if(joint)return <Joint project={project} show={showTask} close={close} back={()=>setJoint(false)}/>;
  if (operations && !selected) return <Operations project={project} back={()=>setOperations(false)} close={close} select={select}/>;
  if (batchId !== undefined && !selected) return <FixBatches project={project} id={batchId} show={setBatchId}
    back={() => setBatchId(undefined)} close={close} select={select} visit={visit}/>;
  if (causes && !selected) return <Causes project={project} back={() => setCauses(false)} close={close}
    report={select} visit={visit}/>;
  if (replayBatch !== undefined && !selected) return <Replays project={project} initial={replayBatch}
    back={() => setReplayBatch(undefined)} select={select} close={close} settings={settings}/>;
  return <Dialog title={'缺陷修复 · ' + project.name} close={close} wide onEscape={editing || selected ? overview : close}>
    <div className="fixes">
      <ErrorLine>{error || loadError}</ErrorLine>
      {editing && !runs ? !loadError && <p role="status">正在读取项目命令…</p> :
        editing ? <FixForm projectId={project.id} merge={merge} actions={actions} busy={busy} cancel={overview} start={(id,input,actionId,lessons,extraId) => act(async () => {
        const remote = await api.fixStart(project.id,id,input,actionId,lessons,extraId);
        setMerge(undefined);
        select(remote);
        edit(false);
      },input.aiAcceptance ? 'AI 自主验收' : '缺陷修复')}/> : selected ? <>
        <button className="btn subtle" ref={back} disabled={busy} onClick={overview}><ArrowLeft aria-hidden="true"/>{operations ? '返回交付与效率' : batchId !== undefined ? '返回批次' : causes ? '返回根因分析' : run?.replay || replayBatch !== undefined ? '返回回放结果' : '全部修复任务'}</button>
        {run?.batch && batchId === undefined && !causes && <button className="btn small" onClick={() => {
          setOperations(false); setBatchId(run.batch); overview();
        }}>查看所在批次</button>}
        {run ? <FixReport projectId={project.id} key={run.id} run={run} busy={busy} settings={settings}
          authorize={(key,plan,environment,action,permit,policy)=>act(async()=>{
            await api.fixDecision(project.id,run.id,run.steps.length,key,environment,plan,action?.id,action?.command,permit,policy);
          })}
          redirect={other=>act(async()=>{
            const input=run.request!;
            const next=await api.fixStart(other.id,crypto.randomUUID(),{
              issue:run.gitlab?'核对来自 '+project.name+' 的问题':input.issue,
              acceptance:[input.acceptance,run.gitlab?.url,run.gitlab&&input.issue].filter(Boolean).join('\n'),
              scope:'',command:'',agent:input.agent,limit:input.limit,planning:{kind:input.planning!.kind}});
            showTask(other.id,next);
          })} visit={id => act(() => visit(id))} decide={(key,answer) => act(async () => {
          await api.fixDecision(project.id,run.id,run.steps.length,key,answer);
        })}/> : !loadError && <p role="status">正在读取任务记录…</p>}
      </> : !runs ? !loadError && <p role="status">正在读取项目任务…</p> : <>
        <div className="tool-buttons">
          <button className="btn primary" onClick={() => edit(true)}><Plus aria-hidden="true"/>新建修复任务</button>
          <button className="btn" onClick={() => setBatchId('')}>批量修复</button>
          <button className="btn" onClick={()=>setJoint(true)}>跨仓库与联合回归</button>
          <button className="btn" onClick={() => setReplayBatch('')}>历史回放</button>
          <button className="btn" onClick={() => setCauses(true)}>根因分析</button>
          <button className="btn" onClick={()=>setOperations(true)}>交付与效率</button>
        </div>
        {runs.length ? <FixOverview runs={runs} select={select}/> : <p className="fix-note">填写缺陷和允许修改的路径。默认由 AI 自主验收，无需预先设置测试命令。</p>}
      </>}
    </div>
  </Dialog>;
}
