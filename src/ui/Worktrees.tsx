import { useEffect, useState } from 'react';
import type { Session, TreeInspection, Worktree } from '../core/types.ts';
import { api, Dialog, ErrorLine, explain } from './shared.tsx';

export function Worktrees({ trees, sessions, open, close }: {
  trees: Worktree[]; sessions: Session[]; open: (id: string) => void; close: () => void;
}) {
  const [archived, setArchived] = useState(false);
  const [selected, setSelected] = useState('');
  const visible = trees.filter(tree => archived === (tree.status !== 'open'));
  const tree = visible.find(item => item.id === selected) || visible[0];
  return <Dialog title="项目工作树" close={close} wide>
    <label><input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)}/> 查看已归档和已清理的工作树</label>
    {tree ? <div className="project-tools">
      <label>工作树<select value={tree.id} onChange={e => setSelected(e.target.value)}>
        {visible.map(item => <option key={item.id} value={item.id}>{item.branch}</option>)}
      </select></label>
      <TreeDetails key={tree.id} tree={tree} sessions={sessions.filter(s => s.worktree?.id === tree.id)} open={open}/>
    </div> : <p>{archived ? '没有已归档的工作树。' : '没有使用中的独立工作树。'}</p>}
  </Dialog>;
}

function TreeDetails({ tree, sessions, open }: {tree: Worktree; sessions: Session[]; open: (id: string) => void}) {
  const [snapshot,setSnapshot] = useState<TreeInspection | null>(null);
  const [revision,refresh] = useState(0);
  const [error,setError] = useState('');
  const [confirm,setConfirm] = useState(false);
  const [busy,setBusy] = useState(false);
  const [loading,setLoading] = useState(false);
  useEffect(() => {
    let current = true;
    setSnapshot(null);
    setError('');
    setConfirm(false);
    if (tree.status === 'cleaned') { setLoading(false); return; }
    setLoading(true);
    api.inspectTree(tree.id).then(info => { if (current) setSnapshot(info); })
      .catch(e => { if (current) setError(explain(e)); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [tree.id,tree.status,revision]);
  async function mutate(clean: boolean) {
    setBusy(true);
    setError('');
    try {
      if (clean && snapshot) await api.cleanTree(tree.id,snapshot);
      else await api.archiveTree(tree.id,tree.status !== 'archived');
    } catch (e) { setError(explain(e)); }
    finally { setBusy(false); setConfirm(false); }
  }
  return <>
    <p><code>{tree.cwd}</code> · {tree.status === 'cleaned' ? '已清理' : tree.status === 'archived' ? '已归档' : '使用中'}</p>
    {sessions.length > 0 && <div className="tool-buttons">关联会话
      {sessions.map(session => <button key={session.id} className="btn small" onClick={() => open(session.id)}>{session.title}</button>)}
    </div>}
    {loading && <p role="status">正在检查工作树…</p>}
    {snapshot && (snapshot.missing ? <p>开发机上的工作树目录已移除。</p> : <>
      <p>相对 {snapshot.base || '未知基准分支'} · {{merged:'已合并',unmerged:'未合并',unknown:'合并状态未知'}[snapshot.merged]}</p>
      {snapshot.changes.length ? <details><summary>待保留的文件（最多显示 100 项）</summary><pre>{snapshot.changes.join('\n')}</pre></details> : <p>工作树干净。</p>}
    </>)}
    <ErrorLine>{error}</ErrorLine>
    {tree.status !== 'cleaned' && <div className="tool-buttons">
      <button className="btn small" disabled={busy || loading} onClick={() => refresh(n => n+1)}>刷新状态</button>
      <button className="btn" disabled={busy} onClick={() => mutate(false)}>{tree.status === 'archived' ? '恢复归档记录' : '归档记录'}</button>
      {tree.status === 'archived' && !confirm && snapshot && <button className="btn danger"
        disabled={busy || (!snapshot.missing && (snapshot.merged !== 'merged' || !!snapshot.changes.length))}
        onClick={() => setConfirm(true)}>清理工作树…</button>}
    </div>}
    {confirm && <section>
      <p>从开发机移除 <code>{snapshot?.root}</code>？分支和会话记录会保留。</p>
      <div className="tool-buttons"><button autoFocus className="btn" disabled={busy} onClick={() => setConfirm(false)}>保留目录</button>
        <button className="btn danger" disabled={busy} onClick={() => mutate(true)}>确认清理</button></div>
    </section>}
  </>;
}
