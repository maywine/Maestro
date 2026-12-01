import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Activity, ChevronRight, Folder, FolderGit2, HardDrive, History, Layers2, Monitor, PanelLeft, Plus, Server, Trash2, X } from 'lucide-react';
import { agents, AgentIcon, api, Dialog, ErrorLine, explain, sessionStatus, useIndex } from './shared.jsx';
import { Onboarding, ProjectForm, SessionForm } from './Setup.jsx';
import { HistoryPicker } from './HistoryPicker.jsx';
import { Chat } from './Chat.jsx';
import { useWorkspaceSelection } from './useWorkspaceSelection.js';
import { clearSessionDrafts } from './sessionDraft.js';
import './style.css';

const narrowWindow = window.matchMedia('(max-width: 840px)');
function Rename({ session, close }) {
  const [title, setTitle] = useState(session.title);
  const [error, setError] = useState('');
  return <Dialog title="重命名会话" close={close}><form onSubmit={async e => {
    e.preventDefault();
    try { await api.renameSession({ id: session.id, title }); close(); } catch (err) { setError(explain(err)); }
  }}>
    <label>会话名称<input autoFocus required maxLength={100} value={title} onChange={e => setTitle(e.target.value)}/></label>
    <ErrorLine>{error}</ErrorLine>
    <footer className="form-actions end"><button className="btn primary">保存</button></footer>
  </form></Dialog>;
}
function DeleteSession({ session, close }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  async function remove() {
    if (busy || session.deletionBlock) return;
    setBusy(true); setError('');
    try { await api.deleteSession(session.id); }
    catch (err) { setError(explain(err)); setBusy(false); }
  }
  return <Dialog title={'删除「' + session.title + '」？'} close={() => { if (!busy) close(); }}>
    <p>这会清除本机保存的消息、截图和草稿。开发机上的原生会话历史会保留。</p>
    <ErrorLine>{session.deletionBlock || error}</ErrorLine>
    <footer className="form-actions end">
      <button className="btn" autoFocus disabled={busy} onClick={close}>取消</button>
      <button className="btn danger" disabled={busy || !!session.deletionBlock} onClick={remove}>{busy ? '正在删除…' : '删除会话'}</button>
    </footer>
  </Dialog>;
}

