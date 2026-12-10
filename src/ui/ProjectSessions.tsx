import { useState, type DragEvent } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, History, Plus, Trash2 } from 'lucide-react';
import type { Session } from '../core/types.ts';
import { AgentIcon, agents, api, ErrorLine, explain, sessionStatus } from './shared.tsx';

type Placement = 'before' | 'after';
const dragType = 'application/x-maestro-session';

function dropSide(event: DragEvent<HTMLElement>): Placement {
  const bounds = event.currentTarget.getBoundingClientRect();
  return event.clientY < bounds.top + bounds.height / 2 ? 'before' : 'after';
}

export function ProjectSessions({ sessions, currentId, select, remove, add, history }: {
  sessions: Session[]; currentId?: string; select: (session: Session) => void;
  remove: (id: string) => void; add?: () => void; history: () => void;
}) {
  const [arranging, setArranging] = useState(false);
  const [dragged, setDragged] = useState('');
  const [target, setTarget] = useState<{id: string; side: Placement} | null>(null);
  const [error, setError] = useState('');
  const movable = sessions.length > 1;
  function endDrag() {
    setDragged('');
    setTarget(null);
  }
  async function move(id: string, targetId: string, side: Placement) {
    setError('');
    try { await api.moveSession(id, targetId, side); }
    catch (err) { setError(explain(err)); }
  }
  return <section className="nav-group sessions">
    <header>
      <span>项目会话</span>
      <div className="session-list-actions">
        {movable && <button type="button" aria-label="调整会话顺序" title="调整会话顺序" aria-pressed={arranging}
          onClick={() => setArranging(!arranging)}><ArrowUpDown size={15}/></button>}
        {add && <button className="new-session" onClick={add}><Plus size={14}/>新建会话</button>}
      </div>
    </header>
    {add && <button className="project-link history-open" onClick={history}><History size={15}/>打开终端会话…</button>}
    {!sessions.length && <span className="nav-empty">会话会保存在这里</span>}
    <ErrorLine>{error}</ErrorLine>
    {sessions.map((session, index) => <div key={session.id} className="session-row"
      data-drop-side={target?.id === session.id ? target.side : undefined}
      onDragOver={event => {
        if (!dragged || !event.dataTransfer.types.includes(dragType)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const side = dropSide(event);
        if (dragged === session.id) setTarget(null);
        else if (target?.id !== session.id || target.side !== side) setTarget({id: session.id, side});
      }}
      onDragLeave={event => {
        if (target?.id === session.id && !event.currentTarget.contains(event.relatedTarget as Node | null)) setTarget(null);
      }}
      onDrop={event => {
        if (!dragged || event.dataTransfer.getData(dragType) !== dragged) return;
        event.preventDefault();
        if (dragged !== session.id) void move(dragged, session.id, dropSide(event));
        endDrag();
      }}>
      <button className={'session-link ' + (currentId === session.id ? 'selected' : '')}
        aria-current={currentId === session.id ? 'true' : undefined} draggable={movable}
        title={movable ? session.title + '（拖动调整顺序）' : session.title}
        onDragStart={event => {
          event.dataTransfer.setData(dragType, session.id);
          event.dataTransfer.effectAllowed = 'move';
          setDragged(session.id);
        }}
        onDragEnd={endDrag} onClick={() => select(session)}>
        <AgentIcon agent={session.agent} size={16}/>
        <span><b>{session.title}</b><small>{agents[session.agent]} · <span data-state={session.offline ? 'offline' : session.state}>{sessionStatus(session)}</span></small></span>
      </button>
      {arranging && movable ? <>
        <button className="icon move-session" disabled={index === 0} aria-label={'上移会话 · ' + session.title}
          title="上移会话" onClick={() => move(session.id, sessions[index - 1].id, 'before')}><ArrowUp size={15}/></button>
        <button className="icon move-session" disabled={index === sessions.length - 1} aria-label={'下移会话 · ' + session.title}
          title="下移会话" onClick={() => move(session.id, sessions[index + 1].id, 'after')}><ArrowDown size={15}/></button>
      </> : <button className="icon delete-session" aria-label={'从开发机删除会话 · ' + session.title} title="从开发机删除会话"
        onClick={() => remove(session.id)}><Trash2 size={15}/></button>}
    </div>)}
  </section>;
}
