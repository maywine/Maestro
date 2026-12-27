import { useState } from 'react';
import type { Message, Session } from '../core/types.ts';
import { agents, api, Dialog, ErrorLine, explain } from './shared.tsx';
import { useSessionDraft } from './sessionDraft.ts';
import { agentQuote } from '../core/messageQuote.ts';
import { appendQuote } from './messageQuote.ts';

export interface ShareSelection {
  message: Message;
  excerpt: string;
}

function AppendQuote({ target, text, open }: { target: Session; text: string; open: (id: string) => void }) {
  const { draft, change, error, retry } = useSessionDraft(target.id, !!target.handoff);
  const tooLong = draft && appendQuote(draft.text,text).length > 200000;
  return <>
    {draft && (draft.text || draft.images.length || draft.files.length) ?
      <p className="field-note">将追加到已有草稿，保留文字和附件。</p> : null}
    <ErrorLine>{error || (tooLong ? '合并后超过消息长度限制，请缩短引用。' : '')}</ErrorLine>
    {error && <button className="btn" onClick={retry}>重试</button>}
    <button className="btn primary" disabled={!draft || !!error || !text || !!tooLong} onClick={() => {
      change(old => ({...old, text:appendQuote(old.text, text)}));
      open(target.id);
    }}>加入草稿并打开</button>
  </>;
}

export function CrossAgentQuote({ selection, session, sessions, close, open }: {
  selection: ShareSelection; session: Session; sessions: Session[]; close: () => void; open: (id: string) => void;
}) {
  const targetAgent = session.agent === 'codex' ? 'agy' : 'codex';
  const choices = sessions.filter(s => s.projectId === session.projectId && s.agent === targetAgent && s.worktree?.status !== 'cleaned');
  const [choice, setChoice] = useState(() => choices.find(s => s.id === session.handoff?.sourceId ||
    s.handoff?.sourceId === session.id || (s.fixId && s.fixId === session.fixId))?.id ?? '');
  const [excerpt, setExcerpt] = useState(selection.excerpt);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const target = choices.find(s => s.id === choice);
  const message = selection.message;
  const name = message.kind === 'assistant' ? '回复' : message.kind === 'error' ? '报错' : message.label || '工具输出';
  const text = excerpt.trim() ? agentQuote(session.id, message, agents[session.agent] + ' · ' + session.title + ' · ' + name, excerpt) : '';
  async function create() {
    setBusy(true);
    try { open(await api.createHandoff(session.id, text)); }
    catch (e) { setError(explain(e)); setBusy(false); }
  }
  return <Dialog wide title={'引用到 ' + agents[targetAgent]} close={() => { if (!busy) close(); }}>
    <div className="cross-quote">
      <label>目标会话
        <select value={choice} disabled={busy} onChange={e => { setChoice(e.target.value); setError(''); }}>
          <option value="">新建会话，使用当前目录</option>
          {choice && !target && <option value={choice} disabled>该会话已不可用</option>}
          {choices.map(s => <option key={s.id} value={s.id}>{s.title} · {s.worktree?.branch || '项目目录'}</option>)}
        </select>
      </label>
      {target && target.worktree?.id !== session.worktree?.id && <p className="field-note">工作目录不同，请核对引用的文件和版本。</p>}
      <label>引用内容
        <textarea className="quote-picker" value={excerpt} disabled={busy} onChange={e => setExcerpt(e.target.value)}/>
      </label>
      <p className="field-note">只将这段文字和来源加入草稿。核对后再发送。</p>
      <ErrorLine>{error}</ErrorLine>
      <footer className="form-actions end">
        {target ? <AppendQuote key={target.id} target={target} text={text} open={open}/> :
          !choice && <button disabled={!text || busy || session.worktree?.status === 'cleaned'} className="btn primary" onClick={create}>创建会话并打开草稿</button>}
      </footer>
    </div>
  </Dialog>;
}
