import type { Agent, Project, HistoryItem, Worktree, SessionLocation } from '../core/types.ts';
import { useEffect, useRef, useState } from 'react';
import { AgentIcon, agents, agentIds, api, Dialog, ErrorLine, explain } from './shared.tsx';

type Select = (session: SessionLocation) => void;
function AgentHistory({ project, agent, select, treeId }: {project: Project; agent: Agent; select: Select; treeId?: string}) {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<{message: string; after?: string | null; item?: HistoryItem} | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const mounted = useRef(false);
  async function load(after?: string | null) {
    setBusy(true);
    setError(null);
    try {
      const page = await api.listHistory({ projectId: project.id, agent, cursor: after, treeId });
      if (mounted.current) {
        setItems((old) => (after ? [...old, ...page.sessions] : page.sessions));
        setCursor(page.cursor);
      }
    } catch (e) {
      if (mounted.current) setError({ message: explain(e), after });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    load(null);
    return () => {
      mounted.current = false;
    };
  }, []);
  async function open(item: HistoryItem) {
    setSelected(item.nativeId);
    setBusy(true);
    setError(null);
    try {
      const session = await api.openHistory({ projectId: project.id, treeId,...item });
      if (mounted.current) select(session);
    } catch (e) {
      if (mounted.current) setError({ message: explain(e), item });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <section className="history-group" aria-label={agents[agent]}>
      <h3>
        <AgentIcon agent={agent} size={16} />
        {agents[agent]}
      </h3>
      {items.map((s) => (
        <button className="history-item" key={s.nativeId} aria-current={s.nativeId === selected || undefined} disabled={busy} onClick={() => open(s)}>
          <strong>{s.title}</strong>
          <small>{s.updatedAt ? new Date(s.updatedAt).toLocaleString() : '时间未知'}</small>
        </button>
      ))}
      {busy && <p role="status">正在读取…</p>}
      {!busy && !error && !items.length && <p>当前项目没有历史会话。</p>}
      <ErrorLine>{error?.message}</ErrorLine>
      {error && (
        <button className="btn small" disabled={busy} onClick={() => error.item ? open(error.item) : load(error.after)}>
          {error.item ? '重试打开' : '重新查询'}
        </button>
      )}
      {!error && cursor && (
        <button className="btn small" disabled={busy} onClick={() => load(cursor)}>
          加载更多
        </button>
      )}
    </section>
  );
}

export function HistoryPicker({ project, close, select, trees }: {project: Project; close: () => void; select: Select; trees: Worktree[]}) {
  const [treeId,setTree] = useState('');
  return (
    <Dialog title={'打开终端会话 · ' + project.name} close={close} wide>
      {!!trees.length && <label>工作目录<select value={treeId} onChange={e=>setTree(e.target.value)}><option value="">项目目录</option>{trees.map(t=><option key={t.id} value={t.id}>{t.branch}</option>)}</select></label>}
      <p className="remote-path">
        <code>{project.target}</code>
        <code>{trees.find(t=>t.id===treeId)?.cwd || project.cwd}</code>
      </p>
      {agentIds.map((agent) => (
        <AgentHistory key={agent+treeId} treeId={treeId || undefined} agent={agent} project={project} select={select} />
      ))}
    </Dialog>
  );
}
