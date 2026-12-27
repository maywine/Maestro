import { useState } from 'react';
import type { Session } from '../core/types.ts';
import { queueStatus } from './queueStatus.ts';
import { api, Dialog, ErrorLine, explain } from './shared.tsx';

export function QueuePanel({
  locate,
  session,
  canSteer,
  close,
}: {
  locate: (anchor: string) => void;
  session: Session;
  canSteer: boolean;
  close: () => void;
}) {
  const [edit, setEdit] = useState<{ key: string; original: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [confirmed, setConfirmed] = useState(false);
  const disabled = busy || !!session.offline || session.pending;
  const canResume = session.state === 'idle' || session.state === 'unknown';
  const needsCheck = session.imported || session.state === 'unknown';
  async function perform(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (cause) {
      setError(explain(cause));
    } finally {
      setBusy(false);
    }
  }
  const status = queueStatus(session);
  const items = session.queue || [];
  const selected = items.find((q) => q.id === edit?.key);
  return (
    <Dialog title="下一轮发送队列" close={close}>
      {!items.length && <p>队列为空。</p>}
      {!!items.length && <div className="queue-status" role="status">
        <strong>{status.label}</strong>
        {status.detail && <p>{status.detail}</p>}
        {status.anchor && <button className="btn small" onClick={() => {
          close();
          requestAnimationFrame(() => locate(status.anchor!));
        }}>查看请求</button>}
        {session.state === 'idle' && session.outcome === 'failed' && !session.offline &&
          <button className="btn small" onClick={() => {
            close();
            requestAnimationFrame(() => locate('outcome-' + session.turn));
          }}>查看报错</button>}
      </div>}
      {items.map((q, i) => (
        <section className="queued-item" key={q.id}>
          <p>
            {i + 1}. {q.text} {q.images > 0 && ' · 图片 ' + q.images}
          </p>
          <small>{i === 0 ? status.label : '等待第 ' + i + ' 条消息处理完毕'}</small>
          <div className="tool-buttons">
            <button
              className="btn small"
              disabled={disabled || !!edit}
              onClick={() =>
                perform(async () => {
                  const original = await api.queuedText(session.id, q.id);
                  setEdit({ key: q.id, original, text: original });
                })
              }
            >
              编辑
            </button>
            {canSteer && (
              <button
                className="btn small"
                disabled={disabled || !!edit}
                onClick={() => perform(() => api.promoteQueued(session.id, q.id, session.turn!))}
              >
                追加到本轮
              </button>
            )}
            <button
              className="btn small"
              disabled={disabled || !!edit}
              onClick={() => perform(() => api.withdraw(session.id, q.id))}
            >
              撤回
            </button>
          </div>
        </section>
      ))}
      {edit && (
        <form
          className="fields"
          onSubmit={(e) => {
            e.preventDefault();
            void perform(async () => {
              await api.editQueued(session.id, edit.key, edit.original, edit.text);
              setEdit(null);
            });
          }}
        >
          <label>
            排队消息
            <textarea
              autoFocus
              value={edit.text}
              maxLength={200000}
              onChange={(e) => setEdit({ ...edit, text: e.target.value })}
            />
          </label>
          {!selected && <p role="status">这条消息已经离开队列。</p>}
          <div className="tool-buttons">
            <button
              className="btn primary"
              disabled={disabled || !selected || (!edit.text.trim() && !selected.images)}
            >
              保存修改
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setEdit(null)}>
              取消编辑
            </button>
          </div>
        </form>
      )}
      {session.queuePaused && needsCheck && (
        <label className="terminal-check">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          已核对远端任务
        </label>
      )}
      {session.queuePaused && !status.needsGoal && !!items.length && (
        <button
          className="btn primary"
          disabled={disabled || !canResume || !!edit || (needsCheck && !confirmed)}
          onClick={() =>
            perform(async () => {
              await api.resumeQueue(session.id, confirmed);
              close();
            })
          }
        >
          {canResume ? '继续队列' : '本轮结束后可继续队列'}
        </button>
      )}
      <ErrorLine>{error}</ErrorLine>
    </Dialog>
  );
}
