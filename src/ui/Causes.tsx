import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Plus, RefreshCw } from 'lucide-react';
import { analyzeCauses, matchLessons } from '../core/causes.ts';
import type { CauseFinding, CauseGroup, CauseHistory, Incident, Lesson, LessonLibrary, LessonOption, LessonRef } from '../core/causes.ts';
import type { Agent, Project } from '../core/types.ts';
import { agents, api, Dialog, ErrorLine, explain } from './shared.tsx';

const reference = (item: LessonRef) => ({id:item.id,revision:item.revision});

export function LessonPicker({projectId,description,selected,change}: {
  projectId: string; description: string; selected: LessonRef[]; change: (items: LessonRef[]) => void;
}) {
  const [options,setOptions] = useState<LessonOption[]>([]);
  const [query,setQuery] = useState('');
  const [expand,setExpand] = useState(false);
  const [error,setError] = useState('');
  const [version,reload] = useState(0);
  useEffect(()=>{
    let active = true;
    api.lessonOptions(projectId).then(items=>{
      if (active) { setOptions(items); setError(''); }
    }).catch(cause=>active && setError(explain(cause)));
    return ()=>{ active = false; };
  },[projectId,version]);
  if (!options.length && !error) return null;
  const matches = matchLessons(options,description);
  const checked = (id: string) => selected.some(item=>item.id===id);
  const included = matches.filter(item=>checked(item.lesson.id));
  const suggested = matches.filter(item=>item.hits.length && !checked(item.lesson.id));
  const others = expand ? matches.filter(({lesson})=>!checked(lesson.id) &&
    [lesson.cause,lesson.keywords,lesson.prevention].join(' ').toLowerCase().includes(query.trim().toLowerCase())) : suggested.slice(0,3);
  return <section className="lesson-picker" aria-label="历史预防建议">
    <div className="cause-row">
      <strong>预防建议 · 已选 {selected.length} / 3</strong>
      <button type="button" className="btn small" onClick={()=>setExpand(!expand)}>{expand?'收起建议':'查找全部建议'}</button>
    </div>
    <ErrorLine>{error}</ErrorLine>
    {expand && <label>查找建议<input type="search" value={query}
      onKeyDown={event=>{if (event.key==='Enter') event.preventDefault();}} onChange={event=>setQuery(event.target.value)} placeholder="输入根因或关键词"/></label>}
    {[...included,...others].map(({lesson,hits})=><label className="lesson-option" key={lesson.id}>
      <input type="checkbox" checked={checked(lesson.id)} disabled={selected.length>=3 && !checked(lesson.id)}
        onChange={event=>change(event.target.checked ? [...selected,reference(lesson)] : selected.filter(item=>item.id!==lesson.id))}/>
      <span>{lesson.cause}<small>{lesson.local?'本项目':'跨项目共享'}{hits.length ? ' · 匹配 '+hits.join('、') : ''}</small>
        <span className="lesson-text">{lesson.prevention}</span></span>
    </label>)}
    <p className="fix-note">启动时仅将勾选的根因和预防措施交给修复与审阅 Agent。建议不会更改命令或授权范围。</p>
    {(expand || error || selected.length>0) && <button type="button" className="btn subtle small"
      onClick={()=>{change([]); reload(n=>n+1);}}>清空选择并刷新</button>}
  </section>;
}

interface EditorSeed {
  keys: string[];
  finding?: CauseFinding;
  lesson?: Lesson;
}

