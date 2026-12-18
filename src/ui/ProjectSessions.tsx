import { useState } from 'react';
import { History, Plus, Trash2 } from 'lucide-react';
import type { Session } from '../core/types.ts';
import { AgentIcon, agents, sessionStatus } from './shared.tsx';
import { OrderToggle, SidebarRows } from './SidebarRows.tsx';

export function ProjectSessions({ sessions, currentId, select, remove, add, history }: {
  sessions: Session[]; currentId?: string; select: (session: Session) => void;
  remove: (id: string) => void; add?: () => void; history: () => void;
}) {
  const [arranging, setArranging] = useState(false);
  return <section className="nav-group sessions">
    <header>
      <span>项目会话</span>
      <div className="nav-list-actions">
        {sessions.length > 1 && <OrderToggle kind="session" active={arranging} toggle={() => setArranging(!arranging)}/>}
        {add && <button className="new-session" onClick={add}><Plus size={14}/>新建会话</button>}
      </div>
    </header>
    {add && <button className="project-link history-open" onClick={history}><History size={15}/>打开终端会话…</button>}
    {!sessions.length && <span className="nav-empty">会话会保存在这里</span>}
    <SidebarRows kind="session" items={sessions} currentId={currentId} arranging={arranging} title={s => s.title} select={select}
      action={s => <button className="icon delete-session" aria-label={'从开发机删除会话 · ' + s.title} title="从开发机删除会话"
        onClick={() => remove(s.id)}><Trash2 size={15}/></button>}>
      {session => <>
        <AgentIcon agent={session.agent} size={16}/>
        <span><b>{session.title}</b><small>{agents[session.agent]} · <span data-state={session.offline ? 'offline' : session.state}>{sessionStatus(session)}</span></small></span>
      </>}
    </SidebarRows>
  </section>;
}
