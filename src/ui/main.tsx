import {Workflows} from './Workflows.tsx';
import { TaskBoard } from './TaskBoard.tsx';
import { Fixes, type MergeFix } from './Fixes.tsx';
import { Routines } from './Routines.tsx';
import { Worktrees } from './Worktrees.tsx';
import { LabSettings } from './Labs.tsx';
import { ActionSettings } from './ProjectActions.tsx';
import type { RequestTarget } from '../desktop/api.ts';
import { hostLabel } from '../core/types.ts';
import type { Session } from '../core/types.ts';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ChevronRight, Folder, HardDrive, Layers2, PanelLeft, Plus, Server, X } from 'lucide-react';
import { agents, api, Dialog, ErrorLine, explain, useIndex } from './shared.tsx';
import { DesktopStatus } from './DesktopStatus.tsx';
import { Onboarding, ProjectForm, SessionForm } from './Setup.tsx';
import { HistoryPicker } from './HistoryPicker.tsx';
import { Hosts } from './Hosts.tsx';
import { CloseQuestion, questionTime } from './AsyncQuestions.tsx';
import { ProjectSessions } from './ProjectSessions.tsx';
import { HostProjects } from './HostProjects.tsx';
import { OrderToggle } from './SidebarRows.tsx';
import { Chat } from './Chat.tsx';
import { useWorkspaceSelection } from './useWorkspaceSelection.ts';
import { clearSessionDrafts } from './sessionDraft.ts';
import './style.css';