function LessonEditor({projectId,library,seed,cancel,done}: {
  projectId:string; library:LessonLibrary; seed:EditorSeed; cancel:()=>void; done:()=>void;
}) {
  const {lesson,keys,finding} = seed;
  const [existing,setExisting] = useState('');
  const [confirm,setConfirm] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const target = library.lessons.find(l=>l.id===existing);
  async function act(work:()=>Promise<unknown>) {
    setBusy(true); setError('');
    try { await work(); done(); }
    catch(cause) { setError(explain(cause)); }
    finally { setBusy(false); }
  }
  return <form className="project-tools" onSubmit={e=>{
    e.preventDefault();
    if (target) return void act(()=>api.manageLessons(projectId,keys,'assign',reference(target)));
    const data = new FormData(e.currentTarget);
    const field = (name:string)=>String(data.get(name) ?? '').trim();
    void act(()=>api.saveLesson(projectId,{cause:field('cause'),prevention:field('prevention'),keywords:field('keywords'),
      previous:lesson && reference(lesson),shared:data.has('shared'),applied:data.has('applied')},keys));
  }}>
    <h3>{lesson ? '编辑预防建议' : keys.length ? '为 '+keys.length+' 个缺陷归因' : '新增预防建议'}</h3>
    {!lesson && keys.length>0 && !!library.lessons.length && <label>归入已有根因<select autoFocus value={existing} onChange={e=>setExisting(e.target.value)}>
      <option value="">保存为新根因</option>
      {library.lessons.map(l=><option value={l.id} key={l.id}>{l.cause}</option>)}
    </select></label>}
    {target ? <p className="lesson-text">{target.prevention}</p> : <>
      <label>根因<input required name="cause" maxLength={120} defaultValue={finding?.cause} placeholder="例如，分页排序缺少唯一的次级排序键"/></label>
      <label>预防措施和回归检查<textarea required name="prevention" maxLength={1000} defaultValue={finding?.prevention}
        placeholder="说明应统一修改的行为，以及能够发现复发的测试。"/></label>
      <label>匹配关键词<input required name="keywords" maxLength={240} defaultValue={finding?.keywords} placeholder="分页，排序，游标"/></label>
      <label className="lesson-option"><input type="checkbox" name="applied" defaultChecked={!!lesson?.appliedAt}/>
        已落实预防措施，从标记之日起跟踪新缺陷</label>
      <label className="lesson-option"><input type="checkbox" name="shared" defaultChecked={lesson?.shared}/>
        允许此桌面上的其他项目选用这条建议</label>
      <p className="fix-note">共享内容包括根因、预防措施和关键词。请先去掉凭据和项目私有信息。取消共享不影响已经启动的任务。</p>
    </>}
    <ErrorLine>{error}</ErrorLine>
    <div className="tool-buttons">
      <button className="btn primary" disabled={busy}>{target?'确认归入':'保存建议'}</button>
      <button type="button" className="btn" disabled={busy} onClick={cancel}>取消</button>
      {lesson && <button type="button" className="btn subtle" disabled={busy} onClick={()=>setConfirm(true)}>删除建议…</button>}
    </div>
    {lesson && confirm && <div className="fix-decision">
      <p>删除本机建议和人工关联后，历史记录将按候选根因重新分组。</p>
      <div className="tool-buttons">
        <button type="button" className="btn" disabled={busy} onClick={()=>setConfirm(false)}>保留</button>
        <button type="button" className="btn danger" disabled={busy} onClick={()=>act(()=>api.manageLessons(projectId,[],'remove',reference(lesson)))}>确认删除</button>
      </div>
    </div>}
  </form>;
}

function EvidenceRow({item,selected,toggle,report,restorable,restore}: {
  item:Incident; selected:boolean; toggle:()=>void; report:(id:string)=>void; restorable:boolean; restore:()=>void;
}) {
  const latest=item.sources[0];
  return <div className="cause-evidence">
    <label className="lesson-option"><input type="checkbox" checked={selected} onChange={toggle}/>
      <span>{latest.issue}<small>{new Date(item.ended).toLocaleDateString()} · {item.sources.length} 条来源 · 返修 {item.reworks} 次 · 人工介入 {item.interventions} 次</small></span>
    </label>
    <details>
      <summary>查看依据</summary>
      {item.sources.map(source=><section key={source.id}>
        <strong>{source.issue}</strong>
        <p className="fix-note">{new Date(source.ended).toLocaleString()} · {source.analysis?'专项分析':source.id.startsWith('git:')?'提交说明':'修复总结'}</p>
        {source.id.startsWith('git:') ? <code>{source.id.slice(4)}</code> :
          <button className="btn small" onClick={()=>report(source.id.slice(4))}>打开修复报告</button>}
        {source.summary && <pre>{source.summary}</pre>}
        {source.finding.cause && <p>候选根因 · {source.finding.cause}</p>}
      </section>)}
      {restorable && <button className="btn small" onClick={restore}>恢复自动归因</button>}
    </details>
  </div>;
}

