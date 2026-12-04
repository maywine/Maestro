import { useEffect, useMemo, useState } from 'react';
import { type DiffLine, filePatch, numberedDiff } from '../core/diffs.ts';
import type { FileChange, Message } from '../core/types.ts';
import { api, Dialog, ErrorLine, explain } from './shared.tsx';

import { useSessionDraft } from './sessionDraft.ts';
import { DiffViewer, lineLocation } from './DiffViewer.tsx';
import { ActionRunner, PullRequest } from './ProjectActions.tsx';

type SelectedLine = DiffLine & { index: number };
type ReviewNote = { path: string; source: string; comment: string; lines: SelectedLine[] };

function lineKey(line: DiffLine) {
  return JSON.stringify([line.old, line.next, line.text]);
}

export function ReviewPanel({
  id, open, reviewer,
  messages, projectId, cwd,
  close,
  attach,
}: {
  id: string; open: (id: string) => void; reviewer: string;
  messages: Message[]; projectId: string; cwd: string;
  close: () => void;
  attach: (body: string, clearReview?: boolean) => void;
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
  const [reload, setReload] = useState(0);
  const { draft, review, changeReview, error: draftError, retry } = useSessionDraft(id);
  const notes: Record<string, ReviewNote> = useMemo(() => JSON.parse(review || '{}'), [review]);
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
  const turnId = currentTurn?.[0];
  const source = scope === 'turn' ? '轮次 ' + turnId : scope === 'branch' ? '对比 ' + base : '工作区';
  const note = notes[noteKey];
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
  const currentLines = useMemo(() => new Map(lines.map((line, index) => [lineKey(line), index])), [lines]);
  const selected = (note?.lines || []).flatMap(line => {
    const index = currentLines.get(lineKey(line));
    return index === undefined ? [] : [index];
  });
  const entries = Object.values(notes).filter(entry => entry.comment.trim() || entry.lines.length);
  const fileCount = new Set(entries.map(entry => entry.path)).size;
  const hasEarlierLines = (scope === 'turn' || result?.text !== undefined) &&
    note?.lines.some(line => !currentLines.has(lineKey(line)));
  function updateNote(edit: (entry: ReviewNote) => ReviewNote) {
    if (scope === 'turn' && turnId !== turn && turnId) setTurn(turnId);
    if (path !== file) setFile(path);
    changeReview(previous => {
      const all: Record<string, ReviewNote> = JSON.parse(previous || '{}');
      const entry = edit(all[noteKey] || { path, source, comment: '', lines: [] });
      if (entry.comment || entry.lines.length) all[noteKey] = entry;
      else delete all[noteKey];
      return Object.keys(all).length ? JSON.stringify(all) : '';
    });
  }
  function toggleLine(index: number) {
    const line = lines[index];
    const key = lineKey(line);
    updateNote(entry => ({ ...entry, lines: entry.lines.some(item => lineKey(item) === key)
      ? entry.lines.filter(item => lineKey(item) !== key)
      : [...entry.lines, { ...line, index }].sort((a, b) => a.index - b.index) }));
  }
  function addToDraft(text: string) {
    attach(text);
    close();
  }
  function add() {
    const body = entries.map(entry => [
      entry.path + '（' + entry.source + '）',
      ...entry.lines.map(line => lineLocation(line) + ' ' + line.text),
      entry.comment.trim(),
    ].filter(Boolean).join('\n')).join('\n\n');
    attach(body, true);
    close();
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
                  {new Date(g.time).toLocaleString('zh-CN')} · {key.slice(0, 8)}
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
      {draftError && <div className="draft-error" role="alert">{draftError}<button className="btn small" onClick={retry}>重试草稿</button></div>}
      {options.length ? (
        <>
          {result?.error ? <ErrorLine>{result.error}</ErrorLine> :
            <DiffViewer lines={lines} selected={selected} toggle={toggleLine} loading={scope !== 'turn' && !result}
              path={path} expanded={reading} onExpand={() => setExpanded(value => !value)}/>}
          {hasEarlierLines && <div className="tool-buttons">部分已选行来自刷新前的差异。
            <button className="btn small" onClick={() => updateNote(entry => ({ ...entry, lines: entry.lines.filter(line => currentLines.has(lineKey(line))) }))}>移除旧选行</button>
          </div>}
          <label className="review-comment">
            审阅意见
            <textarea disabled={!draft} value={note?.comment || ''} onChange={e => {
              const comment = e.target.value;
              updateNote(entry => ({ ...entry, comment }));
            }}/>
          </label>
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
      {(!!path || fileCount > 0) && <footer className="form-actions end">
        {!!selected.length && <span className="diff-selected" role="status">已选 {selected.length} 行</span>}
        <button className="btn primary" disabled={!fileCount} onClick={add}>
          {fileCount > 1 ? '将 ' + fileCount + ' 个文件的审阅加入草稿' : '加入会话草稿'}
        </button>
      </footer>}
      </>}
    </Dialog>
  );
}
