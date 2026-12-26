import { useId, useState } from 'react';
import { ChevronDown, ChevronRight, FolderGit2, Server } from 'lucide-react';
import { hostLabel, type Project, type Session } from '../core/types.ts';
import { SidebarRows } from './SidebarRows.tsx';

function Activity({ sessions }: { sessions: Session[] }) {
  if (sessions.some(s => !s.offline && s.state === 'waiting')) return <small className="nav-wait">等待确认</small>;
  if (sessions.some(s => !s.offline && ['connecting','running','stopping','recovering'].includes(s.state)))
    return <i className="nav-dot" role="img" aria-label="有运行中的会话"/>;
  return null;
}

export function HostProjects({ host, projects, sessionsByProject, currentId, arranging, manage, select }: {
  host: string; projects: Project[]; sessionsByProject: Map<string, Session[]>; currentId?: string; arranging: boolean;
  manage: (host: string) => void; select: (id: string) => void;
}) {
  const listId = useId();
  const storageKey = 'maestro.collapsedHost.' + host;
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(storageKey) === '1'; } catch { return false; }
  });
  const label = hostLabel(host);
  const action = (collapsed ? '展开' : '折叠') + '项目';
  const current = collapsed && projects.some(p => p.id === currentId);
  function toggle() {
    setCollapsed(!collapsed);
    try {
      if (collapsed) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, '1');
    } catch {}
  }
  return <div className="host-group">
    <div className="host-heading" data-current={current || undefined}>
      <button className="host-link" title={'查看开发机 · ' + label} onClick={() => manage(host)}>
        <Server size={14}/><span>{label}</span>
      </button>
      {collapsed && <Activity sessions={projects.flatMap(p => sessionsByProject.get(p.id) ?? [])}/>}
      {projects.length > 0 && <button className="host-toggle" onClick={toggle} title={action}
        aria-label={action + ' · ' + label + '，共 ' + projects.length + ' 个项目'} aria-controls={listId} aria-expanded={!collapsed}>
        {projects.length}{collapsed ? <ChevronRight size={16}/> : <ChevronDown size={16}/>}
      </button>}
    </div>
    <div id={listId} hidden={collapsed}>
      {!collapsed && <SidebarRows kind="project" items={projects} currentId={currentId}
        arranging={arranging} title={p => p.name} select={p => select(p.id)}>
        {p => <>
          <FolderGit2 size={17}/><span>{p.name}</span>
          <Activity sessions={sessionsByProject.get(p.id) ?? []}/>
        </>}
      </SidebarRows>}
    </div>
  </div>;
}