export function Causes({project,close,back,report,visit}: {
  project:Project; close:()=>void; back:()=>void; report:(id:string)=>void; visit:(id:string)=>Promise<void>;
}) {
  const [history,setHistory]=useState<CauseHistory>();
  const [library,setLibrary]=useState<LessonLibrary>({lessons:[],links:{}});
  const [days,setDays]=useState(90);
  const [includeGit,setGit]=useState(true);
  const [revision,refresh]=useState(0);
  const [mode,setMode]=useState<'ranked'|'unknown'|'library'|'ignored'>('ranked');
  const [editor,setEditor]=useState<EditorSeed>();
  const [chosen,choose]=useState<string[]>([]);
  const [agent,setAgent]=useState<Agent>('codex');
  const [error,setError]=useState('');
  const [loadError,setLoadError]=useState('');
  const [loading,setLoading]=useState(true);
  const [busy,setBusy]=useState(false);
  const [checking,setChecking]=useState(false);
  const request=useRef(crypto.randomUUID());
  useEffect(()=>{
    let active=true, timer:ReturnType<typeof setTimeout>;
    async function read() {
      setLoading(true);
      try {
        const [data,notes]=await Promise.all([api.causeHistory(project.id,includeGit),api.lessonLibrary(project.id)]);
        if (!active) return;
        setHistory(data); setLibrary(notes); setLoadError('');
        if (data.analysis?.state==='running') timer=setTimeout(read,4000);
      } catch(cause) {
        if (active) setLoadError(explain(cause).replace('未知的服务请求','请升级开发机服务以使用根因分析'));
      } finally {if (active) setLoading(false);}
    }
    void read();
    return ()=>{active=false;clearTimeout(timer);};
  },[project.id,revision,includeGit]);
  const data=analyzeCauses(history?.evidence ?? [],library,days);
  const groups=data.ranked.filter(g=>mode==='library' ? g.lesson : g.incidents.length);
  const items=[...data.ranked.flatMap(g=>g.incidents),...data.unknown];
  const selected=items.filter(i=>chosen.includes(i.key));
  const sources=selected.flatMap(item=>item.sources);
  const analysis=history?.analysis;
  const running=analysis?.state==='running';
  function clear() {
    choose([]); setChecking(false); setError(''); request.current=crypto.randomUUID();
  }
  function reload() {
    clear(); setEditor(undefined); refresh(n=>n+1);
  }
  async function act(work:()=>Promise<unknown>) {
    setBusy(true); setError('');
    try { await work(); reload(); }
    catch(cause) {setError(explain(cause));}
    finally {setBusy(false);}
  }
  function link(keys:string[],operation:'restore'|'ignore') {
    void act(()=>api.manageLessons(project.id,keys,operation));
  }
  function evidence(item:Incident) {
    return <EvidenceRow key={item.key} item={item} selected={chosen.includes(item.key)} report={report}
      toggle={()=>{setChecking(false); request.current=crypto.randomUUID();choose(chosen.includes(item.key) ? chosen.filter(k=>k!==item.key) : [...chosen,item.key]);}}
      restorable={Object.hasOwn(library.links,item.key)} restore={()=>link([item.key],'restore')}/>;
  }
  function groupRow(group:CauseGroup,index:number) {
    const {lesson,incidents,finding}=group;
    const trend=incidents.length-group.previous;
    return <details key={group.key} className="cause-group">
      <summary>
        <span>{mode==='ranked' && index<5 && <b>{index+1} · </b>}{finding.cause}</span>
        <span className="cause-badge">{lesson?'已保存':'候选'}</span>
        <strong>{incidents.length} 个缺陷</strong>
      </summary>
      <div className="cause-body">
        <p className="fix-note">{days>0 && '上期 '+group.previous+' 个 · 变化 '+(trend>0?'+':'')+trend+' · '}
          人工介入 {incidents.reduce((n,i)=>n+i.interventions,0)} 次 · 返修 {incidents.reduce((n,i)=>n+i.reworks,0)} 次</p>
        {finding.prevention && <p className="lesson-text">{finding.prevention}</p>}
        {finding.keywords && <p className="fix-note">关键词 · {finding.keywords}</p>}
        {lesson?.appliedAt && <p className="ci-warning">{new Date(lesson.appliedAt).toLocaleDateString()} 标记已落实 · 此后新增 {group.afterPrevention} 个缺陷</p>}
        {lesson?.shared && <p className="fix-note">此桌面上的其他项目可选用</p>}
        <div className="tool-buttons">
          <button className="btn small" onClick={()=>setEditor({lesson,finding,keys:lesson?[]:incidents.map(i=>i.key)})}>{lesson?'编辑建议':'核对并保存建议'}</button>
          {!!incidents.length && <button className="btn small" onClick={()=>{
            clear();choose(incidents.map(i=>i.key));
          }}>选择本组</button>}
        </div>
        {incidents.map(evidence)}
      </div>
    </details>;
  }
  return <Dialog title={'根因分析 · '+project.name} close={close} wide onEscape={editor?()=>setEditor(undefined):back}>
    <div className="fixes causes">
      {editor ? <LessonEditor projectId={project.id} library={library} seed={editor} cancel={()=>setEditor(undefined)} done={reload}/> :
      <section className="project-tools">
        <div className="cause-row">
          <button className="btn subtle" onClick={back}><ArrowLeft aria-hidden="true"/>返回缺陷修复</button>
          <button className="btn small" disabled={loading || busy} onClick={reload}><RefreshCw aria-hidden="true"/>刷新</button>
        </div>
        <div className="cause-row">
          <label>统计范围<select className="btn" value={days} onChange={e=>{clear();setDays(Number(e.target.value));}}>
            <option value="30">最近 30 天</option><option value="90">最近 90 天</option><option value="0">全部已读取记录</option>
          </select></label>
          <label className="lesson-option"><input type="checkbox" checked={includeGit} onChange={e=>{
            clear();setHistory(undefined);setGit(e.target.checked);
          }}/>纳入 Git 修复提交</label>
        </div>
        <ErrorLine>{error || loadError}</ErrorLine>
        {history?.warnings?.map(message=><p key={message} className="ci-warning">{message}</p>)}
        {loading && <p role="status" className="fix-note">正在核对历史记录…</p>}
        {history && <>
          <div className="fix-metrics">
            <div>独立缺陷<strong>{data.total}</strong></div>
            <div>重复根因<strong>{data.recurring}</strong></div>
            <div>重复缺陷<strong>{data.repeats}</strong></div>
            <div>落实后新增<strong>{data.afterPrevention}</strong></div>
          </div>
          <p className="fix-note">统计通过验收的常规修复{includeGit?'和最近 300 条非合并提交中的修复记录':''}。优先按工单号合并，其次按 MR 地址合并。请核对候选根因。</p>
          {analysis && <div className="cause-row replay-origin">
            <span role="status">{analysis.summary}</span>
            <button className="btn small" disabled={busy} onClick={()=>act(()=>visit(analysis.session))}>打开分析会话</button>
          </div>}
          <div className="tool-buttons">
            {([['ranked','根因排行'],['unknown','未归因 '+data.unknown.length],['library','预防建议 '+library.lessons.length],['ignored','已忽略 '+data.ignored.length]] as const).map(([key,label])=>
              <button key={key} className="btn small" aria-pressed={key===mode} onClick={()=>{setChecking(false);setMode(key);}}>{label}</button>)}
          </div>
          {mode==='library' && <button className="btn small" onClick={()=>setEditor({keys:[]})}><Plus aria-hidden="true"/>新增建议</button>}
          {mode==='ranked' || mode==='library' ? groups.length ? groups.map(groupRow) :
            <p className="fix-note">{mode==='library'?'保存预防措施和关键词，在新修复任务中查找和复用。':'暂无可归类的根因。打开「未归因」选择记录，交给 Agent 分析或手动归因。'}</p> :
            mode==='unknown' ? data.unknown.length ? <>
              <button className="btn small" onClick={()=>{clear();choose(data.unknown.slice(0,10).map(item=>item.key));}}>选择最近 {Math.min(10,data.unknown.length)} 项</button>
              {data.unknown.map(evidence)}
            </> : <p className="fix-note">没有待归因记录。</p> :
            data.ignored.length ? data.ignored.map(item=><div className="cause-row" key={item.key}>
              <span>{item.sources[0].issue}</span><button className="btn small" onClick={()=>link([item.key],'restore')}>恢复</button>
            </div>) : <p className="fix-note">没有已忽略记录。</p>}
          {!!selected.length && <section className="cause-toolbar">
            <div className="tool-buttons">
              <strong>{selected.length} 个缺陷</strong>
              <button className="btn small primary" disabled={busy || running || sources.length>40} onClick={()=>setChecking(!checking)}>请 Agent 分析</button>
              <button className="btn small" disabled={busy} onClick={()=>setEditor({keys:selected.map(i=>i.key),finding:selected[0].finding})}>手动归因</button>
              <button className="btn small" disabled={busy} onClick={()=>link(selected.map(i=>i.key),'ignore')}>忽略</button>
              <button className="btn small" disabled={busy} onClick={clear}>清空</button>
            </div>
            {sources.length>40 && <p className="ci-warning">每次最多分析 40 条来源，请减少选择。</p>}
            {checking && <div className="replay-origin">
              <p>将在当前项目新建会话，向 Agent 提供所选的 {sources.length} 条记录。只请求只读分析，沿用开发机 CLI 权限。</p>
              <details><summary>核对将发送的记录</summary>
                <div className="cause-inputs">{sources.map(source=><section key={source.id}>
                  <strong>{source.issue}</strong>
                  <p>{source.id} · {new Date(source.ended).toLocaleString()} · 返修 {source.reworks} 次 · 人工介入 {source.interventions} 次</p>
                  {source.mr && <p>{source.mr}</p>}
                  {source.summary && <pre>{source.summary}</pre>}
                </section>)}</div>
              </details>
              <div className="cause-row">
                <select className="btn" aria-label="分析 Agent" value={agent} onChange={e=>{setAgent(e.target.value as Agent);request.current=crypto.randomUUID();}}>
                  <option value="codex">{agents.codex}</option><option value="agy">{agents.agy}</option>
                </select>
                <button className="btn primary" disabled={busy || running} onClick={()=>act(async()=>{
                  await api.causeAnalyze(project.id,request.current,sources.map(e=>e.id),agent);
                  setMode('ranked');
                })}>开始分析</button>
              </div>
            </div>}
          </section>}
        </>}
      </section>}
    </div>
  </Dialog>;
}