const narrowWindow = window.matchMedia('(max-width: 840px)');
function Rename({ session, close }: {session: Session; close: () => void}) {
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
function ConfirmDelete({ title, action, blocked, remove, close, children }: {
  title: string; action: string; blocked?: string; remove: () => Promise<void>; close: () => void; children: ReactNode;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { cancel.current?.focus(); }, []);
  async function confirm() {
    if (busy || blocked) return;
    setBusy(true); setError('');
    try { await remove(); }
    catch (err) { setError(explain(err)); setBusy(false); }
  }
  return <Dialog title={title} close={() => { if (!busy) close(); }}>
    {children}
    <ErrorLine>{blocked || error}</ErrorLine>
    <footer className="form-actions end">
      <button ref={cancel} className="btn" disabled={busy} onClick={close}>取消</button>
      <button className="btn danger" disabled={busy || !!blocked} onClick={confirm}>{busy ? '正在删除…' : action}</button>
    </footer>
  </Dialog>;
}

function DraftCleanup({ ids }: {ids: string[]}) {
  const [error, setError] = useState(false), [retry, setRetry] = useState(0);
  const batch = JSON.stringify(ids);
  useEffect(() => {
    const deleted: string[] = JSON.parse(batch);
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
function Brand({ close }: {close: (() => void) | null}) {
  return <div className="brand"><img src="./assets/maestro.svg" width="36" height="36" alt=""/><strong>Maestro</strong>
    {close && <button type="button" className="icon drawer-close" aria-label="收起侧栏" onClick={close}><X size={18}/></button>}
  </div>;
}
function App() {
  const [index, indexError] = useIndex();
  const { projects, sessions, project, projectSessions, session, select: choose, waiting } = useWorkspaceSelection(index);
  const [arrangingProjects, setArrangingProjects] = useState(false);
  const projectsByHost = Map.groupBy(projects, p => p.target);
  const sessionsByProject = Map.groupBy(sessions, s => s.projectId);
  const [modal, setModal] = useState('');
  const [fixId,setFixId] = useState('');
  const [mergeFix,setMergeFix] = useState<MergeFix>();
  function showFixes(id = '', seed?: MergeFix) {
    setMergeFix(seed);
    setFixId(id);
    setModal('fixes');
  }
  const [target,setTarget] = useState('');
  const [focus, setFocus] = useState<RequestTarget>();
  const [requestNavigation, setRequestNavigation] = useState(0);
  const clearFocus = useCallback((target: RequestTarget) => {
    setFocus(current => current === target ? undefined : current);
  }, []);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const deleteTarget = sessions.find(s => s.id === deleteId);
  const deleteHost = projects.find(p => p.id === deleteTarget?.projectId);
  const [deleteProjectId, setDeleteProjectId] = useState<string | null>(null);
  const projectToDelete = projects.find(p => p.id === deleteProjectId);
  const blockedSession = projectSessions.find(s => s.deletionBlock);
  const [narrow, setNarrow] = useState(narrowWindow.matches);
  const [sidebar, setSidebar] = useState(!narrowWindow.matches);
  const nav = useRef<HTMLElement>(null), toggle = useRef<HTMLButtonElement>(null);
  const drawer = narrow && sidebar;
  const setupRef = useRef<HTMLElement>(null);
  const settingsButton = useRef<HTMLButtonElement>(null);
  const running = sessions.filter(s => !s.offline && ['connecting','running','waiting','stopping','recovering'].includes(s.state)).length;
  useEffect(() => {
    function resize(event: MediaQueryListEvent) { setNarrow(event.matches); setSidebar(!event.matches); }
    narrowWindow.addEventListener('change', resize);
    return () => narrowWindow.removeEventListener('change', resize);
  }, []);
  useLayoutEffect(() => {
    if (drawer) (nav.current?.querySelector<HTMLElement>('.project-link[aria-current="true"], .host-heading[data-current] .host-toggle') || nav.current?.querySelector<HTMLElement>('button'))?.focus();
  }, [drawer]);
  useEffect(() => {
    if (!deleteId || deleteTarget) return;
    setDeleteId(null);
    if (drawer && !projectSessions.length) {
      setSidebar(false);
      requestAnimationFrame(() => setupRef.current?.querySelector<HTMLElement>('.session-form input:checked')?.focus());
      return;
    }
    (nav.current?.querySelector<HTMLElement>('.session-link[aria-current="true"]') || nav.current?.querySelector<HTMLElement>('.new-session'))?.focus();
  }, [deleteId, deleteTarget, drawer, projectSessions.length]);
  useEffect(() => {
    if (!deleteProjectId || projectToDelete) return;
    setDeleteProjectId(null);
    setModal('');
    (settingsButton.current || setupRef.current?.querySelector<HTMLElement>('.setup-page select'))?.focus();
  }, [deleteProjectId, projectToDelete]);
  function closeDrawer() {
    setSidebar(false);
    requestAnimationFrame(() => toggle.current?.focus());
  }
  function drawerKeys(e: React.KeyboardEvent<HTMLElement>) {
    if (!e.currentTarget.contains(e.target as Node)) return;
    if (e.key === 'Escape') { e.preventDefault(); closeDrawer(); }
    if (e.key !== 'Tab') return;
    const buttons = e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
    const first = buttons[0], last = buttons[buttons.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  function select(projectId: string, sessionId?: string | null, anchor?: string) {
    if (sessionId && anchor) {
      setFocus({projectId, sessionId, anchor});
      setRequestNavigation(n => n + 1);
    } else {
      setFocus(undefined);
    }
    choose(projectId, sessionId);
    if (narrow) setSidebar(false);
  }
  const openRequest = useRef((target: RequestTarget) => {});
  openRequest.current = target => {
    setModal('');
    setDeleteId(null);
    setDeleteProjectId(null);
    if (target.anchor.startsWith('fix-')) {
      select(target.projectId, target.sessionId || undefined);
      showFixes(target.anchor.slice(4));
    } else select(target.projectId, target.sessionId, target.anchor);
  };
  useEffect(() => api.onOpenRequest(target => openRequest.current(target)), []);
  function addProject() {
    setTarget(project?.target || '');
    if (project) setModal('project');
    else {
      if (narrow) setSidebar(false);
      requestAnimationFrame(() => setupRef.current?.querySelector<HTMLElement>('.setup-page :is(input, select)')?.focus());
    }
  }
  function addSession() {
    if (!project) { addProject(); return; }
    if (session) { setModal('session'); return; }
    if (narrow) setSidebar(false);
    requestAnimationFrame(() => {
      const form = setupRef.current?.querySelector<HTMLElement>('.session-form');
      (form?.querySelector<HTMLElement>('input:checked') || form?.querySelector<HTMLElement>('input'))?.focus();
    });
  }
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.altKey && e.key.toLowerCase() === 'n' && !document.querySelector('dialog[open]')) {
        e.preventDefault(); addSession();
      }
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [project?.id, session?.id, narrow]);
  const projectSaved = (id: string) => { select(id, null); setModal(''); };
  const sessionCreated = (id: string) => { if (project) select(project.id, id); setModal(''); };
  const close = () => setModal('');
  const chooseHostDirectory = (host: string) => { setTarget(host); setModal('host-directory'); };
  const manageHost = (host: string) => { setTarget(host); setModal('hosts'); };
  const pendingCount = index?.inbox.length ?? 0;
  return <div className={'app-shell ' + (sidebar ? 'nav-open' : 'nav-closed')}>
    {drawer && <div className="nav-scrim" onClick={closeDrawer}/>}
    <aside ref={nav} id="project-navigation" className="sidebar" aria-label="项目与会话" role={drawer ? 'dialog' : undefined}
      aria-modal={drawer || undefined} onKeyDown={drawer ? drawerKeys : undefined} inert={!sidebar}>
      <Brand close={drawer ? closeDrawer : null}/>
      <div className="side-scroll">
        <div className="workspace-actions"><button className="btn small" onClick={()=>setModal('inbox')}>待处理 <span className={'inbox-count' + (pendingCount ? ' pending' : '')}>{pendingCount}</span></button>
        <button className="btn small" onClick={()=>setModal('hosts')}>开发机管理</button></div>
        <section className="nav-group">
          <header><span>项目</span>
            <div className="nav-list-actions">
              {projects.length > projectsByHost.size && <OrderToggle kind="project" active={arrangingProjects} toggle={() => setArrangingProjects(!arrangingProjects)}/>}
              <button aria-label="添加项目" title="添加项目" onClick={addProject}><Plus size={16}/></button>
            </div>
          </header>
          {!projects.length && <div className="nav-empty"><Folder size={16}/> 尚未连接项目</div>}
          {index?.hosts.map(host => <HostProjects key={host} host={host} projects={projectsByHost.get(host) ?? []}
            sessionsByProject={sessionsByProject} currentId={project?.id} arranging={arrangingProjects}
            manage={manageHost} select={id => select(id, null)}/>)}
        </section>
        <ProjectSessions key={project?.id} sessions={projectSessions} currentId={session?.id}
          add={project ? addSession : undefined} history={() => setModal('history')}
          select={s => select(s.projectId, s.id)} remove={setDeleteId}/>
      </div>
      <DesktopStatus running={running}/>
    </aside>
    <main ref={setupRef} inert={drawer}>
      <header className="topbar"><button ref={toggle} className="icon" aria-label={sidebar ? '隐藏侧栏' : '显示侧栏'} aria-controls="project-navigation" aria-expanded={sidebar} onClick={() => setSidebar(!sidebar)}><PanelLeft size={18}/></button>
        <div className="breadcrumb"><span>工作区</span><ChevronRight size={13}/><b>{project?.name || '项目接入'}</b></div>
        <span className="top-info">{project ? <Server size={14}/> : <HardDrive size={14}/>}<code>{project?.target || '本机'}</code></span>
        <span className="sr-only" role="status">{!sidebar && pendingCount > 0 ? '有 ' + pendingCount + ' 项待处理' : ''}</span>
        {!sidebar && pendingCount > 0 && <button className="btn small pending-inbox" onClick={() => setModal('inbox')}>待处理 {pendingCount}</button>}
        {project && <button className="btn small" onClick={()=>setModal('board')}>任务中心</button>}
        {project && <button className="btn small" onClick={() => showFixes()}>缺陷修复</button>}
        {project && <button ref={settingsButton} className="btn small" onClick={() => setModal('settings')}>项目设置</button>}
        {!sidebar && session && <button className="btn small" onClick={addSession}><Plus size={14}/>新建会话</button>}
      </header>
      <DraftCleanup ids={index?.deletedDrafts ?? []}/>
      {indexError ? <ErrorLine>{indexError}</ErrorLine> : !index || waiting ? <p className="loading">正在读取工作区…</p> : !project ? <Onboarding hosts={index.hosts} manage={manageHost} choose={chooseHostDirectory}/> :
        session ? <Chat showFix={id => showFixes(id)} sessions={projectSessions} fixMerge={seed => showFixes('',seed)} key={JSON.stringify([session.id, session.contextStart, requestNavigation])} session={session} project={session.worktree ? {...project,cwd:session.worktree.cwd} : project} focus={focus?.sessionId === session.id ? focus : undefined} clearFocus={clearFocus} rename={() => setModal('rename')} compact={narrow} openSession={(id,anchor) => select(project.id,id,anchor)}/> :
        <div className="scroll-page"><section className="setup-page session-setup"><div className="head-icon"><Layers2 size={23}/></div>
          <h1>新建项目会话</h1><p className="lead">为 <strong>{project.name}</strong> 选择一个 Agent。你可以同时运行多个会话。</p>
          <div className="remote-path"><Server size={16}/><code>{hostLabel(project.target)}</code><ChevronRight size={13}/><code>{project.cwd}</code></div>
          <SessionForm key={project.id} project={project} created={sessionCreated}/>
        </section></div>}
    </main>
    {modal==='flows' && project && <Workflows key={project.id} project={project} close={close} open={sessionCreated}/>}
    {modal==='board' && project && <TaskBoard key={project.id} project={project} sessions={projectSessions}
      trees={index?.worktrees.filter(t=>t.projectId===project.id)??[]} open={sessionCreated} show={setModal} fix={showFixes} close={close}/>}
    {modal==='hosts' && <Hosts hosts={index?.hosts || []} reconnects={index?.reconnects || []} initial={target || project?.target} close={close} open={(id,projectId)=>{const p=projectId || sessions.find(s=>s.id===id)?.projectId;if(p){select(p,id);close();}}} addProject={chooseHostDirectory}/>}
    {modal==='inbox' && <Dialog title="待处理" wide close={close}>
      {!index?.inbox?.length && <p>所有项目的请求均已处理。</p>}
      {index?.inbox?.map(item=>{const s=sessions.find(s=>s.id===item.sessionId),p=projects.find(p=>p.id===(s?.projectId??item.projectId));return p&&<div className="inbox-row" key={(s?.id??p.id)+item.anchor}>
        <button className="history-item" onClick={()=>openRequest.current({projectId:p.id,sessionId:item.sessionId,anchor:item.anchor})}>
          {item.askedAt != null && <small className="question-meta">
            {item.hasFollowUp && <strong>可能已解决</strong>}<time>{questionTime(item.askedAt)}</time>
          </small>}
          <strong>{item.title}</strong><small>{hostLabel(p.target)} · {p.name}{s && ' · '+agents[s.agent]+' · '+s.title}{s?.offline?' · 离线':''}</small></button>
        {s && item.questionKey && <CloseQuestion sessionId={s.id} questionKey={item.questionKey}/>}
      </div>;})}
    </Dialog>}
    {(modal === 'project' || modal === 'host-directory') && <Dialog title="添加项目" close={close} wide><ProjectForm hosts={index?.hosts} initialHost={target} projects={projects} currentProject={projects.find(p=>p.target===target)} pickDirectory={modal === 'host-directory'} saved={projectSaved}/></Dialog>}
    {modal === 'session' && project && <Dialog title={'新建会话 · ' + project.name} close={close} wide><SessionForm project={project} created={sessionCreated}/></Dialog>}
    {modal === 'settings' && project && (!deleteProjectId || projectToDelete?.id === project.id) && <Dialog title="项目设置" close={close} wide><ProjectForm project={project} addAtNewLocation={projectSessions.length || index?.worktrees.some(t=>t.projectId===project.id) ? () => {setTarget(project.target);setModal('project');} : undefined} saved={close}/><ActionSettings key={project.id} projectId={project.id}/><LabSettings key={project.id} projectId={project.id}/>
      <div className="tool-buttons"><button className="btn" onClick={() => setModal('trees')}>项目工作树</button>
      <button className="btn" onClick={() => setModal('routines')}>项目任务</button></div>
      <footer className="form-actions"><button className="btn danger" onClick={() => setDeleteProjectId(project.id)}>删除项目…</button></footer></Dialog>}
    {modal === 'settings' && projectToDelete && projectToDelete.id === project?.id && <ConfirmDelete
      title={'删除项目「' + projectToDelete.name + '」？'} action="删除项目"
      blocked={blockedSession && '请先处理会话「' + blockedSession.title + '」。' + blockedSession.deletionBlock}
      close={() => setDeleteProjectId(null)} remove={async () => {
        await api.deleteProject(projectToDelete.id);
        try {
          localStorage.removeItem('maestro.probe.' + projectToDelete.id);
          for (const key of Object.keys(localStorage)) {
            if (key.startsWith('maestro.routineRun.' + projectToDelete.id + '.')) localStorage.removeItem(key);
          }
        } catch {}
      }}>
      <p className="remote-path"><code>{hostLabel(projectToDelete.target)}</code><ChevronRight size={13}/><code>{projectToDelete.cwd}</code></p>
      <p>将从本机删除项目设置、项目命令、预防建议和人工归因。{projectSessions.length ? '同时删除 ' + projectSessions.length + ' 个会话及其消息、截图和草稿。' : '此项目没有会话。'}此操作无法撤销。</p>
      <p>开发机保留项目文件、Git 工作树和原生会话历史。已启用的定时任务会继续运行。</p>
    </ConfirmDelete>}
    {modal === 'trees' && project && <Worktrees trees={index?.worktrees.filter(t => t.projectId === project.id) || []}
      sessions={projectSessions} open={sessionCreated} close={close}/>}
    {modal === 'fixes' && project && <Fixes showTask={(projectId,id)=>{select(projectId);showFixes(id);}} seed={mergeFix} key={project.id + fixId} project={project} initial={fixId} settings={() => setModal('settings')}
      open={(id,projectId) => { select(projectId,id); close(); }} close={close}/>}
    {modal === 'routines' && project && <Routines project={project} open={(id,projectId) => { select(projectId,id); close(); }} close={close}/>}
    {modal === 'history' && project && <HistoryPicker trees={index?.worktrees.filter(t=>t.projectId===project.id && t.status === 'open') || []} project={project} close={close} select={({ projectId, id }) => { select(projectId, id); close(); }}/>}
    {deleteTarget && <ConfirmDelete key={deleteId} title={'从开发机删除「' + deleteTarget.title + '」？'} action="从开发机删除会话"
      blocked={deleteTarget.deletionBlock} close={() => setDeleteId(null)} remove={() => api.deleteSession(deleteTarget.id)}>
      {deleteHost && <p className="remote-path"><code>{hostLabel(deleteHost.target)}</code><ChevronRight size={13}/><code>{deleteTarget.worktree?.cwd || deleteHost.cwd}</code></p>}
      <p>这会删除开发机上的 Maestro 会话和消息记录。所有连接此服务的客户端将在同步时移除该会话，清除缓存的消息、截图和草稿。此操作无法撤销。</p>
      <p>Codex 或 Antigravity 的原生历史和项目文件会保留。</p>
    </ConfirmDelete>}
    {modal === 'rename' && session && <Rename session={session} close={close}/>}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App/>);
