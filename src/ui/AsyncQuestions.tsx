import type { FormEvent } from 'react';
import type { Message, Session } from '../core/types.ts';
import { useRef, useState } from 'react';
import { useSessionDraft, emptyDraft } from './sessionDraft.ts';
import { api, Dialog, ErrorLine, explain } from './shared.tsx';

import { start, end, questionItemKey } from '../core/questions.ts';
type AnswerField = {mode?: 'option' | 'custom'; option?: string; text?: string};
const questionDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
export const questionTime = (time: number) => time > 0 ? questionDate.format(time) : '提问时间未知';

export function CloseQuestion({ sessionId, questionKey, disabled, onClosing }: {
  sessionId: string; questionKey: string; disabled?: boolean; onClosing?: (closing: boolean) => void;
}) {
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState('');
  async function close() {
    setClosing(true); onClosing?.(true); setError('');
    try { await api.dismissQuestion(sessionId, questionKey); }
    catch (err) { setError(explain(err)); }
    finally { setClosing(false); onClosing?.(false); }
  }
  return <><button type="button" className="btn small" disabled={disabled || closing} onClick={close}>
    关闭提问
  </button><ErrorLine>{error}</ErrorLine></>;
}

export function AsyncQuestions({ item, previous, session, active, hasFollowUp, disabled, send, pauseFollow, onAnswered }: {
  item: Message; previous?: Map<string, string>; session: Session; active: boolean; hasFollowUp: boolean; disabled: boolean;
  send: (text: string, turn: string, nativeTurn?: string) => Promise<unknown>; pauseFollow: () => void; onAnswered: () => void;
}) {
  const draftKey = ['answer', session.id, item.itemId];
  if (session.contextStart) draftKey.push(String(session.contextStart));
  const { draft, change, error: draftError, retry } = useSessionDraft(JSON.stringify(draftKey));
  const [busy, setBusy] = useState(false), [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState('');
  const [confirmTurn, setConfirmTurn] = useState<{turn: string; nativeTurn?: string; active: boolean} | null>(null);
  const locked = useRef(false);
  const firstMissingGroup = useRef<HTMLFieldSetElement>(null);
  const values: Record<string, AnswerField> = JSON.parse(draft?.text || '{}');
  const rows = (item.questions || []).map((q, i) => {
    const key = questionItemKey(item.itemId, i);
    const field = values[key] || {};
    return { ...q, key, number: i + 1, field, previous: previous?.get(key), answer: field.mode === 'option' ? field.option : field.text };
  });
  const pending = item.questionsClosed ? [] : rows.filter(q => q.previous == null);
  const missing = pending.filter(q => !q.answer?.trim());
  const firstMissing = missing[0];
  const showProgress = rows.length > 1 && !!draft && pending.length > 0 && !submitted;
  const progressId = 'question-progress-' + item.id;
  const sameTurn = !!session.nativeTurn && item.originNativeTurn === session.nativeTurn;
  const turn = session.turn || '';
  const nativeTurn = active ? session.nativeTurn : undefined;
  const needsConfirmation = hasFollowUp || (active && !sameTurn);
  const confirming = confirmTurn && confirmTurn.active === active && confirmTurn.turn === turn && confirmTurn.nativeTurn === nativeTurn;
  const ready = !!draft && !disabled && !busy && !submitted && pending.length > 0 && !firstMissing;
  function edit(key: string, fields: AnswerField) {
    change(old => {
      const data: Record<string, AnswerField> = JSON.parse(old.text || '{}');
      data[key] = { ...data[key], ...fields };
      return { ...old, text: JSON.stringify(data) };
    });
  }
  async function deliver(turn: string, nativeTurn?: string) {
    if (!ready || locked.current) return;
    locked.current = true;
    setBusy(true); setError(''); setConfirmTurn(null);
    try {
      const answers = pending.map(q => ({ questionItemId: q.key, question: q.title, answer: q.answer }));
      const json = JSON.stringify(answers).replaceAll('<', '\\u003c');
      await send(start + '\n' + json + '\n' + end, turn, nativeTurn);
      setSubmitted(true);
      change(() => emptyDraft);
      onAnswered();
    } catch (err) { setError(explain(err)); }
    finally { locked.current = false; setBusy(false); }
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || (active && (!turn || !nativeTurn))) return;
    if (needsConfirmation) setConfirmTurn({turn, nativeTurn, active});
    else void deliver(turn, nativeTurn);
  }
  const closeButton = item.questionKey && <CloseQuestion sessionId={session.id} questionKey={item.questionKey} disabled={busy} onClosing={setBusy}/>;
  return <><form id={'question-' + item.id} tabIndex={-1} aria-label="Codex 提问" className="async-questions" onSubmit={submit} onFocusCapture={pauseFollow}>
    {hasFollowUp && !!pending.length && !submitted && <div className="question-reminder">
      <span role="status"><strong>可能已解决</strong> · <time>{questionTime(item.time)}</time>
        <br/>提问后你又发了消息。关闭提问不会发送回答。</span>
      {closeButton}
    </div>}
    {rows.map(q => <fieldset key={q.key} ref={q === firstMissing ? firstMissingGroup : undefined} disabled={!draft || busy || submitted || q.previous != null}>
      <legend>{rows.length > 1 && `第 ${q.number} 题 · `}{q.title}</legend>
      {q.previous != null ? <p>已回答 · {q.previous}</p> : item.questionsClosed ? <p>已关闭</p> : <>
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
    {showProgress && <p id={progressId} className="field-note" role="status">
      已填写 {rows.length - missing.length} / {rows.length} 题{firstMissing ? '，全部填完后可提交。' : '。'}
    </p>}
    {!!pending.length && <div className="options">
      {showProgress && firstMissing && <button type="button" className="btn small" disabled={busy} onClick={() => {
        const selector = firstMissing.field.mode === 'custom' ? 'input:not([type=radio])' : 'input';
        firstMissingGroup.current?.querySelector<HTMLInputElement>(selector)?.focus();
      }}>填写第 {firstMissing.number} 题</button>}
      <button className="btn small primary" disabled={!ready} aria-describedby={showProgress ? progressId : undefined}>
        {submitted ? '已提交' : hasFollowUp ? '继续回答…' : !active ? '以回答开始新一轮' : sameTurn ? '提交回答' : '选择如何回答'}</button>
      {!hasFollowUp && closeButton}
    </div>}
  </form>
  {confirming && !!pending.length && <Dialog title={active ? '将回答发给当前任务？' : '以回答开始新一轮？'} close={() => setConfirmTurn(null)}>
    {hasFollowUp && <p><time>{questionTime(item.time)}</time> · 提问后你又发了消息，问题可能已解决。</p>}
    {active && !sameTurn && <p>{item.originNativeTurn ? '这个问题来自之前的轮次。' : '此问题缺少原生轮次记录。'}你可以保留草稿，等当前任务结束后再回答。</p>}
    <div className="form-actions end"><button className="btn" onClick={() => setConfirmTurn(null)}>保留草稿</button>
      <button className="btn primary" disabled={!ready} onClick={() => deliver(turn, nativeTurn)}>{active ? '追加到当前任务' : '以回答开始新一轮'}</button></div>
  </Dialog>}</>;
}
