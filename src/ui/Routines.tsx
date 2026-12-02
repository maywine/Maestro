import { useEffect, useState } from 'react';
import type { Project, Routine, RoutineInput, RoutineRun } from '../core/types.ts';
import { agents, api, Dialog, ErrorLine, explain, states } from './shared.tsx';

export function Routines({ project, open, close }: {
  project: Project; open: (id: string, projectId: string) => void; close: () => void;
}) {
  const [items,setItems] = useState<Routine[]>([]);
  const [selected,select] = useState('');
  const [edit,setEdit] = useState<RoutineInput | null>(null);
  const [runs,setRuns] = useState<RoutineRun[]>([]);
  const [confirm,setConfirm] = useState(false);
  const [error,setError] = useState('');
  const [readError,setReadError] = useState('');
  const [loading,setLoading] = useState(true);
  const [busy,setBusy] = useState(false);
  const [revision,refresh] = useState(0);
  const item = items.find(r => r.id === selected) || items[0];
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const items = await api.routineList(project.id);
        const id = (items.find(r => r.id === selected) || items[0])?.id;
        const runs = id ? await api.routineHistory(project.id,id) : [];
        if (current) { setItems(items); setRuns(runs); setReadError(''); }
      } catch (e) {
        if (current) setReadError(explain(e).replace('未知的服务请求','请升级开发机上的 Maestro 服务以使用项目任务'));
      } finally {
        if (current) { setLoading(false); timer = setTimeout(read,5000); }
      }
    }
    setLoading(true);
    void read();
    return () => { current = false; clearTimeout(timer); };
  }, [project.id,selected,revision]);
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await fn(); refresh(n => n+1); }
    catch (e) { setError(explain(e)); }
    finally { setBusy(false); }
  }
  async function visit(id: string) {
    const session = await api.viewHostSession(project.target,id);
    open(session.id,session.projectId);
  }
  return <Dialog title={'项目任务 · ' + project.name} close={close} wide>
    <ErrorLine>{error || readError}</ErrorLine>
    {edit ? <form className="project-tools" onSubmit={e => {
      e.preventDefault();
      void act(async () => { await api.routineSave(project.id,edit); select(edit.id); setEdit(null); });
    }}>
      <label>任务名称<input required maxLength={80} autoFocus value={edit.name} onChange={e => setEdit({...edit,name:e.target.value})}/></label>
      <label>Agent<select value={edit.agent} onChange={e => setEdit({...edit,agent:e.target.value as RoutineInput['agent']})}>
        <option value="codex">Codex</option><option value="agy">Antigravity</option></select></label>
      <label>任务说明<textarea required maxLength={16000} value={edit.prompt} onChange={e => setEdit({...edit,prompt:e.target.value})}/></label>
      <label>每隔多少分钟运行（0 表示仅手动运行）<input type="number" required min={0} max={525600} step={1} value={edit.minutes}
        onChange={e => setEdit({...edit,minutes:Number(e.target.value)})}/></label>
      <div className="tool-buttons"><button disabled={busy} className="btn primary">保存任务</button>
        <button type="button" className="btn" disabled={busy} onClick={() => setEdit(null)}>取消</button></div>
    </form> : <section className="project-tools">
      <button className="btn" disabled={busy} onClick={() => { setConfirm(false); setEdit({id:crypto.randomUUID(),name:'',prompt:'',agent:'codex',minutes:0}); }}>新建任务</button>
      {loading ? <p role="status">正在读取项目任务…</p> : item ? <>
        <label>已保存的任务<select value={item.id} disabled={busy} onChange={e => { select(e.target.value); setConfirm(false); }}>
          {items.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
        <p>{agents[item.agent]} · {item.minutes ? '每 ' + item.minutes + ' 分钟 · 下次 ' + new Date(item.next).toLocaleString() : '仅手动运行'}</p>
        <pre>{item.prompt}</pre>
        <div className="tool-buttons">
          <button className="btn primary" disabled={busy} onClick={() => act(async () => {
            const storageKey = 'maestro.routineRun.' + project.id + '.' + item.id;
            const key = localStorage.getItem(storageKey) || crypto.randomUUID();
            localStorage.setItem(storageKey,key);
            const remote = await api.routineRun(project.id,item.id,key);
            await visit(remote);
            localStorage.removeItem(storageKey);
          })}>立即运行</button>
          <button className="btn" disabled={busy} onClick={() => { setConfirm(false); setEdit({...item}); }}>编辑任务</button>
          <button className="btn small" disabled={busy} onClick={() => setConfirm(true)}>删除任务…</button>
        </div>
        {confirm && <p>删除「{item.name}」并取消定时运行？
          <button className="btn" disabled={busy} onClick={() => setConfirm(false)}>保留任务</button>
          <button className="btn danger" disabled={busy} onClick={() => act(async () => {
            await api.routineDelete(project.id,item.id); setConfirm(false); select('');
          })}>确认删除</button></p>}
        <h3>最近运行</h3>
        {!runs.length && <p>此任务还没有运行记录。</p>}
        {runs.map(run => <button className="history-item" key={run.id} disabled={busy} onClick={() => act(() => visit(run.id))}>
          {new Date(run.started).toLocaleString()} · {run.state === 'idle' ?
            ({completed:'已完成',failed:'失败',interrupted:'已停止'}[run.outcome] || states.idle) : states[run.state]}
        </button>)}
      </> : !readError && <p>此项目还没有保存任务。</p>}
    </section>}
  </Dialog>;
}
