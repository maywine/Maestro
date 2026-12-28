import type { FormEvent } from 'react';
import type { Agent, AgentProject, Project, ProjectProbe } from '../core/types.ts';
import { hostLabel, localMac } from '../core/types.ts';
import { Fragment, useState } from 'react';
import { ArrowRight, Check, ChevronDown, Folder, FolderGit2, Laptop, LoaderCircle, Network, PlugZap, Server, SquareTerminal } from 'lucide-react';
import { DirectoryPicker } from './DirectoryPicker.tsx';
import { AddHostForm } from './Hosts.tsx';
import { AgentIcon, agents, agentIds, api, Dialog, ErrorLine, explain } from './shared.tsx';

function RouteDiagram({ connection }: {connection: string}) {
  return <div className="route-diagram" aria-label={'通过 ' + connection + ' 访问开发机上的项目'}>
    <span className="route-node"><Laptop/><span>本机界面</span></span>
    <span className="route-link"><i/><b>{connection}</b><i/></span>
    <span className="route-node"><Server/><span>开发机</span></span>
    <span className="route-link short"><i/></span>
    <span className="route-node"><FolderGit2/><span>项目目录</span></span>
  </div>;
}
const blank = { name: '', target: '', cwd: '', codexBin: '', agyBin: '' };

function connectionFields({ target, codexBin, agyBin } = blank) {
  return { target, codexBin, agyBin };
}

function folderName(path: string, target: string) {
  return (path.split('/').filter(Boolean).at(-1) || target).slice(0, 80);
}

function probeLocation(p: AgentProject) {
  return JSON.stringify([p.target.trim(), p.cwd, p.codexBin?.trim() || 'codex', p.agyBin?.trim() || 'agy']);
}

function lastProbe(project?: Project): ProjectProbe | null {
  if (!project) return null;
  try {
    const saved: {location: string; result: ProjectProbe} | null = JSON.parse(localStorage.getItem('maestro.probe.' + project.id) || 'null');
    return saved?.location === probeLocation(project) ? saved.result : null;
  } catch { return null; }
}

function rememberProbe(id: string, values: AgentProject, result: ProjectProbe) {
  try { localStorage.setItem('maestro.probe.' + id, JSON.stringify({ location: probeLocation(values), result })); } catch {}
}

