import { useEffect, useRef, useState } from 'react';
import type { ActionResult, ProjectAction } from '../core/projectTools.ts';
import { api, ErrorLine, explain } from './shared.tsx';
import { QuoteButton } from './QuoteButton.tsx';
import { quoteText } from './messageQuote.ts';

const blank = { id: '', name: '', command: '' };

export function ActionSettings({ projectId }: { projectId: string }) {
  const [actions, setActions] = useState<ProjectAction[]>([]);
  const [edit, setEdit] = useState<ProjectAction | null>(null);
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    api
      .projectActions(projectId)
      .then((rows) => active && setActions(rows))
      .catch((e) => active && setError(explain(e)));
    return () => {
      active = false;
    };
  }, [projectId]);
  async function save(remove = false) {
    if (!edit) return;
    setBusy(true);
    setError('');
    try {
      setActions(remove ? await api.deleteAction(projectId, edit.id) : await api.saveAction(projectId, edit));
      setEdit(null);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="project-tools">
      <summary>项目命令</summary>
      <div className="tool-buttons">
        {actions.map((action) => (
          <button className="btn" key={action.id} disabled={!!edit} onClick={() => setEdit(action)}>
            {action.name}
          </button>
        ))}
        <button className="btn small" disabled={!!edit} onClick={() => setEdit(blank)}>
          添加命令
        </button>
      </div>
      {edit && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <label>
            命令名称
            <input
              autoFocus
              required
              value={edit.name}
              maxLength={80}
              onChange={(e) => setEdit({ ...edit, name: e.target.value })}
            />
          </label>
          <label>
            Shell 命令
            <textarea
              required
              spellCheck={false}
              value={edit.command}
              maxLength={16000}
              onChange={(e) => setEdit({ ...edit, command: e.target.value })}
            />
          </label>
          <div className="tool-buttons">
            <button className="btn primary" disabled={busy}>
              保存命令
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setEdit(null)}>
              取消
            </button>
            {edit.id && (
              <button type="button" className="btn" disabled={busy} onClick={() => save(true)}>
                删除命令
              </button>
            )}
          </div>
        </form>
      )}
      <ErrorLine>{error}</ErrorLine>
    </details>
  );
}