function DraftCleanup({ ids }) {
  const [error, setError] = useState(false), [retry, setRetry] = useState(0);
  const batch = JSON.stringify(ids);
  useEffect(() => {
    const deleted = JSON.parse(batch);
    if (!deleted.length) return;
    let current = true;
    setError(false);
    clearSessionDrafts(deleted).then(() => { if (current) return api.clearedDrafts(deleted); })
      .catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [batch, retry]);
  return error && ids.length > 0 && <div className="draft-error" role="alert">会话已删除，本机草稿清理失败。
    <button className="btn small" onClick={() => setRetry(n => n + 1)}>重试清理</button></div>;
}
function Brand({ close }) {
  return <div className="brand"><img src="./assets/maestro.svg" width="36" height="36" alt=""/><strong>Maestro</strong>
    {close && <button type="button" className="icon drawer-close" aria-label="收起侧栏" onClick={close}><X size={18}/></button>}
  </div>;
}
function App() {
  const [index, indexError] = useIndex();
  const { projects, sessions, project, projectSessions, session, select: choose, waiting } = useWorkspaceSelection(index);
  const [modal, setModal] = useState('');
  const [deleteId, setDeleteId] = useState(null);
  const deleteTarget = sessions.find(s => s.id === deleteId);
  const [narrow, setNarrow] = useState(narrowWindow.matches);
  const [sidebar, setSidebar] = useState(!narrowWindow.matches);
  const nav = useRef(null), toggle = useRef(null);
  const drawer = narrow && sidebar;
  const setupRef = useRef(null);
  const running = sessions.filter(s => !s.offline && ['connecting','running','waiting','stopping','recovering'].includes(s.state)).length;
  useEffect(() => {
    function resize(event) { setNarrow(event.matches); setSidebar(!event.matches); }
    narrowWindow.addEventListener('change', resize);
    return () => narrowWindow.removeEventListener('change', resize);
  }, []);
  useLayoutEffect(() => {
    if (drawer) (nav.current.querySelector('.project-link[aria-current="true"]') || nav.current.querySelector('button')).focus();
  }, [drawer]);
  useEffect(() => {
    if (!deleteId || deleteTarget) return;
    setDeleteId(null);
    if (drawer && !projectSessions.length) {
      setSidebar(false);
      requestAnimationFrame(() => setupRef.current?.querySelector('.session-form input:checked')?.focus());
      return;
    }
    (nav.current.querySelector('.session-link[aria-current="true"]') || nav.current.querySelector('.new-session'))?.focus();
  }, [deleteId, deleteTarget, drawer, projectSessions.length]);
  function closeDrawer() {
    setSidebar(false);
    requestAnimationFrame(() => toggle.current?.focus());
  }
  function drawerKeys(e) {
    if (e.key === 'Escape') { e.preventDefault(); closeDrawer(); }
    if (e.key !== 'Tab') return;
    const buttons = nav.current.querySelectorAll('button:not(:disabled)');
    const first = buttons[0], last = buttons[buttons.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  function select(projectId, sessionId) {
    choose(projectId, sessionId);
    if (narrow) setSidebar(false);
  }
  function addProject() {
    if (project) setModal('project');
    else {
      if (narrow) setSidebar(false);
      requestAnimationFrame(() => setupRef.current?.querySelector('input')?.focus());
    }
  }
  function addSession() {
    if (!project) { addProject(); return; }
    if (session) { setModal('session'); return; }
    if (narrow) setSidebar(false);
    requestAnimationFrame(() => {
      const form = setupRef.current?.querySelector('.session-form');
      (form?.querySelector('input:checked') || form?.querySelector('input'))?.focus();
    });
  }
  useEffect(() => {
    const shortcut = e => {
      if ((e.ctrlKey || e.metaKey) && e.altKey && e.key.toLowerCase() === 'n' && !document.querySelector('dialog[open]')) {
        e.preventDefault(); addSession();
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [project?.id, session?.id, narrow]);
  const projectSaved = id => { select(id, null); setModal(''); };
  const sessionCreated = id => { select(project.id, id); setModal(''); };
  const close = () => setModal('');
  return <div className={'app-shell ' + (sidebar ? 'nav-open' : 'nav-closed')}>
    {drawer && <div className="nav-scrim" onClick={closeDrawer}/>}
    <aside ref={nav} id="project-navigation" className="sidebar" aria-label="项目与会话" role={drawer ? 'dialog' : undefined}
      aria-modal={drawer || undefined} onKeyDown={drawer ? drawerKeys : undefined} inert={!sidebar}>
      <Brand close={drawer ? closeDrawer : null}/>
      <div className="side-scroll">
        <section className="nav-group"><header><span>项目</span><button aria-label="添加项目" title="添加项目" onClick={addProject}><Plus size={16}/></button></header>
          {!projects.length && <div className="nav-empty"><Folder size={16}/> 尚未连接项目</div>}
          {projects.map(p => <button key={p.id} className={'project-link ' + (project?.id === p.id ? 'selected' : '')} onClick={() => select(p.id, null)} aria-current={project?.id === p.id ? 'true' : undefined}>
            <FolderGit2 size={17}/><span>{p.name}</span>{sessions.some(s => s.projectId === p.id && !s.offline && s.state === 'waiting') ? <small className="nav-wait">等待确认</small> : sessions.some(s => s.projectId === p.id && !s.offline && ['connecting','running','stopping','recovering'].includes(s.state)) && <i className="nav-dot" aria-label="有运行中的会话"/>}
          </button>)}
        </section>
        <section className="nav-group sessions"><header><span>项目会话</span>
          {project && <button className="new-session" onClick={addSession}><Plus size={14}/>新建会话</button>}
        </header>
          {project && <button className="project-link history-open" onClick={() => setModal('history')}><History size={15}/>打开终端会话…</button>}
          {!projectSessions.length && <span className="nav-empty">会话会保存在这里</span>}
          {projectSessions.map(s => <div key={s.id} className="session-row"><button className={'session-link ' + (session?.id === s.id ? 'selected' : '')} onClick={() => select(project.id, s.id)} aria-current={session?.id === s.id ? 'true' : undefined}>
            <AgentIcon agent={s.agent} size={15}/><span><b>{s.title}</b><small>{agents[s.agent]}{' · ' + sessionStatus(s)}</small></span>
          </button><button className="icon delete-session" aria-label={'删除会话 · ' + s.title} title="删除会话" onClick={() => setDeleteId(s.id)}><Trash2 size={15}/></button></div>)}
        </section>
      </div>
      <footer className="side-foot"><span className="device-icon"><Monitor size={18}/></span><div><strong>本机工作台</strong><small>{running ? `${running} 个会话运行中` : '本地会话存储'}</small></div><Activity size={16}/></footer>
    </aside>
    <main ref={setupRef} inert={drawer}>
      <header className="topbar"><button ref={toggle} className="icon" aria-label={sidebar ? '隐藏侧栏' : '显示侧栏'} aria-controls="project-navigation" aria-expanded={sidebar} onClick={() => setSidebar(!sidebar)}><PanelLeft size={18}/></button>
        <div className="breadcrumb"><span>工作区</span><ChevronRight size={13}/><b>{project?.name || '项目接入'}</b></div>
        <span className="top-info">{project ? <Server size={14}/> : <HardDrive size={14}/>}<code>{project?.target || '本机'}</code></span>
        {project && <button className="btn small" onClick={() => setModal('settings')}>项目设置</button>}
        {!sidebar && session && <button className="btn small" onClick={addSession}><Plus size={14}/>新建会话</button>}
      </header>
      <DraftCleanup ids={index?.deletedDrafts ?? []}/>
      {indexError ? <ErrorLine>{indexError}</ErrorLine> : !index || waiting ? <p className="loading">正在读取工作区…</p> : !project ? <Onboarding saved={projectSaved}/> :
        session ? <Chat key={session.id} session={session} project={project} rename={() => setModal('rename')} compact={narrow} openSession={sessionCreated}/> :
        <div className="scroll-page"><section className="setup-page session-setup"><div className="head-icon"><Layers2 size={23}/></div>
          <h1>新建项目会话</h1><p className="lead">为 <strong>{project.name}</strong> 选择一个 Agent。你可以同时运行多个会话。</p>
          <div className="remote-path"><Server size={16}/><code>{project.target}</code><ChevronRight size={13}/><code>{project.cwd}</code></div>
          <SessionForm key={project.id} project={project} created={sessionCreated}/>
        </section></div>}
    </main>
    {modal === 'project' && <Dialog title="添加远端项目" close={close} wide><ProjectForm projects={projects} currentProject={project} saved={projectSaved}/></Dialog>}
    {modal === 'session' && project && <Dialog title={'新建会话 · ' + project.name} close={close} wide><SessionForm project={project} created={sessionCreated}/></Dialog>}
    {modal === 'settings' && project && <Dialog title="项目设置" close={close} wide><ProjectForm project={project} addAtNewLocation={projectSessions.length ? () => setModal('project') : undefined} saved={close}/></Dialog>}
    {modal === 'history' && project && <HistoryPicker project={project} close={close} select={({ projectId, id }) => { select(projectId, id); close(); }}/>}
    {deleteTarget && <DeleteSession key={deleteId} session={deleteTarget} close={() => setDeleteId(null)}/>}
    {modal === 'rename' && session && <Rename session={session} close={close}/>}
  </div>;
}

createRoot(document.getElementById('root')).render(<App/>);
