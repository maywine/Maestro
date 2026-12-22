import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CheckCircle2, Circle, CirclePause, GitBranch, Plus } from 'lucide-react';
import type { FixInput, FixRun, FixSummary, Project } from '../core/types.ts';
import type { ProjectAction } from '../core/projectTools.ts';
import { agents, api, Dialog, ErrorLine, explain } from './shared.tsx';

import { phases, terminal, elapsed, evaluations } from './fixStatus.ts';
import type { LessonRef } from '../core/causes.ts';
import { Causes, LessonPicker } from './Causes.tsx';
import { FixBatches } from './FixBatches.tsx';
import { Operations, Decision, Minutes } from './Operations.tsx';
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
    if (!action || busy) return;
    const data = new FormData(event.currentTarget);
    const field = (key: string) => String(data.get(key) || '').trim();
    start(id, {gitlab: merge?.gitlab, issue: field('issue'), acceptance: field('acceptance'), scope: field('scope'),
      agent: field('agent') as FixInput['agent'], limit: Number(field('limit')), command: action.command,extra:extra?.command,retryInfra:data.has('retryInfra')}, action.id, lessons,extraId);
  }}>
    {merge ? <div className="fix-decision">
      <p>从指定的 MR 提交创建独立工作树。请核对外部代码和讨论内容，再授权运行测试。</p>
      <p>{merge.gitlab.url}</p><code>{merge.gitlab.head}</code>
    </div> : <p className="fix-note">从项目 HEAD 创建独立工作树。请在开发机上登录两个 Agent。关闭桌面后任务仍会继续。</p>}
    <label>缺陷描述或 Jira 链接<input required autoFocus name="issue" defaultValue={merge?.issue} maxLength={500} placeholder="例如，分页查询遗漏最后一条记录"/></label>
    <label>验收条件<textarea required name="acceptance" defaultValue={merge?.acceptance} maxLength={8000} placeholder="说明如何复现、预期结果和必须通过的检查"/></label>
    <label>允许修改的路径<textarea required className="mono" name="scope" maxLength={2000} rows={2} placeholder={'src/api\ntest/api'}/>
      <small>每行一个项目相对路径。填 . 允许整个项目。验收时会检查变更范围。</small>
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
    <label>验收命令<select required value={actionId} onChange={e => setAction(e.target.value)}>
      <option value="" disabled>选择已保存的项目命令</option>
      {actions.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
    </select></label>
    {action && <pre>{action.command}</pre>}
    <details><summary>分级验收与临时故障重试</summary>
      <label>第一级通过后执行<select value={extraId} onChange={e=>setExtra(e.target.value)}>
        <option value="">直接进入审阅</option>
        {actions.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}
      </select></label>
      {extra&&<pre>{extra.command}</pre>}
      <label className="lesson-option"><input type="checkbox" name="retryInfra"/>第一级命令返回 75 时自动重试一次</label>
    </details>
    <p className="fix-note">每轮修复后自动运行此命令，最长 30 分钟。命令输出会提供给 Agent 并保存在报告中。请只使用可信的测试命令。流程不安排提交、推送或合并。Agent 沿用开发机的 CLI 权限，工作树不提供沙箱隔离。</p>
    <footer className="form-actions end">
      <button className="btn" type="button" disabled={busy} onClick={cancel}>取消</button>
      <button className="btn primary" disabled={busy || !action}>{busy ? '正在启动…' : '授权并启动修复'}</button>
    </footer>
  </form>;
}

