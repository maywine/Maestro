import type { FormEvent } from 'react';
import type { Message, Session } from '../core/types.ts';
import { useRef, useState } from 'react';
import { useSessionDraft, emptyDraft } from './sessionDraft.ts';
import { Dialog, ErrorLine, explain } from './shared.tsx';

import { start, end, questionItemKey } from '../core/questions.ts';
type AnswerField = {mode?: 'option' | 'custom'; option?: string; text?: string};

export function AsyncQuestions({ item, previous, session, active, disabled, send, pauseFollow }: {
  item: Message; previous: Map<string, string>; session: Session; active: boolean; disabled: boolean;
  send: (text: string, turn: string, steer: boolean) => Promise<unknown>; pauseFollow: () => void;
}) {
  const draftKey = ['answer', session.id, item.itemId];
  if (session.contextStart) draftKey.push(String(session.contextStart));
  const { draft, change, error: draftError, retry } = useSessionDraft(JSON.stringify(draftKey));
  const [busy, setBusy] = useState(false), [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState(''), [confirmTurn, setConfirmTurn] = useState<string | null>(null);
  const locked = useRef(false);
  const values: Record<string, AnswerField> = JSON.parse(draft?.text || '{}');
  const rows = (item.questions || []).map((q, i) => {
    const key = questionItemKey(item.itemId, i);
    const field = values[key] || {};
    return { ...q, key, field, previous: previous.get(key), answer: field.mode === 'option' ? field.option : field.text };
  });
  const pending = rows.filter(q => q.previous == null);
  const sameTurn = !!session.turn && (item.originTurn === session.turn ||
    (!!session.nativeTurn && item.originNativeTurn === session.nativeTurn));
  const ready = !!draft && !disabled && !busy && !submitted && pending.length > 0 && pending.every(q => q.answer?.trim());
  function edit(key: string, fields: AnswerField) {
    change(old => {
      const data: Record<string, AnswerField> = JSON.parse(old.text || '{}');
      data[key] = { ...data[key], ...fields };
      return { ...old, text: JSON.stringify(data) };
    });
  }
  async function deliver(turn: string, steer: boolean) {
    if (!ready || locked.current) return;
    locked.current = true;
    setBusy(true); setError(''); setConfirmTurn(null);
    try {
      const answers = pending.map(q => ({ questionItemId: q.key, question: q.title, answer: q.answer }));
      const json = JSON.stringify(answers).replaceAll('<', '\\u003c');
      await send(start + '\n' + json + '\n' + end, turn, steer);
      setSubmitted(true);
      change(() => emptyDraft);
    } catch (err) { setError(explain(err)); }
    finally { locked.current = false; setBusy(false); }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready) return;
    if (active && !sameTurn) setConfirmTurn(session.turn ?? null);
    else deliver(session.turn || '', active);
  }
  return <><form id={'question-' + item.id} tabIndex={-1} aria-label="Codex 提问" className="async-questions" onSubmit={submit} onFocusCapture={pauseFollow}>
    {rows.map(q => <fieldset key={q.key} disabled={!draft || busy || submitted || q.previous != null}>
      <legend>{q.title}</legend>
      {q.previous != null ? <p>已回答 · {q.previous}</p> : <>
        {q.options?.map((option, i) => <label className="async-option" key={i}>
          <input type="radio" name={q.key} checked={q.field.mode === 'option' && q.field.option === option}
            onChange={() => edit(q.key, { mode: 'option', option })}/>{option}
        </label>)}
        {!!q.options?.length && <label className="async-option">
          <input type="radio" name={q.key} checked={q.field.mode === 'custom'} onChange={() => edit(q.key, { mode: 'custom' })}/>自定义回答
        </label>}
        <input aria-label={'自定义回答 · ' + q.title} placeholder={q.options?.length ? '或输入其他回答' : '输入回答'}
          value={q.field.text || ''} onClick={() => { if (q.field.mode === 'option') edit(q.key, { mode: 'custom' }); }}
          onChange={e => edit(q.key, { mode: 'custom', text: e.target.value })}/>
      </>}
    </fieldset>)}
    <ErrorLine>{error || draftError}</ErrorLine>
    {draftError && <button type="button" className="btn small" onClick={retry}>重试草稿</button>}
    {!!pending.length && <button className="btn small primary" disabled={!ready}>
      {submitted ? '已提交' : !active ? '以回答开始新一轮' : sameTurn ? '提交回答' : '选择如何回答'}</button>}
  </form>
  {confirmTurn != null && active && confirmTurn === session.turn && <Dialog title="将回答发给当前任务？" close={() => setConfirmTurn(null)}>
    <p>这个问题来自之前的轮次。你可以保留草稿，等当前任务结束后再回答。</p>
    <div className="form-actions end"><button className="btn" onClick={() => setConfirmTurn(null)}>保留草稿</button>
      <button className="btn primary" disabled={!ready} onClick={() => deliver(confirmTurn, true)}>追加到当前任务</button></div>
  </Dialog>}</>;
}
