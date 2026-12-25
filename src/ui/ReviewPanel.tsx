import { useEffect, useMemo, useRef, useState } from 'react';
import { numberedDiff } from '../core/diffs.ts';
import { api, Dialog, ErrorLine, explain, useReviewHistory } from './shared.tsx';

import { useSessionDraft } from './sessionDraft.ts';
import { DiffViewer } from './DiffViewer.tsx';
import { ActionRunner } from './ProjectActions.tsx';
import { PullRequest } from './PullRequest.tsx';
import type { MergeFix } from './Fixes.tsx';

import { editReviewNote, locateReviewLines, readReviewNotes, reportedLines, savedReviewEntries, selectedLineText, turnReports, type ReviewNote } from './reviewNotes.ts';

export function ReviewPanel({
  id, contextStart, open, reviewer, fixMerge,
  projectId, cwd,
  close,
  attach,
}: {
  id: string; contextStart: number; open: (id: string) => void; reviewer: string;
  fixMerge: (seed: MergeFix) => void;
  projectId: string; cwd: string;
  close: () => void;
  attach: (body: string, clearReview?: boolean) => void;
}) {
  const scopeField = useRef<HTMLSelectElement>(null);
  const [pageKind,setPageKind] = useState('diff');
  const [expanded, setExpanded] = useState(false);
  const [messages, historyError] = useReviewHistory(id);
  const groups = useMemo(() => turnReports(messages ?? []), [messages]);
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
  const notes = useMemo(() => readReviewNotes(review, contextStart), [review, contextStart]);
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
  const comparison = scope === 'turn' ? currentTurn?.[0] : scope === 'branch' ? base : '';
  const keyForPath = (filePath: string) => JSON.stringify([scope, comparison, filePath]);
  const noteKey = keyForPath(path);
  const turnId = currentTurn?.[0];
  const source = scope === 'turn' ? '轮次 ' + turnId : scope === 'branch' ? '对比 ' + base : '工作区';
  const note = notes[noteKey];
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
  const lines = useMemo(() => scope === 'turn' ? reportedLines(group?.files || [], path) : numberedDiff(result?.text || ''),
    [scope, group, path, result]);
  const locate = useMemo(() => locateReviewLines(lines), [lines]);
  const selected = (note?.lines || []).flatMap(line => {
    const index = locate(line);
    return index === undefined ? [] : [index];
  });
  const entries = savedReviewEntries(notes);
  const fileCount = new Set(entries.map(([, entry]) => entry.path)).size;
  const hasEarlierLines = (scope === 'turn' || result?.text !== undefined) &&
    note?.lines.some(line => locate(line) === undefined);
  function updateNote(edit: (entry: ReviewNote) => ReviewNote) {
    if (scope === 'turn' && turnId !== turn && turnId) setTurn(turnId);
    if (path !== file) setFile(path);
    changeReview(previous => editReviewNote(previous, contextStart, noteKey, entry =>
      edit(entry || { path, source, comment: '', lines: [] })));
  }
  function toggleLine(index: number) {
    updateNote(entry => {
      const remaining = entry.lines.filter(item => locate(item) !== index);
      if (remaining.length < entry.lines.length) return { ...entry, lines: remaining };
      return { ...entry, lines: [...remaining, { ...lines[index], index }].sort((a, b) => a.index - b.index) };
    });
  }
  function addToDraft(text: string) {
    attach(text);
    close();
  }
  function add() {
    const body = entries.map(([, entry]) => [
      entry.path + '（' + entry.source + '）',
      ...entry.lines.map(selectedLineText),
      entry.comment.trim(),
    ].filter(Boolean).join('\n')).join('\n\n');
    attach(body, true);
    close();
  }
  const reading = expanded && pageKind === 'diff' && !!path && !result?.error;
  return (
    <Dialog wide title={reading ? '代码变更' : '审阅变更'} close={close} onEscape={reading ? () => setExpanded(false) : undefined}>
      <nav className="tool-buttons" aria-label="审阅工具">
        {Object.entries({diff:'代码变更',actions:'项目命令',pr:'PR / MR 与 CI'}).map(([key,title])=><button className="btn small" aria-pressed={pageKind === key} key={key} onClick={()=>setPageKind(key)}>{title}</button>)}
      </nav>
      {pageKind === 'actions' ? <ActionRunner id={id} projectId={projectId} cwd={cwd} attach={addToDraft}/> : pageKind === 'pr' ? <PullRequest fixMerge={seed => {close(); fixMerge(seed);}} id={id} open={open} reviewer={reviewer} attach={addToDraft}/> : <>
      <div className="review-fields">
        <label>
          变更范围
          <select ref={scopeField} value={scope} onChange={(e) => setScope(e.target.value)}>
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
                  {new Date(g.time).toLocaleString('zh-CN')} · {key.slice(-8)}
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
      <ErrorLine>{error || (scope === 'turn' && historyError)}</ErrorLine>
      {draftError && <div className="draft-error" role="alert">{draftError}<button className="btn small" onClick={retry}>重试草稿</button></div>}
      {options.length ? (
        <>
          {result?.error ? <ErrorLine>{result.error}</ErrorLine> :
            <DiffViewer lines={lines} selected={selected} toggle={toggleLine} loading={scope !== 'turn' && !result}
              path={path} patchKey={patchKey} expanded={reading} onExpand={() => setExpanded(value => !value)}/>}
          {hasEarlierLines && <div className="tool-buttons">部分已选行来自刷新前的差异。
            <button className="btn small" onClick={() => updateNote(entry => ({ ...entry, lines: entry.lines.filter(line => locate(line) !== undefined) }))}>移除旧选行</button>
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
        !error && !(scope === 'turn' && historyError) && (
          <p role="status">
            {busy || (scope === 'turn' && !messages)
              ? '正在读取变更…'
              : scope === 'turn'
                ? '此会话尚无 Agent 报告的文件变更。'
                : '此范围没有文件变更。'}
          </p>
        )
      )}
      {entries.length > 0 && <section className="saved-reviews" aria-label="待加入草稿的批注">
        <h3>待加入草稿的批注（{entries.length}）</h3>
        {entries.map(([key, entry]) => <div className="saved-review" key={key}>
          <details>
            <summary><code>{entry.path}</code> · {entry.source}
              {!busy && !error && key === keyForPath(entry.path) && !options.includes(entry.path) && <small>当前差异中已无此文件</small>}
            </summary>
            {entry.comment && <p>{entry.comment}</p>}
            {!!entry.lines.length && <pre>{entry.lines.map(selectedLineText).join('\n')}</pre>}
          </details>
          <button type="button" className="btn small" aria-label={'移除批注 · ' + entry.path + ' · ' + entry.source}
            onClick={event => {
              const row = event.currentTarget.closest('.saved-review');
              const adjacent = row?.nextElementSibling || row?.previousElementSibling;
              const next = adjacent?.querySelector('summary') || scopeField.current;
              changeReview(previous => editReviewNote(previous, contextStart, key, () => undefined));
              next?.focus();
            }}>移除</button>
        </div>)}
      </section>}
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
