import { useEffect, useMemo, useState } from 'react';
import { filePatch, numberedDiff } from '../core/diffs.ts';
import type { FileChange, Message } from '../core/types.ts';
import { api, Dialog, ErrorLine, explain } from './shared.tsx';

import { DiffViewer } from './DiffViewer.tsx';
import { ActionRunner, PullRequest } from './ProjectActions.tsx';

export function ReviewPanel({
  id, open, reviewer,
  messages, projectId, cwd,
  close,
  attach,
}: {
  id: string; open: (id: string) => void; reviewer: string;
  messages: Message[]; projectId: string; cwd: string;
  close: () => void;
  attach: (body: string) => void;
}) {
  const [pageKind,setPageKind] = useState('diff');
  const [expanded, setExpanded] = useState(false);
  const groups = useMemo(() => {
    const result = new Map<string, { time: number; files: FileChange[]; snapshot: boolean }>();
    for (const m of messages) {
      if (!m.fileChanges || !m.originTurn) continue;
      const group = result.get(m.originTurn) || { time: m.time, files: [], snapshot: false };
      if (m.label === '本轮累计变更') {
        group.files = m.fileChanges;
        group.snapshot = true;
      } else if (!group.snapshot) group.files.push(...m.fileChanges);
      result.set(m.originTurn, group);
    }
    return [...result].reverse();
  }, [messages]);
  const [scope, setScope] = useState('turn'),
    [turn, setTurn] = useState(''),
    [base, setBase] = useState('');
  const [paths, setPaths] = useState<string[]>([]),
    [branches, setBranches] = useState<string[]>([]);
  const [file, setFile] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [patchResult, setPatchResult] = useState<{ key: string; text?: string; error?: string }>();
  const [selected, setSelected] = useState<number[]>([]),
    [notes, setNotes] = useState<Record<string, string>>({}),
    [reload, setReload] = useState(0);
  const currentTurn = groups.find(([key]) => key === turn) || groups[0];
  const group = currentTurn?.[1];
  const options = scope === 'turn' ? [...new Set(group?.files.map((f) => f.path))] : paths;
  const path = options.includes(file) ? file : options[0] || '';
  useEffect(() => {
    let live = true;
    setPaths([]);
    setError('');
    if (scope !== 'turn') {
      setBusy(true);
      api
        .reviewFiles(id, scope === 'branch' ? base : '')
        .then((r) => {
          if (!live) return;
          setBranches(r.branches);
          if (scope === 'branch' && !base)
            setBase(r.branches.find((b) => /\/(main|master)$/u.test(b)) || r.branches[0] || '');
          else setPaths(r.files);
        })
        .catch((e) => live && setError(explain(e)))
        .finally(() => live && setBusy(false));
    } else setBusy(false);
    return () => {
      live = false;
    };
  }, [scope, base, id, reload]);
  const noteKey = JSON.stringify([scope, scope === 'turn' ? currentTurn?.[0] : scope === 'branch' ? base : '', path]);
  const comment = notes[noteKey] || '';
  const reportedPatch =
    scope === 'turn'
      ? group?.files
          .filter((f) => f.path === path)
          .map(filePatch)
          .join('\n') || ''
      : '';
  const patchKey = JSON.stringify([id, noteKey, reload]);
  useEffect(() => {
    if (scope === 'turn' || !path) return;
    let live = true;
    api.reviewDiff(id, scope === 'branch' ? base : '', path)
      .then(text => { if (live) setPatchResult({key: patchKey, text}); })
      .catch(e => { if (live) setPatchResult({key: patchKey, error: explain(e)}); });
    return () => { live = false; };
  }, [id, path, scope, base, patchKey]);
  const result = patchResult?.key === patchKey ? patchResult : undefined;
  const patch = scope === 'turn' ? reportedPatch : result?.text || '';
  const lines = useMemo(() => numberedDiff(patch), [patch]);
  useEffect(() => { setSelected([]); }, [patchKey, lines]);
  function toggleLine(index: number) {
    setSelected(prev => prev.includes(index) ? prev.filter(i => i !== index) : [...prev, index].sort((a, b) => a - b));
  }
  function addToDraft(text: string) {
    attach(text);
    close();
  }
  function add() {
    const refs = selected
      .map((i) => lines[i])
      .filter(Boolean)
      .map((l) => (l.next === undefined ? '旧 ' + l.old : '新 ' + l.next) + ' ' + l.text);
    const source =
      scope === 'turn'
        ? '轮次 ' + (currentTurn?.[0] || '')
        : scope === 'branch'
          ? '对比 ' + base
          : '工作区';
    addToDraft([path + '（' + source + '）', ...refs, comment.trim()].join('\n'));
  }
  const reading = expanded && pageKind === 'diff' && !!path && !result?.error;
  return (
    <Dialog wide title={reading ? '代码变更' : '审阅变更'} close={close} onEscape={reading ? () => setExpanded(false) : undefined}>
      <nav className="tool-buttons" aria-label="审阅工具">
        {Object.entries({diff:'代码变更',actions:'项目命令',pr:'PR 与 CI'}).map(([key,title])=><button className="btn small" aria-pressed={pageKind === key} key={key} onClick={()=>setPageKind(key)}>{title}</button>)}
      </nav>
      {pageKind === 'actions' ? <ActionRunner id={id} projectId={projectId} cwd={cwd} attach={addToDraft}/> : pageKind === 'pr' ? <PullRequest id={id} open={open} reviewer={reviewer} attach={addToDraft}/> : <>
      <div className="review-fields">
        <label>
          变更范围
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="turn">会话轮次报告</option>
            <option value="workspace">整个工作区（含未提交文件）</option>
            <option value="branch">分支已提交变更</option>
          </select>
        </label>
        {scope === 'turn' && groups.length > 0 && (
          <label>
            轮次
            <select value={currentTurn?.[0]} onChange={(e) => setTurn(e.target.value)}>
              {groups.map(([key, g]) => (
                <option key={key} value={key}>
                  {new Date(g.time).toLocaleString()} · {key.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
        )}
        {scope === 'branch' && (
          <label>
            对比分支
            <select value={base} onChange={(e) => setBase(e.target.value)}>
              {branches.map((b) => (
                <option key={b} value={b}>
                  {b.replace(/^refs\//u, '')}
                </option>
              ))}
            </select>
          </label>
        )}
        {!!options.length && <label className="review-file">
          文件
          <select value={path} onChange={e => setFile(e.target.value)}>
            {options.map(p => <option key={p}>{p}</option>)}
          </select>
        </label>}
        {scope !== 'turn' && <button className="btn small" onClick={() => setReload(n => n + 1)}>刷新 Git 变更</button>}
      </div>
      <ErrorLine>{error}</ErrorLine>
      {options.length ? (
        <>
          {result?.error ? <ErrorLine>{result.error}</ErrorLine> :
            <DiffViewer lines={lines} selected={selected} toggle={toggleLine} loading={scope !== 'turn' && !result}
              path={path} expanded={reading} onExpand={() => setExpanded(value => !value)}/>}
          <label className="review-comment">
            审阅意见
            <textarea value={comment} onChange={(e) => setNotes({ ...notes, [noteKey]: e.target.value })} />
          </label>
          <footer className="form-actions end">
            {!!selected.length && <span className="diff-selected" role="status">已选 {selected.length} 行</span>}
            <button className="btn primary" disabled={!comment.trim()} onClick={add}>
              加入会话草稿
            </button>
          </footer>
        </>
      ) : (
        !error && (
          <p role="status">
            {busy
              ? '正在读取变更…'
              : scope === 'turn'
                ? '此会话尚无 Agent 报告的文件变更。'
                : '此范围没有文件变更。'}
          </p>
        )
      )}
      </>}
    </Dialog>
  );
}
