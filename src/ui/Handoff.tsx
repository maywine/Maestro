import { useEffect, useState } from 'react';
import { handoffText } from '../core/handoff.ts';
import type { Session } from '../core/types.ts';
import { agents, api, Dialog, ErrorLine, explain } from './shared.tsx';

export function Handoff({
  session,
  cwd,
  open,
  close,
}: {
  session: Session;
  cwd: string;
  open: (id: string) => void;
  close: () => void;
}) {
  const target = session.agent === 'codex' ? agents.agy : agents.codex;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    api
      .history(session.id, 0, 'current')
      .then((page) => active && setText(handoffText(session, page.messages)))
      .catch((e) => active && setError(explain(e)))
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [session.id]);
  return (
    <Dialog wide title={'交接给 ' + target} close={close}>
      <p>
        新会话使用同一目录 <code>{cwd}</code>。两边的文件修改彼此可见。
      </p>
      <form
        className="project-tools"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const id = await api.createHandoff(session.id, text);
            open(id);
          } catch (cause) {
            setError(explain(cause));
            setBusy(false);
          }
        }}
      >
        <label>
          交接草稿
          <textarea
            disabled={loading}
            className="handoff-text"
            autoFocus
            required
            maxLength={200000}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <ErrorLine>{error}</ErrorLine>
        <div className="form-actions end">
          <button className="btn primary" disabled={busy || !text.trim()}>
            创建会话并打开草稿
          </button>
        </div>
      </form>
    </Dialog>
  );
}