function FixReport({ projectId,run, busy, visit, decide }: {
  projectId:string;
  run: FixRun; busy: boolean; visit: (id: string) => void;
  decide: (key: 'pause' | 'resume' | 'close', answer?: string) => void;
}) {
  const [answer,setAnswer]=useState('');
  const [closing, setClosing] = useState(false);
  const last = run.steps.at(-1)!;
  const execution = run.steps.find(step => step.phase === 'reproducing');
  return <section className="project-tools fix-report">
    <h3>{run.issue}</h3>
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
    {run.phase === 'blocked' && <div className="fix-decision">
      <p>{last.detail}</p>
      {run.tree && !closing && <form onSubmit={e => {
        e.preventDefault();
        decide('resume', String(new FormData(e.currentTarget).get('answer') || '').trim());
      }}>
        <Decision projectId={projectId} run={run} value={answer} change={setAnswer}/>
        <button className="btn primary" disabled={busy}>已核对，继续修复</button>
      </form>}
      {closing ? <div className="tool-buttons">
        <span>结束后保留工作树和会话，无法继续此任务。</span>
        <button className="btn" disabled={busy} onClick={() => setClosing(false)}>返回</button>
        <button className="btn danger" disabled={busy} onClick={() => decide('close')}>确认结束</button>
      </div> : <button className="btn subtle" disabled={busy} onClick={() => setClosing(true)}>结束任务…</button>}
    </div>}
    {terminal(run) && <p>{last.detail}</p>}
    {run.phase==='passed' && !run.replay && <Shipments projectId={projectId} id={run.id}/>}
    {!run.replay && <Minutes projectId={projectId} run={run}/>}
    <div className="tool-buttons">
      {run.main && <button className="btn" disabled={busy} onClick={() => visit(run.main!)}>{agents[run.agent]} 修复会话</button>}
      {run.reviewer && <button className="btn" disabled={busy} onClick={() => visit(run.reviewer!)}>{agents[run.agent === 'codex' ? 'agy' : 'codex']} 审阅会话</button>}
      {!terminal(run) && run.phase !== 'queued' && run.phase !== 'blocked' && !run.stopping &&
        <button className="btn" disabled={busy} onClick={() => decide('pause')}>本阶段后暂停</button>}
    </div>
    <details className="fix-config">
      <summary>验收条件、命令与工作树</summary>
      <p>{run.acceptance}</p>
      <pre>{run.command}</pre>{run.extra&&<><p>第二级验收</p><pre>{run.extra}</pre></>}
      <p>允许修改的路径</p><pre>{run.scope}</pre>
      {run.tree && <><p><GitBranch size={14} aria-hidden="true"/> {run.tree.branch}</p>
        <p>基准提交 {run.baseHead}</p><pre>{run.tree.cwd}</pre></>}
    </details>
    <h3>执行记录</h3>
    <ol className="fix-steps">
      {run.steps.map((step,i) => <li key={i}>
        <details>
          <summary>
            <span>{phases[step.phase]}{step.exitCode !== undefined && <b data-failed={step.exitCode !== (step.phase === 'reproducing' ? run.replay?.expected : 0)}> · 退出码 {step.exitCode}</b>}</span>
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

export function Fixes({ project, initial, open, settings, close, seed }: {
  seed?: MergeFix;
  project: Project; initial: string; open: (id: string, projectId: string) => void; settings: () => void; close: () => void;
}) {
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
  async function act(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await work(); }
    catch (cause) { setError(explain(cause).replace('未知的服务请求','请升级开发机上的 Maestro 服务后再启动修复')); }
    finally { setBusy(false); refresh(n => n + 1); }
  }
  function overview() {if(run?.replay) setReplayBatch(run.replay.batch); setMerge(undefined); select(''); setReport(undefined); edit(false); setError(''); setLoadError('');}
  async function visit(id:string) {
    const session = await api.viewHostSession(project.target,id);
    open(session.id,session.projectId);
  }
  if (operations && !selected) return <Operations project={project} back={()=>setOperations(false)} close={close} select={select}/>;
  if (batchId !== undefined && !selected) return <FixBatches project={project} id={batchId} show={setBatchId}
    back={() => setBatchId(undefined)} close={close} settings={settings} select={select} visit={visit}/>;
  if (causes && !selected) return <Causes project={project} back={() => setCauses(false)} close={close}
    report={select} visit={visit}/>;
  if (replayBatch !== undefined && !selected) return <Replays project={project} initial={replayBatch}
    back={() => setReplayBatch(undefined)} select={select} close={close} settings={settings}/>;
  return <Dialog title={'缺陷修复 · ' + project.name} close={close} wide onEscape={editing || selected ? overview : close}>
    <div className="fixes">
      <ErrorLine>{error || loadError}</ErrorLine>
      {editing && !runs ? !loadError && <p role="status">正在读取项目命令…</p> :
        editing && !actions.length ? <><p>请先在项目设置中添加验收命令，再从 MR 新建修复任务。</p><button className="btn" onClick={settings}>打开项目设置</button></> :
        editing ? <FixForm projectId={project.id} merge={merge} actions={actions} busy={busy} cancel={overview} start={(id,input,actionId,lessons,extraId) => act(async () => {
        const remote = await api.fixStart(project.id,id,input,actionId,lessons,extraId);
        setMerge(undefined);
        select(remote);
        edit(false);
      })}/> : selected ? <>
        <button className="btn subtle" ref={back} disabled={busy} onClick={overview}><ArrowLeft aria-hidden="true"/>{operations ? '返回交付与效率' : batchId !== undefined ? '返回批次' : causes ? '返回根因分析' : run?.replay || replayBatch !== undefined ? '返回回放结果' : '全部修复任务'}</button>
        {run?.batch && batchId === undefined && !causes && <button className="btn small" onClick={() => {
          setOperations(false); setBatchId(run.batch); overview();
        }}>查看所在批次</button>}
        {run ? <FixReport projectId={project.id} key={run.id} run={run} busy={busy} visit={id => act(() => visit(id))} decide={(key,answer) => act(async () => {
          await api.fixDecision(project.id,run.id,run.steps.length,key,answer);
        })}/> : !loadError && <p role="status">正在读取任务记录…</p>}
      </> : !runs ? !loadError && <p role="status">正在读取项目任务…</p> : <>
        <div className="tool-buttons">
          {actions.length ? <button className="btn primary" onClick={() => edit(true)}><Plus aria-hidden="true"/>新建修复任务</button> :
            <><p>先在项目设置中添加一条用于验收的项目命令。</p><button className="btn" onClick={settings}>打开项目设置</button></>}
          <button className="btn" onClick={() => setBatchId('')}>批量修复</button>
          <button className="btn" onClick={() => setReplayBatch('')}>历史回放</button>
          <button className="btn" onClick={() => setCauses(true)}>根因分析</button>
          <button className="btn" onClick={()=>setOperations(true)}>交付与效率</button>
        </div>
        {runs.length ? <FixOverview runs={runs} select={select}/> : <p className="fix-note">填写缺陷和验收条件。Maestro 会在独立工作树中安排修复、测试和交叉审阅。需要你决定的问题会进入「待处理」。</p>}
      </>}
    </div>
  </Dialog>;
}
