import { useEffect, useState } from 'react';
import type { FixRun, Session } from '../core/types.ts';
import { agents, api, ErrorLine, explain, sessionStatus } from './shared.tsx';
import { elapsed, phases, terminal } from './fixStatus.ts';

function FixSteps({ project, id, phase }: {project: string; id: string; phase: Session['fixPhase']}) {
  const [run,setRun] = useState<FixRun>();
  const [error,setError] = useState('');
  useEffect(() => {
    let active = true, timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const report = await api.fixReport(project, id);
        if (!active) return;
        setRun(report);
        setError('');
        if (terminal(report)) return;
      } catch (e) {
        if (!active) return;
        setError(explain(e));
      }
      timer = setTimeout(refresh, 5000);
    }
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [project,id,phase]);
  return <>
    <ErrorLine>{error}</ErrorLine>
    {!run && !error && <p role="status">正在读取执行记录…</p>}
    {run && <>
      <p>{run.issue} · 已返修 {run.reworks} 次</p>
      <ol>{run.steps.map((step,index) => <li key={index}>
        <span>{phases[step.phase]}{step.exitCode !== undefined && ' · 退出码 ' + step.exitCode}</span>
        <span>{step.ended ? elapsed(step.started, step.ended) : '进行中'}</span>
      </li>)}</ol>
    </>}
  </>;
}

export function TeamProgress({ session, sessions, open, report }: {
  session: Session; sessions: Session[]; open: (id: string) => void; report: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const fix = session.fixId;
  const root = session.handoff?.sourceId ?? session.id;
  const peers = sessions.filter(s => s.id !== session.id && s.projectId === session.projectId &&
    ((fix && s.fixId === fix) || s.id === root || s.handoff?.sourceId === root || s.handoff?.sourceId === session.id));
  if (!peers.length && !fix) return null;
  const group = [session,...peers];
  const done = group.filter(s => !s.offline && s.state === 'idle' && s.outcome === 'completed').length;
  return <details className="team-progress" onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>
      <strong>{fix ? '修复与审阅' : '协作会话'}</strong>
      <span>{fix && session.fixPhase ? phases[session.fixPhase] : '最近一轮已完成 ' + done + ' / ' + group.length}</span>
      {session.offline && <span>离线 · 上次同步</span>}
    </summary>
    <div>
      {group.map(s => <button key={s.id} aria-current={s.id === session.id || undefined}
        disabled={s.id === session.id} onClick={() => open(s.id)}>
        <span>{agents[s.agent]}{fix && s.fixId === fix && (s.fixMain ? ' · 修复' : ' · 审阅')}</span>
        <span>{s.title}</span><span>{sessionStatus(s)}</span>
      </button>)}
      {expanded && fix && !session.offline && <FixSteps key={fix} project={session.projectId} id={fix} phase={session.fixPhase}/>}
      {fix && <button className="btn small" disabled={!!session.offline} onClick={() => report(fix)}>查看修复详情</button>}
    </div>
  </details>;
}
