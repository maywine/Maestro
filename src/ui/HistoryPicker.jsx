import { useEffect, useRef, useState } from 'react';
import { AgentIcon, agents, api, Dialog, ErrorLine, explain } from './shared.jsx';

function AgentHistory({ project, agent, select }) {
  const [items, setItems] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(null);
  const mounted = useRef(false);
  async function load(after) {
    setBusy(true);
    setError(null);
    try {
      const page = await api.listHistory({ projectId: project.id, agent, cursor: after });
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
  async function open(item) {
    setSelected(item.nativeId);
    setBusy(true);
    setError(null);
    try {
      const session = await api.openHistory({ projectId: project.id, ...item });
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

export function HistoryPicker({ project, close, select }) {
  return (
    <Dialog title={'打开终端会话 · ' + project.name} close={close} wide>
      <p className="remote-path">
        <code>{project.target}</code>
        <code>{project.cwd}</code>
      </p>
      {Object.keys(agents).map((agent) => (
        <AgentHistory key={agent} agent={agent} project={project} select={select} />
      ))}
    </Dialog>
  );
}
