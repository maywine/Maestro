import { useEffect, useMemo, useState } from 'react';
import { filePatch, numberedDiff } from '../core/diffs.ts';
import type { FileChange, Message } from '../core/types.ts';
import { api, Dialog, ErrorLine, explain } from './shared.tsx';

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
    [patch, setPatch] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<number[]>([]),
    [notes, setNotes] = useState<Record<string, string>>({}),
    [reload, setReload] = useState(0);
  const group = groups.find(([key]) => key === turn)?.[1] || groups[0]?.[1];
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
  const noteKey = JSON.stringify([scope, scope === 'turn' ? turn || groups[0]?.[0] : base, path]);
  const comment = notes[noteKey] || '';
  const reportedPatch =
    scope === 'turn'
      ? group?.files
          .filter((f) => f.path === path)
          .map(filePatch)
          .join('\n') || ''
      : '';
  useEffect(() => {
    let live = true;
    setPatch('');
    setSelected([]);
    setPage(0);
    if (scope === 'turn') setPatch(reportedPatch);
    else if (path)
      api
        .reviewDiff(id, scope === 'branch' ? base : '', path)
        .then((v) => live && setPatch(v))
        .catch((e) => live && setError(explain(e)));
    return () => {
      live = false;
    };
  }, [id, path, scope, base, reportedPatch, reload]);
  const lines = useMemo(() => numberedDiff(patch), [patch]);
  const pageSize = 250;
  const visible = lines
    .slice(page * pageSize, (page + 1) * pageSize)
    .map((line, index) => ({ line, index: index + page * pageSize }));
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
        ? '轮次 ' + (turn || groups[0]?.[0] || '')
        : scope === 'branch'
          ? '对比 ' + base
          : '工作区';
    addToDraft([path + '（' + source + '）', ...refs, comment.trim()].join('\n'));
  }
  return (
    <Dialog wide title="审阅变更" close={close}>
      <nav className="tool-buttons" aria-label="审阅工具">
        {Object.entries({diff:'代码变更',actions:'项目命令',pr:'PR 与 CI'}).map(([key,title])=><button className="btn small" aria-pressed={pageKind === key} key={key} onClick={()=>setPageKind(key)}>{title}</button>)}
      </nav>
      {pageKind === 'actions' ? <ActionRunner id={id} projectId={projectId} cwd={cwd} attach={addToDraft}/> : pageKind === 'pr' ? <PullRequest id={id} open={open} reviewer={reviewer} attach={addToDraft}/> : <>
      <div className="fields two">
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
            <select value={turn || groups[0][0]} onChange={(e) => setTurn(e.target.value)}>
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
      </div>
      {scope !== 'turn' && (
        <button className="btn small" onClick={() => setReload((n) => n + 1)}>
          刷新 Git 变更
        </button>
      )}
      <ErrorLine>{error}</ErrorLine>
      {options.length ? (
        <>
          <label>
            文件
            <select value={path} onChange={(e) => setFile(e.target.value)}>
              {options.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          </label>
          <div className="review-diff">
            {visible.map(({ line: l, index: i }) => (
              <label
                key={i}
                className={l.text.startsWith('+') ? 'added' : l.text.startsWith('-') ? 'removed' : ''}
              >
                <input
                  type="checkbox"
                  aria-label={'选择差异第 ' + (i + 1) + ' 行'}
                  disabled={l.old === undefined && l.next === undefined}
                  checked={selected.includes(i)}
                  onChange={(e) =>
                    setSelected((prev) =>
                      e.target.checked ? [...prev, i].sort((a, b) => a - b) : prev.filter((v) => v !== i),
                    )
                  }
                />
                <code>
                  {l.old ?? ' '} {l.next ?? ' '}
                </code>
                <pre>{l.text}</pre>
              </label>
            ))}
          </div>
          {lines.length > pageSize && (
            <div className="form-actions">
              <button className="btn small" disabled={page === 0} onClick={() => setPage((n) => n - 1)}>
                上一页
              </button>
              <span>
                {page + 1} / {Math.ceil(lines.length / pageSize)}
              </span>
              <button
                className="btn small"
                disabled={(page + 1) * pageSize >= lines.length}
                onClick={() => setPage((n) => n + 1)}
              >
                下一页
              </button>
            </div>
          )}
          <label>
            审阅意见
            <textarea value={comment} onChange={(e) => setNotes({ ...notes, [noteKey]: e.target.value })} />
          </label>
          <footer className="form-actions end">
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