export function ProjectForm({ project, projects = [], hosts = [], initialHost, currentProject, saved, addAtNewLocation, configureCLI = false, pickDirectory = false }: {
  project?: Project; projects?: Project[]; hosts?:string[]; initialHost?:string; currentProject?: Project; saved: (id: string) => void; addAtNewLocation?: () => void; configureCLI?: boolean; pickDirectory?: boolean;
}) {
  const targets = [...new Set([...(api.supportsLocalMac ? [localMac] : []), ...(project ? [project.target] : []), ...hosts, ...projects.map(p => p.target)])];
  const [selectedHost, setSelectedHost] = useState(project?.target || initialHost || currentProject?.target || '');
  const [values, setValues] = useState(() => project || { ...blank, ...connectionFields(currentProject), target: initialHost || currentProject?.target || '' });
  const [error, setError] = useState('');
  const [picking, setPicking] = useState(pickDirectory);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probe, setProbe] = useState(() => lastProbe(project));
  const update = (fields: Partial<AgentProject>) => {
    setValues(previous => ({ ...previous, ...fields }));
    if (Object.keys(fields).some(key => key !== 'name')) setProbe(null);
    setError('');
  };
  function changeConnection(fields: Partial<AgentProject>) {
    const autoNamed = values.cwd && !project && values.name === folderName(values.cwd, values.target);
    update({ ...fields, cwd: '', name: autoNamed ? '' : values.name });
  }
  function chooseHost(target: string) {
    const source = currentProject?.target === target ? currentProject : projects.find(p => p.target === target);
    setSelectedHost(target);
    changeConnection({...connectionFields(source),target});
  }
  async function probeConnection() {
    setChecking(true); setProbe(null); setError('');
    try {
      const result = await api.probe(values);
      setProbe(result);
      if (project && probeLocation(project) === probeLocation(values)) rememberProbe(project.id, values, result);
    } catch (e) { setError(explain(e)); }
    finally { setChecking(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (checking || saving) return;
    if (!values.cwd) { setPicking(true); return; }
    setSaving(true); setError('');
    try {
      const id = project ? await api.editProject({ ...values, id: project.id }) : await api.addProject(values);
      if (probe) rememberProbe(id, values, probe);
      saved(id);
    } catch (e) { setError(explain(e)); }
    finally { setSaving(false); }
  }
  function chooseDirectory(cwd: string) {
    const useFolderName = !values.name || (!project && values.name === folderName(values.cwd, values.target));
    update({ cwd, name: useFolderName ? folderName(cwd, values.target) : values.name });
    setPicking(false);
  }
  if (picking) return <DirectoryPicker target={values.target} initialPath={values.cwd} choose={chooseDirectory} cancel={() => setPicking(false)}/>;
  return <form className="project-form" onSubmit={submit}>
    <fieldset disabled={checking || saving}>
      {!configureCLI && <div className={values.cwd ? 'fields two' : 'fields'}>
        {values.cwd && <label>项目名称<input required maxLength={80} placeholder="例如：官网前端" value={values.name} onChange={e => update({ name: e.target.value })}/></label>}
        {targets.length > 0 && <label>开发机<select className="mono" value={selectedHost} onChange={e => chooseHost(e.target.value)}>
          {targets.map(target => <option key={target} value={target}>{hostLabel(target)}</option>)}
          <option value="">连接新开发机…</option>
        </select></label>}
        {!selectedHost && <label className={targets.length ? 'full-field' : undefined}>SSH 地址<input required readOnly={!!addAtNewLocation} className="mono" autoCapitalize="off" spellCheck={false} placeholder="dev@server 或 SSH 别名" value={values.target} onChange={e => changeConnection({ target: e.target.value })}/></label>}
      </div>}
      {values.cwd && <>
      {!configureCLI && <div className="selected-directory"><span>{values.target === localMac ? '本机项目目录' : '远端项目目录'}</span><div><Folder size={16}/><code>{values.cwd}</code><button type="button" className="btn small" onClick={addAtNewLocation || (() => setPicking(true))}>{addAtNewLocation ? '用新位置添加项目' : '更改目录'}</button></div></div>}
      {project && (values.target !== project.target || values.cwd !== project.cwd) &&
        <p className="ci-warning">更改开发机或目录会清除此项目的本机预防建议和人工归因。要保留这些记录，请另行添加项目。</p>}
      <details className="advanced" open={configureCLI || undefined}><summary><ChevronDown size={14}/> 自定义 CLI 路径</summary>
        <div className="fields two">
          <label>Codex<input autoFocus={configureCLI && !probe?.codex} className="mono" value={values.codexBin} placeholder="codex" onChange={e => update({ codexBin: e.target.value })}/></label>
          <label>Antigravity<input autoFocus={configureCLI && probe?.codex && !probe.agy} className="mono" value={values.agyBin} placeholder="agy" onChange={e => update({ agyBin: e.target.value })}/></label>
        </div>
        <p className="field-note">每轮发送时启动这里指定的 CLI。升级后，在原会话发送下一条消息即可使用新版。</p>
      </details>
      </>}
      {!values.cwd && !selectedHost && <div className="field-note"><SquareTerminal size={15}/><span>首次连接前，请在本机终端用 <code>ssh {values.target || '主机别名'}</code> 确认主机指纹，并配置密钥登录。</span></div>}
      {probe && <div className={'probe-result' + (probe.codex && probe.agy ? '' : ' partial')} role="status">
        {values.target === localMac ? '本机项目目录可用' : 'SSH 和项目目录可用'}
        <dl>{agentIds.map(key => <Fragment key={key}>
          <dt>{agents[key]}</dt>
          <dd>{probe.details?.[key] || (probe[key] ? '已找到' : '未找到')}</dd>
        </Fragment>)}</dl>
      </div>}
      <ErrorLine>{error}</ErrorLine>
      <footer className={values.cwd ? "form-actions" : "form-actions end"}>
        {values.cwd && <button className="btn subtle" type="button" onClick={probeConnection}>{checking ? <LoaderCircle className="spin" aria-hidden="true"/> : <PlugZap aria-hidden="true"/>} {checking ? '正在检测…' : '检测连接'}</button>}
        <button className="btn primary" type="submit" value="save">{!values.cwd ? (values.target === localMac ? '选择本机目录' : '连接并选择目录') : project ? '保存设置' : '添加项目'} <ArrowRight/></button>
      </footer>
    </fieldset>
  </form>;
}
export function Onboarding({ hosts, manage, choose }: {hosts: string[]; manage: (host: string) => void; choose: (host: string) => void}) {
  const [selection, setSelection] = useState<string | null>(null);
  const targets = [...new Set([...(api.supportsLocalMac ? [localMac] : []), ...hosts])];
  const host = selection ?? targets[0] ?? '';
  const connection = host.startsWith('wsl:') ? 'WSL' : !host && api.supportsWsl ? 'SSH / WSL' : 'SSH';
  return <div className="scroll-page"><section className="setup-page">
    <div className="head-icon"><Network size={23}/></div>
    <h1>连接第一个项目</h1>
    <p className="lead">{host === localMac ? '选择这台 Mac 上的项目目录，然后使用本机的 Codex 或 Antigravity。' : host ? '选择开发机上的项目目录，然后创建第一个会话。' : '连接开发机后，可以安装服务并选择项目目录。'}</p>
    {host !== localMac && <RouteDiagram connection={connection}/>}
    {host ? <form className="project-form" onSubmit={event => { event.preventDefault(); choose(host); }}>
      <label>开发机<select value={host} onChange={event => setSelection(event.target.value)}>
        {targets.map(target => <option key={target} value={target}>{hostLabel(target)}</option>)}
        <option value="">连接新开发机…</option>
      </select></label>
      <footer className="form-actions">
        {host !== localMac && <button type="button" className="btn subtle" onClick={() => manage(host)}>开发机管理</button>}
        <button className="btn primary">选择项目目录 <ArrowRight/></button>
      </footer>
    </form> : <AddHostForm chooseDirectory={choose} cancel={targets.length ? () => setSelection(null) : undefined}
      connected={target => { setSelection(target); manage(target); }}/>}
  </section></div>;
}
export function SessionForm({ project, created }: {project: Project; created: (id: string) => void}) {
  const defaults=localStorage.getItem('maestro.defaults.'+project.id)?.split('@');
  const [isolated,setIsolated] = useState(defaults?.[1]==='tree');
  const [operation] = useState(()=>crypto.randomUUID());
  const probe = lastProbe(project);
  const [choice, setChoice] = useState<Agent | null>(agentIds.find(id=>id===defaults?.[0])??null);
  const [configuring, setConfiguring] = useState(false);
  const agent = choice ?? (probe ? agentIds.find(key => probe[key]) : 'codex');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(e: FormEvent) {
    if (!agent) { e.preventDefault(); return; }
    e.preventDefault(); setBusy(true); setError('');
    try { created(isolated ? await api.createTreeSession({projectId:project.id,agent,title,operation}) : await api.createSession({ projectId: project.id, agent, title })); }
    catch (err) { setError(explain(err)); }
    finally { setBusy(false); }
  }
  return <><form className="session-form" onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend>选择 Agent</legend>
      <div className="agent-choices">{agentIds.map(key =>
        <label key={key} className={'agent-choice ' + (agent === key ? 'chosen' : '')}>
          <input type="radio" name="agent" value={key} checked={agent === key} onChange={() => setChoice(key)}/>
          <span className={'agent-mark ' + key}><AgentIcon agent={key}/></span>
          <span><strong>{agents[key]}</strong><small>{probe ? (probe[key] ? '已找到 CLI' : '上次检测未找到 CLI') : key === 'codex' ? 'OpenAI · Codex CLI' : 'Google · agy CLI'}</small></span>
          <span className="radio-mark">{agent === key && <Check size={12}/>}</span>
        </label>)}</div>
      {probe && (!probe.codex || !probe.agy) && <button type="button" className="btn small configure-cli" onClick={() => setConfiguring(true)}>设置 CLI 路径</button>}
      <label>工作目录<select value={isolated ? 'tree' : 'shared'} onChange={e=>setIsolated(e.target.value==='tree')}><option value="shared">使用项目目录</option><option value="tree">从 HEAD 创建独立 Git 工作树和分支</option></select></label>
      <label>会话名称 <small>可选</small><input value={title} maxLength={100} placeholder="默认使用第一条消息命名" onChange={e => setTitle(e.target.value)}/></label>
      <ErrorLine>{error}</ErrorLine>
      <footer className="form-actions end"><button type="submit" className="btn primary" disabled={!agent}>创建会话 <ArrowRight/></button></footer>
    </fieldset>
  </form>{configuring && <Dialog title="设置 CLI 路径" close={() => setConfiguring(false)} wide>
    <ProjectForm project={project} configureCLI saved={() => { setChoice(null); setConfiguring(false); }}/>
  </Dialog>}</>;
}
