import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { type DiffLine, type DiffRow, splitDiffRows } from '../core/diffs.ts';

const pageSize = 250;
type View = 'unified' | 'split';

export function lineLocation(line: DiffLine) {
  if (line.old === undefined) return '新增 · 新文件第 ' + line.next + ' 行';
  if (line.next === undefined) return '删除 · 旧文件第 ' + line.old + ' 行';
  return '上下文 · 旧文件第 ' + line.old + ' 行，新文件第 ' + line.next + ' 行';
}

export function DiffViewer({ lines, selected, toggle, loading, path, expanded, onExpand }: {
  lines: DiffLine[]; selected: number[]; toggle: (index: number) => void; loading: boolean;
  path: string; expanded: boolean; onExpand: () => void;
}) {
  const [view, setView] = useState<View>('unified');
  const [wrap, setWrap] = useState(true);
  const [page, setPage] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const prefix = useId();
  const split = view === 'split';
  const rows: DiffRow[] = useMemo(() => split ? splitDiffRows(lines) : lines.map((_, before) => ({before})), [lines, split]);
  const counts = useMemo(() => {
    let added = 0, removed = 0, lastNumber = 0;
    for (const line of lines) {
      if (line.kind === 'added') added++;
      if (line.kind === 'removed') removed++;
      lastNumber = Math.max(lastNumber, line.old ?? 0, line.next ?? 0);
    }
    return { added, removed, digits: Math.max(3, String(lastNumber).length) };
  }, [lines]);
  const numberWidth = { width: `calc(${counts.digits}ch + 10px)` };
  const pages = Math.ceil(rows.length / pageSize);
  const current = Math.min(page, Math.max(0, pages - 1));
  useLayoutEffect(() => { setPage(0); }, [lines]);
  useLayoutEffect(() => { scroll.current?.scrollTo(0, 0); }, [current, lines, view]);

  function changeView(next: View) {
    if (next === view) return;
    const first = rows[current * pageSize];
    const anchor = first?.before ?? first?.after ?? 0;
    const nextIndex = next === 'split'
      ? splitDiffRows(lines).findIndex(row => row.before === anchor || row.after === anchor)
      : anchor;
    setPage(Math.floor(Math.max(0, nextIndex) / pageSize));
    setView(next);
  }

  function cells(index: number | undefined, side?: 'old' | 'next') {
    if (index === undefined) return <td colSpan={3} className="diff-blank"/>;
    const line = lines[index];
    if (line.kind === 'meta') return <td colSpan={3} className="diff-note">{line.text}</td>;
    const checked = selected.includes(index);
    const shared = side === 'next' && line.kind === 'context';
    const inputId = prefix + '-' + index;
    const className = line.kind + (checked ? ' selected' : '');
    return <>
      <td className={'diff-check ' + className}>{!shared &&
        <input id={inputId} type="checkbox" aria-label={lineLocation(line) + '，' + line.text}
          checked={checked} onChange={() => toggle(index)}/>}</td>
      {side !== 'next' && <td className={'diff-number ' + className}>{line.old}</td>}
      {side !== 'old' && <td className={'diff-number ' + className}>{line.next}</td>}
      <td className={'diff-code ' + (side === 'old' ? 'diff-before ' : '') + className}><label htmlFor={inputId}>{line.text || ' '}</label></td>
    </>;
  }

  return <section className={'diff-viewer' + (expanded ? ' expanded' : '')} aria-label="文件差异">
    <div className="diff-toolbar">
      {expanded && <code className="diff-path" title={path}>{path}</code>}
      {!!(counts.added || counts.removed) && <span className="diff-counts">
        <span className="diff-added-count" aria-label={'新增 ' + counts.added + ' 行'}>+{counts.added}</span>
        <span className="diff-removed-count" aria-label={'删除 ' + counts.removed + ' 行'}>−{counts.removed}</span>
      </span>}
      <div className="diff-modes" role="group" aria-label="差异视图">
        <button type="button" aria-pressed={!split} onClick={() => changeView('unified')}>统一</button>
        <button type="button" aria-pressed={split} onClick={() => changeView('split')}>并排</button>
      </div>
      <label className="diff-wrap"><input type="checkbox" checked={wrap} onChange={e => setWrap(e.target.checked)}/>自动换行</label>
      <button type="button" className="btn small" aria-expanded={expanded} onClick={onExpand}>
        {expanded ? <Minimize2 aria-hidden="true"/> : <Maximize2 aria-hidden="true"/>}{expanded ? '收起代码' : '展开代码'}
      </button>
    </div>
    {!lines.length ? <p className="diff-empty" role="status">{loading ? '正在读取文件差异…' : '此文件没有可显示的差异。'}</p> :
      <div ref={scroll} className="diff-scroll" tabIndex={0} role="region" aria-label="差异内容">
        <table className={'diff-table' + (split ? ' split' : '') + (wrap ? ' wrap' : '')} aria-label={split ? '并排差异' : '统一差异'}>
          <colgroup>
            <col className="diff-check-col"/><col style={numberWidth}/>
            {!split && <col style={numberWidth}/>}<col/>
            {split && <><col className="diff-check-col"/><col style={numberWidth}/><col/></>}
          </colgroup>
          <thead><tr>{split ? <><th colSpan={3}>修改前</th><th colSpan={3}>修改后</th></> :
            <><th aria-label="选择"/><th>旧行</th><th>新行</th><th>代码</th></>}</tr></thead>
          <tbody>{rows.slice(current * pageSize, (current + 1) * pageSize).map(row => {
            const index = (row.before ?? row.after)!;
            const line = lines[index];
            return <tr key={index}>
              {(line.kind === 'meta' || line.kind === 'hunk') && (!split || row.before === row.after) ? <td colSpan={split ? 6 : 4} className={'diff-note ' + line.kind}>{line.text || ' '}</td>
                : split ? <>{cells(row.before, 'old')}{cells(row.after, 'next')}</> : cells(index)}
            </tr>;
          })}</tbody>
        </table>
      </div>}
    {pages > 1 && <nav className="diff-pages" aria-label="差异分页">
      <button className="btn small" disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</button>
      <span>{current + 1} / {pages}</span>
      <button className="btn small" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>下一页</button>
    </nav>}
  </section>;
}