export function ActionRunner({ id, projectId, cwd, attach }: {
  id: string; projectId: string; cwd: string; attach: (body: string) => void;
}) {
  const [actions, setActions] = useState<ProjectAction[]>([]),
    [choice, setChoice] = useState('');
  const [result, setResult] = useState<ActionResult | null>(null);
  const output = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    Promise.all([api.projectActions(projectId), api.actionResult(id)])
      .then(([items, state]) => {
        if (active) {
          setActions(items);
          setResult(state);
        }
      })
      .catch((e) => active && setError(explain(e)))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [id, projectId, reload]);
  useEffect(() => {
    if (!result?.running || loading) return;
    let active = true;
    const timer = setTimeout(
      () =>
        api
          .actionResult(id)
          .then((next) => {
            if (active) {
              setResult(next);
              setError('');
            }
          })
          .catch((e) => active && setError(explain(e))),
      1000,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id, result, loading]);
  const selected = actions.find((action) => action.id === choice) || actions[0];
  async function run() {
    if (!selected || busy) return;
    setBusy(true);
    setError('');
    try {
      setResult(await api.runAction(id, selected.id));
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  const status = result?.running ? '正在运行' : result?.exitCode != null ? '退出码 ' + result.exitCode : '已中断，未返回退出码';
  return (
    <section className="project-tools">
      <p>
        执行目录 <code>{cwd}</code>
      </p>
      {loading ? (
        <p role="status">正在读取命令…</p>
      ) : selected ? (
        <>
          <label>
            项目命令
            <select value={selected.id} onChange={(e) => setChoice(e.target.value)}>
              {actions.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          <pre>{selected.command}</pre>
          <button className="btn primary" disabled={busy || result?.running} onClick={run}>
            运行命令
          </button>
        </>
      ) : (
        !error && <p>在「项目设置 → 项目命令」中添加要运行的命令。</p>
      )}
      {result && (
        <>
          <p role="status">
            {result.name} · {status}
          </p>
          <div ref={output}>
            <ErrorLine>{result.error}</ErrorLine>
            {result.output && (
              <pre className="command-output" tabIndex={0} aria-label="命令输出">
                {result.output}
              </pre>
            )}
          </div>
          {(result.output || result.error) && <QuoteButton source={output} label="命令输出"
            attach={text => attach(quoteText('项目命令 · ' + result.name + ' · ' + status, text))}/>}
        </>
      )}
      <ErrorLine>{error}</ErrorLine>
      {error && (
        <button className="btn" disabled={loading || busy} onClick={() => setReload((n) => n + 1)}>
          重新读取
        </button>
      )}
    </section>
  );
}

const checkStates: Record<string, string> = {
  OPEN: '开放',
  MERGED: '已合并',
  CLOSED: '已关闭',
  SUCCESS: '通过',
  FAILURE: '失败',
  ERROR: '出错',
  SKIPPED: '已跳过',
  PENDING: '等待中',
  IN_PROGRESS: '运行中',
  QUEUED: '已排队',
  CANCELLED: '已取消',
  TIMED_OUT: '已超时',
  NEUTRAL: '中立',
  ACTION_REQUIRED: '需要操作',
};

function ExternalLink({ url, text }: { url: string; text: string }) {
  return /^https?:\/\//i.test(url) ? (
    <a href={url} target="_blank" rel="noreferrer">
      {text}
    </a>
  ) : (
    <span>{text}</span>
  );
}

export function PullRequest({ id, open, reviewer, attach }: {
  id: string; open: (id: string) => void; reviewer: string; attach: (text: string) => void;
}) {
  const [creating, setCreating] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.pullRequest>>>(null);
  const [busy, setBusy] = useState(true),
    [error, setError] = useState(''),
    [reload, setReload] = useState(0);
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    setResult(null);
    api
      .pullRequest(id)
      .then((pr) => active && setResult(pr))
      .catch((e) => active && setError(explain(e)))
      .finally(() => active && setBusy(false));
    return () => {
      active = false;
    };
  }, [id, reload]);
  return (
    <section className="project-tools" aria-label="当前分支的 PR 与 CI">
      {busy ? (
        <p role="status">正在读取当前分支的 PR…</p>
      ) : result ? (
        <>
          <p>
            <ExternalLink url={result.url} text={'#' + result.number + ' ' + result.title} /> ·{' '}
            {checkStates[result.state] || result.state}
          </p>
          <p>待审提交 <code>{result.head}</code></p>
          <button className="btn" disabled={creating} onClick={async () => {
            setCreating(true);
            setError('');
            try { open(await api.createCommitReview(id,result.url,result.base,result.head)); }
            catch (cause) { setError(explain(cause)); }
            finally { setCreating(false); }
          }}>用 {reviewer} 审阅此提交</button>
          {result.reviews.map(review => <div className="review-entry" key={review.reviewer}>
            <p>{review.head === result.head && review.base === result.base ? '当前版本审阅' : '先前版本审阅'} · <code>{review.head}</code></p>
            <div className="tool-buttons">
              <button className="btn small" onClick={() => open(review.reviewer)}>打开审阅会话</button>
              {review.result && <button className="btn small" onClick={() =>
                attach(['PR #' + result.number + ' 审阅意见', '基准 ' + review.base, '提交 ' + review.head, review.result].join('\n'))
              }>将审阅意见加入草稿</button>}
            </div>
          </div>)}
          {result.checks.length ? (
            <ul>
              {result.checks.map((c, i) => (
                <li key={i}>
                  <ExternalLink url={c.url} text={c.name} /> · {checkStates[c.state] || c.state}
                </li>
              ))}
            </ul>
          ) : (
            <p>此 PR 暂无检查记录。</p>
          )}
        </>
      ) : (
        !error && <p>当前分支没有关联的 PR。</p>
      )}
      <ErrorLine>{error}</ErrorLine>
      <button className="btn small" disabled={busy} onClick={() => setReload((n) => n + 1)}>
        刷新 PR 和检查
      </button>
    </section>
  );
}
