import type { ReactNode, ClipboardEvent } from 'react';
import type { RequestTarget } from '../desktop/api.ts';
import type { Components } from 'react-markdown';
import type { Agent, AgentRequest, Message as ChatMessage, ModelPreference, Project, Session } from '../core/types.ts';
import type { DraftImage } from './sessionDraft.ts';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { QueuePanel } from './QueuePanel.tsx';
import { Handoff } from './Handoff.tsx';
import { isModeCommand, liveSessionCommand, sessionCommand } from '../core/commands.ts';
import { ReviewPanel } from './ReviewPanel.tsx';
import { discardEarlierReview } from './reviewNotes.ts';
import { CommandInput } from './CommandInput.tsx';
import { QuoteButton } from './QuoteButton.tsx';
import { PreviewImage, SavedImage } from './SavedImage.tsx';
import { messageReference, quotedReferences, quoteText } from './messageQuote.ts';
import { stepPromptHistory, type PromptHistory } from './promptHistory.ts';
import { AsyncQuestions } from './AsyncQuestions.tsx';
import { questionItemKey, readAnswers } from '../core/questions.ts';
import Markdown from 'react-markdown';
import { ModelPicker, useModelCatalog } from './ModelPicker.tsx';
import { AgyQuota } from './AgyQuota.tsx';
import remarkGfm from 'remark-gfm';
import { replyFilePaths } from './replyFilePaths.ts';
import { ArrowDown, ArrowUp, Check, ChevronRight, CircleAlert, Copy, Cpu, Ellipsis, FileUp, Folder, GitBranch, ImagePlus, LoaderCircle, MessageSquareText, PencilLine, ShieldQuestion, Square, SquareTerminal, X } from 'lucide-react';
import { AgentIcon, agents, api, Dialog, ErrorLine, explain, sessionStatus, states, useHistory } from './shared.tsx';
import { emptyDraft, useSessionDraft } from './sessionDraft.ts';

const time = (stamp: number) => new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(stamp);
const markdownParts: Components = {
  a: ({ children, href }) => /^https?:\/\//i.test(href || '') ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>,
  img: ({ alt }) => <span>{alt || '图片'}</span>,
};
function CopyText({ text, label, iconOnly = false }: {text: string; label: string; iconOnly?: boolean}) {
  const [status, setStatus] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('已复制');
    } catch { setStatus('复制失败，请重试'); }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setStatus(''), 1800);
  }
  return <button type="button" className={iconOnly ? 'icon copy' : 'btn small'} aria-label={status || label} title={status || label} onClick={copy}>
    {status === '已复制' ? <Check/> : <Copy/>}
    {!iconOnly && <span aria-live="polite">{status || '复制'}</span>}
  </button>;
}
function QuoteLinks({ text, sources, jump }: {
  text: string; sources: Map<string, ChatMessage>; jump: (reference: string) => void;
}) {
  const references = quotedReferences(text).filter(reference => sources.has(reference));
  if (!references.length) return null;
  return <div className="quote-links">{references.map(reference => {
    const source = sources.get(reference)!;
    const label = source.kind === 'assistant' ? '查看原回复' : source.kind === 'error' ? '查看原报错' : '查看工具输出';
    return <button type="button" className="btn small" key={reference} title={source.body.slice(0, 100)} onClick={() => jump(reference)}>
      {label} · {time(source.time)}
    </button>;
  })}</div>;
}

const Message = memo(function Message({ m, agent, attach, links, children }: {
  m: ChatMessage; agent: Agent; attach?: (body: string) => void; links?: ReactNode; children?: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const reference = messageReference(m);
  const anchor = 'message-' + reference;
  const label = m.kind === 'assistant' ? agents[agent] + ' 回复' : m.kind === 'error' ? '报错' : '工具输出';
  const quote = <QuoteButton source={body} label={label} disabled={!attach} attach={text =>
    attach?.(quoteText(m.kind === 'tool' && m.label ? label + ' · ' + m.label : label, text, reference))}/>;
  if (m.kind === 'tool') return <details id={anchor} tabIndex={-1} className="tool-entry"><summary><SquareTerminal size={15}/><strong>{m.label}</strong><ChevronRight className="disclosure" size={15}/></summary>
    <div ref={body}><pre>{m.body || m.label}</pre></div>{quote}</details>;
  if (m.kind === 'notice') return <div role="status" className="chat-notice notice"><CircleAlert size={16}/><span>{m.body}</span></div>;
  if (m.kind === 'error') return <div id={anchor} tabIndex={-1} role="alert" className="chat-notice error">
    <CircleAlert size={16}/><div className="plain" ref={body}>{m.body}</div>{m.body && quote}</div>;
  const user = m.kind === 'user';
  const answers = user ? readAnswers(m.body) : [];
  const questionText = m.questions?.map(q => [q.title, ...(q.options || []).map(o => '- ' + o)].join('\n')).join('\n\n');
  const hasReply = !user && !!m.body && m.body !== questionText;
  return <article id={user ? undefined : anchor} tabIndex={user ? undefined : -1} className={'message ' + (user ? 'user-message' : 'ai-message')}>
    <div className="message-by">{!user && <span className={'agent-mark mini ' + agent}><AgentIcon size={14} agent={agent}/></span>}
      <b>{user ? '你' : agents[agent]}</b><time>{time(m.time)}</time>{!user && <CopyText text={m.body} label="复制回复" iconOnly/>}
      {hasReply && quote}</div>
    <div className={user ? 'bubble' : 'answer'}>
      {m.images?.length > 0 && <div className="image-row">{m.images.map(i => <SavedImage key={i.id} image={i}/>)}</div>}
      {user ? m.body && <div className="plain">{answers.length ? answers.map(a => a.question + '\n' + a.answer).join('\n\n') : m.body}</div> :
        hasReply && <div ref={body}><Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[replyFilePaths]} components={markdownParts} skipHtml>{m.body}</Markdown></div>}
      {links}
      {children}
    </div>
  </article>;
});

function AgentQuestion({ q, id, turn, unavailable, report }: {turn:string; q: AgentRequest; id: string; unavailable: boolean; report: (text: string) => void}) {
  const [text, setText] = useState('');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  async function answer(value: string) {
    if (busy || unavailable) return;
    setBusy(true);
    try { await api.answer({ id, key: q.key, answer: value }); }
    catch (err) { report(explain(err)); }
    finally { setBusy(false); }
  }
  return <section tabIndex={-1} id={'request-'+q.key} className="agent-question" aria-label="Agent 请求">
    <strong><ShieldQuestion size={16}/>{q.title}</strong>
    {q.details && <pre>{q.details}</pre>}
    {q.picker ? <form onSubmit={e => { e.preventDefault(); if (selected) answer(selected); }}>
      <select aria-label={q.title} value={selected} disabled={busy || unavailable} onChange={e => setSelected(e.target.value)}>
        <option value="" disabled>请选择…</option>{q.options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
      <button className="btn small" disabled={!selected || busy || unavailable}>选择</button><button className="btn small" type="button" disabled={busy || unavailable} onClick={async()=>{setBusy(true);try{await api.endChoice(id,turn,q.key);}catch(e){report(explain(e));}finally{setBusy(false);}}}>结束本次选择</button>
    </form> : <div className="options">{(q.options || []).map(o => <button className="btn small" key={o.id} disabled={busy || unavailable} onClick={() => answer(o.id)}>{o.label}{o.description && <small>{o.description}</small>}</button>)}</div>}
    {q.picker && selected && <p className="choice-description">{q.options.find(o => o.id === selected)?.description}</p>}
    {q.freeText && <form onSubmit={e => { e.preventDefault(); answer(text); }}><input aria-label="填写回答" value={text} onChange={e => setText(e.target.value)}/><button className="btn small" disabled={!text.trim() || busy || unavailable}>回答</button></form>}
  </section>;
}

const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

function SessionFooter({ session, project }: {session: Session; project: Project}) {
  const agy = session.agent === 'agy';
  const status = agy ? session.agyStatus : session.codexStatus;
  const { model, effort, cwd = project.cwd, branch, context, version } = status || {};
  const weekly = agy ? undefined : session.codexStatus?.weekly;
  const quotaScope = JSON.stringify([project.target, project.cwd, project.agyBin]);
  const canRead = !!session.nativeId && !status && !session.offline && ['idle', 'unknown'].includes(session.state);
  useEffect(() => {
    if (canRead) (agy ? api.readAgyStatus(session.id) : api.readCodexStatus(session.id)).catch(() => {});
  }, [session.id, agy, canRead]);
  const directory = cwd.split('/').filter(Boolean).at(-1) || cwd;
  const reset = weekly?.resetsAt && new Date(weekly.resetsAt * 1000);
  return <footer className="session-footer" aria-label={agents[session.agent] + ' 会话状态'}>
    {model && <span className="footer-model" title={effort ? `模型 ${model} · 思考强度 ${effort}` : `模型 ${model}`}><Cpu size={13}/><code>{model}{effort && ' · ' + effort}</code></span>}
    <span title={'工作目录 ' + cwd}><Folder size={13}/><code>{directory}</code></span>
    {branch && <span title={'Git 分支 ' + branch}><GitBranch size={13}/><code>{branch}</code></span>}
    {context && <span title={'上下文已用 ' + context.tokens.toLocaleString() + (context.window ? ' / ' + context.window.toLocaleString() : '') + ' tokens'}>
      上下文 {compactTokens.format(context.tokens)}{context.window ? ' / ' + compactTokens.format(context.window) : ''}</span>}
    {weekly && <span title={'账号周额度，上次报告的剩余比例' + (reset ? '。重置时间 ' + reset.toLocaleString() : '')}>周额度剩余 {weekly.remaining}%</span>}
    {version && <span title={agy ? '开发机上的 Antigravity ACP 运行时版本' : '开发机上的 Codex CLI 版本'}>{agy ? 'Antigravity ACP' : 'Codex'} {version}</span>}
    {agy && <AgyQuota key={quotaScope} scope={quotaScope} id={session.id} offline={!!session.offline} state={session.state}/>}
  </footer>;
}

async function readImage(file: File): Promise<DraftImage> {
  if (!allowed.includes(file.type) || file.size > 8 * 1024 * 1024) throw new Error('请选择 8 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。');
  const src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error('无法读取图片。'));
    reader.readAsDataURL(file);
  });
  const decoded = new Image();
  decoded.src = src;
  try { await decoded.decode(); } catch { throw new Error('图片内容无效，请重新粘贴或选择文件。'); }
  return { key: crypto.randomUUID(), name: file.name || '粘贴的图片', mime: file.type, data: src.split(',')[1], size: file.size };
}

export function Chat({ session, project, rename, compact, openSession, focus, clearFocus }: {
  focus?: RequestTarget; clearFocus: (target: RequestTarget) => void;
  session: Session; project: Project; rename: () => void; compact: boolean; openSession: (id: string) => void;
}) {
  const { id, agent, state } = session;
  const [messages, historyError] = useHistory(id);
  const quoteSources = useMemo(() => new Map(messages.filter(m => ['assistant', 'tool', 'error'].includes(m.kind))
    .map(m => [messageReference(m), m])), [messages]);
  const previousAnswers = useMemo(() => new Map(messages.flatMap(m => m.kind === 'user' ? readAnswers(m.body).map(a => [a.questionItemId, a.answer]) : [])), [messages]);
  const latestQuestion = messages.findLast(m => !m.questionsClosed && m.questions?.some((_, index) =>
    !previousAnswers.has(questionItemKey(m.itemId, index))));
  const missingChoices = agent === 'codex' && messages.some(m => m.kind === 'assistant' && ((m.itemId?.startsWith('call_') && !m.questions) || (m.questions?.length && !m.originNativeTurn)));
  useEffect(() => {
    if (missingChoices && session.nativeId && !session.offline) api.readQuestionChoices(id).catch(() => {});
  }, [id, missingChoices, session.nativeId, session.offline]);
  const { draft: savedDraft, savedImages, change, changeReview, uploadFiles, uploadingFiles, uploadError, error: draftError, retry } = useSessionDraft(id, !!session.handoff);
  const contextStart = session.contextStart ?? 0;
  const draftLoaded = !!savedDraft;
  useEffect(() => {
    if (draftLoaded) changeReview(previous => discardEarlierReview(previous, contextStart));
  }, [draftLoaded, contextStart, changeReview]);
  const draft = savedDraft ?? emptyDraft;
  const hasAttachments = draft.images.length > 0 || draft.files.length > 0;
  const [historyPosition, setHistoryPosition] = useState<PromptHistory | null>(null);
  const recalling = !!historyPosition && historyPosition.entries[historyPosition.index] === draft.text && !hasAttachments;
  const [error, setError] = useState('');
  const [readingImages, setReadingImages] = useState(false);
  const uploading = readingImages || uploadingFiles;
  const [sending, setSending] = useState(false);
  const [nearBottom, setNearBottom] = useState(true);
  const [review,setReview] = useState(false), [queueView,setQueueView] = useState(false);
  const [handoff,setHandoff] = useState(false);
  const actionsId = useId();
  const moreActions = useRef<HTMLButtonElement>(null);
  function runChatAction(action: () => void) {
    document.getElementById(actionsId)?.hidePopover();
    moreActions.current?.focus();
    action();
  }
  useEffect(() => {
    if (!focus) return;
    const el = document.getElementById(focus.anchor);
    if (!el) return;
    pauseQuestionFollow();
    el.scrollIntoView({block: 'center'});
    el.focus({preventScroll: true});
    clearFocus(focus);
  }, [focus, messages, session.requests, clearFocus]);
  const [stopTurn, setStopTurn] = useState<string | null>(null);
  const scroll = useRef<HTMLDivElement>(null), stick = useRef(true), input = useRef<HTMLTextAreaElement>(null), files = useRef<HTMLInputElement>(null);
  const feedContent = useRef<HTMLDivElement>(null);
  const lastPinnedTop = useRef(0);
  const pausedForQuestion = useRef(false);
  const locked = useRef(false), reading = useRef(false), mounted = useRef(true);
  const active = ['connecting','running','waiting','stopping','recovering'].includes(state);
  const needsCheck = session.imported || state === 'unknown';
  const [confirmed, setConfirmed] = useState(false);
  const cleaned = session.worktree?.status === 'cleaned';
  const unavailable = !!session.offline || session.pending || cleaned;
  const canStop = !unavailable && ['connecting', 'running', 'waiting'].includes(state) && !!session.turn;
  const canSend = !unavailable && (!needsCheck || confirmed);
  const catalog = useModelCatalog(id, project[`${agent}Bin`], project.target, project.cwd);
  const [localSelection, setLocalSelection] = useState<ModelPreference | null>(null);
  const selectedSession = localSelection ? { ...session, ...localSelection } : session;
  useEffect(() => {
    if (localSelection && localSelection.model === session.model && localSelection.effort === (session.effort ?? ''))
      setLocalSelection(null);
  }, [localSelection, session.model, session.effort]);
  const modelRef = useRef<HTMLSelectElement>(null);
  const modelCommand = /^\/model(?:\s|$)/u.test(draft.text.trim());
  const showModels = draft.text.trim() === '/model' && !hasAttachments && !recalling;
  const clearCommand = /^\/clear(?:\s|$)/u.test(draft.text.trim());
  const canSteer = agent === 'codex' && !session.compacting && !!session.nativeTurn && ['running','waiting'].includes(state);
  const modeCommand = isModeCommand(agent, draft.text);
  const liveCommand = modeCommand && liveSessionCommand(draft.text) && !session.compacting && ['running','waiting'].includes(state);
  const canDeliver = !unavailable && (canSteer || (canSend && !active));
  const canClear = canSend && state === 'idle' && !session.queue?.length;
  const readyToSend = !!savedDraft && (clearCommand ? canClear : modeCommand && active ? liveCommand && !unavailable : canDeliver) && !sending && !uploading;
  let hint = '';
  if (!savedDraft) hint = draftError ? '请先恢复草稿' : '正在读取草稿…';
  else if (session.offline) hint = '离线，可编辑草稿';
  else if (uploading) hint = uploadingFiles ? '正在上传到开发机…' : '正在读取图片…';
  else if (session.pending || sending) hint = '正在等待操作回执';
  else if (clearCommand) hint = canClear ? 'Enter 重置当前上下文' : session.queue?.length ? '请先处理排队消息' : '请先结束或核对当前任务';
  else if (modeCommand && active) hint = liveCommand ? 'Enter 执行会话命令' : '请在本轮结束后使用此命令';
  else if (canSteer) hint = 'Enter 追加到当前轮次';
  else if (active) hint = 'Enter 加入下一轮队列';
  else if (!canSend) hint = '请先确认远端任务状态';
  useEffect(() => {
    mounted.current = true;
    if (!focus) input.current?.focus();
    return () => { mounted.current = false; };
  }, []);
  function scrollToBottom() {
    const feed = scroll.current;
    if (!feed) return;
    feed.scrollTop = feed.scrollHeight;
    lastPinnedTop.current = feed.scrollTop;
  }
  useLayoutEffect(() => {
    const follow = () => {
      if (stick.current && !pausedForQuestion.current) scrollToBottom();
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(scroll.current!);
    observer.observe(feedContent.current!);
    return () => observer.disconnect();
  }, []);
  function pauseQuestionFollow() {
    pausedForQuestion.current = true;
    stick.current = false;
    setNearBottom(false);
  }
  function jumpLatest() {
    if (focus) clearFocus(focus);
    input.current?.focus({ preventScroll: true });
    pausedForQuestion.current = false;
    stick.current = true;
    scrollToBottom();
    setNearBottom(true);
  }
  function jumpToQuote(reference: string) {
    const source = document.getElementById('message-' + reference);
    if (!source || !scroll.current?.contains(source)) return;
    pauseQuestionFollow();
    if (source instanceof HTMLDetailsElement) source.open = true;
    source.scrollIntoView({ block: 'center' });
    source.focus({ preventScroll: true });
  }
  const appendToDraft = useCallback((body: string, clearReview = false) => {
    setHistoryPosition(null);
    change(old => {
      let prefix = old.text;
      if (prefix && !prefix.endsWith('\n')) prefix += '\n';
      if (prefix && !prefix.endsWith('\n\n')) prefix += '\n';
      return { ...old, text: prefix + body };
    }, clearReview ? '' : undefined);
    requestAnimationFrame(() => {
      const field = input.current;
      if (!field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    });
  }, [change]);
  function track() {
    if (pausedForQuestion.current) return;
    const el = scroll.current;
    if (!el) return;
    const bottom = el.scrollHeight - el.clientHeight;
    const reference = stick.current ? Math.min(lastPinnedTop.current, bottom) : bottom;
    const near = reference - el.scrollTop < 80;
    if (near && !stick.current) lastPinnedTop.current = bottom;
    stick.current = near;
    setNearBottom(near);
  }
  async function addFiles(list: File[] | FileList | null) {
    if (!savedDraft || uploadingFiles || locked.current || reading.current) return;
    reading.current = true; setReadingImages(true); setError('');
    try {
      const batch = Array.from(list || []);
      if (draft.images.length + batch.length > 4) throw new Error('每条消息最多添加 4 张图片。');
      if ([...draft.images, ...batch].reduce((n, f) => n + f.size, 0) > 16 * 1024 * 1024) throw new Error('图片总大小最多 16 MB。');
      const images = await Promise.all(batch.map(readImage));
      change(old => ({ ...old, images: [...old.images, ...images] }));
    } catch (e) { if (mounted.current) setError(explain(e)); }
    finally { reading.current = false; if (mounted.current) setReadingImages(false); }
  }
  function paste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const imgs = Array.from(e.clipboardData.items).filter(x => x.kind === 'file' && x.type.startsWith('image/')).map(x => x.getAsFile()).filter((f): f is File => f !== null);
    if (!imgs.length) return;
    e.preventDefault();
    const pasted = e.clipboardData.getData('text/plain');
    if (pasted) {
      const start = e.currentTarget.selectionStart, end = e.currentTarget.selectionEnd;
      change(old => ({ ...old, text: old.text.slice(0, start) + pasted + old.text.slice(end) }));
    }
    addFiles(imgs);
  }
  function closeModels() {
    change(old => ({ ...old, text: '' }));
    requestAnimationFrame(() => input.current?.focus());
  }
  useEffect(() => {
    if (!canStop || showModels) { setStopTurn(null); return; }
    function requestStop(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229 ||
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (document.querySelector('dialog[open], :popover-open, [role="dialog"][aria-modal="true"]') || (event.target instanceof Element && event.target.closest('select'))) return;
      event.preventDefault();
      setStopTurn(session.turn ?? null);
    }
    window.addEventListener('keydown', requestStop);
    return () => window.removeEventListener('keydown', requestStop);
  }, [canStop, showModels, session.turn]);
  async function selectModel(model: string, effort: string) {
    const sent = draft;
    try {
      await api.selectModel({ id, model, effort });
      if (mounted.current) {
        setLocalSelection({ model, effort });
        setError('');
        change(old => old === sent ? { ...old, text: '' } : old);
        requestAnimationFrame(() => input.current?.focus());
      }
    } catch (err) { if (mounted.current) setError(explain(err)); }
  }
  function recallPrompt(key: 'ArrowUp' | 'ArrowDown') {
    if (!savedDraft || hasAttachments) return false;
    const next = stepPromptHistory(messages, draft.text, historyPosition, key);
    if (!next) return false;
    const text = next.entries[next.index];
    setHistoryPosition(next.index ? next : null);
    if (text !== draft.text) change(old => ({ ...old, text }));
    return true;
  }
  async function send(next = false) {
    if (uploadingFiles || reading.current || locked.current) return;
    if (draft.files.length && sessionCommand(draft.text.trim())) {
      setError('请先从草稿移除文件，再使用会话命令。');
      return;
    }
    if (modelCommand) {
      if (draft.images.length) { setError('请先移除图片，再选择模型。'); return; }
      if (draft.text.trim() === '/model') {
        setHistoryPosition(null);
        requestAnimationFrame(() => modelRef.current?.focus());
        return;
      }
      const [, model, effort = '', ...extra] = draft.text.trim().split(/\s+/u);
      if (extra.length) { setError('用法为 /model 模型ID [推理等级]。'); return; }
      await selectModel(model, effort);
      return;
    }
    if ((next ? !savedDraft || unavailable || sending || uploading : !readyToSend) || (!draft.text.trim() && !hasAttachments)) return;
    locked.current = true; setSending(true); setError('');
    const sent = draft;
    try {
      const text = sent.files.length ? [sent.text.trim(), '附件（开发机路径）', ...sent.files].filter(Boolean).join('\n') : sent.text;
      const images = sent.images.map(({ name, mime, data }) => ({ name, mime, data }));
      if (next) await api.enqueue({ id, expectedTurn: session.turn, text, images });
      else await api.send({ id, confirmed, ...(clearCommand || (agent === 'agy' && modeCommand) ? { expectedTurn: session.turn || '' } : {}), steerTurn: (liveCommand || canSteer) && !clearCommand ? session.turn : undefined, text, images });
      setConfirmed(false);
      change(old => {
        if (old === sent) return emptyDraft;
        if (!sent.files.length) return old;
        return { ...old, files: old.files.filter(path => !sent.files.includes(path)) };
      });
      stick.current = true;
    } catch (err) { if (mounted.current) setError(explain(err)); }
    finally { locked.current = false; if (mounted.current) { setSending(false); input.current?.focus(); } }
  }
  async function stop(turn?: string | null) {
    setStopTurn(null);
    if (!turn || !canStop || turn !== session.turn) return;
    try { await api.stop(id, turn); } catch (e) { if (mounted.current) setError(explain(e)); }
  }
  const reported = agent === 'agy' ? session.agyStatus : session.codexStatus;
  const details = <>
    <SessionFooter session={session} project={project}/>
    {session.model && (session.model !== reported?.model || (session.effort && session.effort !== reported?.effort)) &&
      <div className="selected-model">已选模型 <code>{[session.model, session.effort].filter(Boolean).join(' · ')}</code></div>}
    {session.nativeId && <div className="native-id">
      <span><MessageSquareText size={13} aria-hidden="true"/> 原生会话 ID</span>
      <code>{session.nativeId}</code>
      <CopyText key={session.nativeId} text={session.nativeId} label="复制原生会话 ID"/>
    </div>}
  </>;
  const sourceId = session.handoff?.sourceId;
  const modelPicker = showModels && <ModelPicker catalog={catalog} session={selectedSession} onSave={selectModel} onCancel={closeModels} modelRef={modelRef}/>;
  return <div className="chat">
    <header className="chat-head">
      <div className={'agent-mark big ' + agent}><AgentIcon agent={agent} size={22}/></div>
      <div className="chat-heading"><h1 title={session.title}>{session.title}</h1><span>{agents[agent]} <i>·</i> <code title={project.cwd}>{session.worktree?.branch || (agent === 'codex' ? project.name : project.cwd)}</code></span></div>
      <button className="btn small" disabled={!savedDraft || cleaned} onClick={()=>setReview(true)}>审阅变更</button>
      <button className="btn small chat-secondary" disabled={cleaned} onClick={()=>setHandoff(true)}>交接给 {agents[agent === 'codex' ? 'agy' : 'codex']}</button>
      <button className="icon chat-secondary" title="重命名会话" aria-label="重命名会话" onClick={rename}><PencilLine size={16}/></button>
      <button ref={moreActions} className="icon chat-more" popoverTarget={actionsId} aria-label="更多会话操作" title="更多会话操作"><Ellipsis size={18}/></button>
      <div id={actionsId} className="chat-actions" popover="auto" role="group" aria-label="会话操作">
        <button disabled={cleaned} onClick={() => runChatAction(() => setHandoff(true))}>交接给 {agents[agent === 'codex' ? 'agy' : 'codex']}</button>
        <button onClick={() => runChatAction(rename)}>重命名会话</button>
      </div>
      <span role="status" className={'state ' + (session.offline ? 'offline' : state)}><i/>{sessionStatus(session)}</span>
    </header>
    <div className="feed" data-following={nearBottom || undefined} data-reading-question={pausedForQuestion.current || undefined} ref={scroll} onScroll={track}>
      <div className="feed-content" ref={feedContent}>
        {sourceId && <div><button className="btn small" onClick={()=>openSession(sourceId)}>返回原会话</button></div>}
        {!messages.length && !active && !historyError && <div className="empty-chat">
          <span className={'agent-mark hero ' + agent}><AgentIcon agent={agent} size={30}/></span>
          <h2>向 {agents[agent]} 发送消息</h2><p>当前项目 <strong>{project.name}</strong> · 支持文字和截图</p>
        </div>}
        {messages.map(m => <Message m={m} agent={agent} key={m.id} attach={savedDraft ? appendToDraft : undefined}
          links={m.kind === 'user' && m.body.includes('[#') && <QuoteLinks text={m.body} sources={quoteSources} jump={jumpToQuote}/>}>
          {m.itemId && !!m.questions?.length && <AsyncQuestions item={m} previous={previousAnswers} session={session} active={active} pauseFollow={pauseQuestionFollow} disabled={!canDeliver || sending}
            send={(text, turn, nativeTurn) => api.send({ id, confirmed, ...(nativeTurn ? { steerTurn: turn, expectedNativeTurn: nativeTurn } : { expectedTurn: turn }), text, images: [] })}/>}
        </Message>)}
        {(state === 'unknown' || session.outcome === 'failed') && <div tabIndex={-1} id={'outcome-'+session.turn} className="chat-notice notice"><span>{state==='unknown'?'请在开发机上确认原生任务是否已结束。':messages.findLast(m=>m.kind==='error')?.body || '本轮失败。'}</span>
          {state==='unknown' && <button className="btn small" disabled={!confirmed || unavailable} onClick={()=>api.acknowledge(id,session.turn || '').catch(e=>setError(explain(e)))}>已核对，标记空闲</button>}</div>}
        <ErrorLine>{historyError}</ErrorLine>
        {active && !session.offline && <div className="live-state" role="status">{state === 'waiting' ? <ShieldQuestion size={14}/> : <LoaderCircle className="spin" size={14}/>}
          {state === 'connecting' ? '正在连接远端会话…' : state === 'running' ? agents[agent] + ' 正在处理…' : states[state]}</div>}
      </div>
    </div>
    <div className="compose-area">
      {cleaned && <p role="status">工作树已清理。可以查看此会话的历史记录。</p>}
      {session.offline && <div className="chat-notice notice" role="status">离线 · 上次状态为{states[state]}。{session.requests.length > 0 && '重连后可处理请求。'}{session.offline}</div>}
      {session.requests.map(q => <AgentQuestion key={q.key + q.title + q.details} q={q} id={id} turn={session.turn || ''} unavailable={unavailable} report={setError}/>)}
      {(!nearBottom || latestQuestion) && <div className="feed-actions">
        {!nearBottom && <button className="btn small" onClick={jumpLatest}><ArrowDown/> 最新消息</button>}
      {latestQuestion && <button className="btn small question-link" onClick={() => {
        const form = document.getElementById('question-' + latestQuestion.id);
        form?.scrollIntoView({ block: 'center' });
        form?.focus({ preventScroll: true });
      }}>查看待回答的提问</button>}</div>}
      {!!session.queue?.length && <button className="btn small" onClick={()=>setQueueView(true)}>待发送 {session.queue.length} 条{session.queuePaused?' · 已暂停':''}</button>}
      {session.pending && <div className="chat-notice notice" role="status">正在核对操作回执…</div>}
      {needsCheck && !active && <label className="terminal-check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>已检查远端任务，本轮仅从 Maestro 发送消息</label>}
      <ErrorLine>{error}</ErrorLine>
      <ErrorLine>{uploadError}</ErrorLine>
      {!cleaned && !compact && modelPicker}
      {draftError && <div className="draft-error" role="alert">{draftError}<button className="btn small" onClick={retry}>{savedDraft ? '重试保存' : '重新读取'}</button></div>}
      {!cleaned && <div className="composer">
        <QuoteLinks text={draft.text} sources={quoteSources} jump={jumpToQuote}/>
        {draft.images.length > 0 && <div className="attachments">{draft.images.map(img =>
          <div key={img.key}>{savedImages.includes(img)
            ? <PreviewImage thumbnail="draft-image" src={`data:${img.mime};base64,${img.data}`} name={img.name}/>
            : <span className="attachment-pending" role="status">{draftError ? '待保存' : '保存中…'}</span>}
            <button className="remove" title="移除图片" aria-label={'移除 ' + img.name} onClick={() => change(old => ({ ...old, images: old.images.filter(i => i.key !== img.key) }))}><X size={12}/></button></div>)}</div>}
        {draft.files.length > 0 && <ul className="uploaded-files" aria-label="已上传的文件">{draft.files.map(path =>
          <li key={path}><code>{path}</code><button type="button" className="icon" title="从草稿移除" aria-label={'从草稿移除 ' + path}
            onClick={() => change(old => ({ ...old, files: old.files.filter(file => file !== path) }))}><X size={14}/></button></li>)}</ul>}
        <CommandInput input={input} text={draft.text} session={session} project={project} active={active}
          recalling={recalling} onRecall={recallPrompt}
          readOnly={!savedDraft} hasAttachments={hasAttachments} canSubmit={readyToSend || modelCommand || (active && !modeCommand && !unavailable && !!savedDraft)}
          onText={text => { setHistoryPosition(null); change(old => ({ ...old, text })); }} onPaste={paste} onSubmit={()=>send(active && !canSteer && !clearCommand && !modeCommand)}/>
        <div className="composer-tools">
          <input className="sr-only" type="file" accept={allowed.join(',')} multiple ref={files} tabIndex={-1} onChange={e => { addFiles(e.target.files); e.target.value = ''; }}/>
          <button className="attach" disabled={!savedDraft || uploading || sending} aria-label="添加图片" onClick={() => files.current?.click()}><ImagePlus size={17}/><span>{readingImages ? '读取中…' : '添加图片'}</span></button>
          <button type="button" className="attach" disabled={!savedDraft || uploading || sending || unavailable} onClick={uploadFiles}
            title={'上传到 ' + project.cwd + '/.maestro-uploads，发送时附上文件路径'}><FileUp size={17}/><span>{uploadingFiles ? '上传中…' : '上传文件'}</span></button>
          <span id="send-hint" className="send-hint" role="status">{hint || <>Enter 发送<span> · Shift + Enter 换行</span></>}</span>
          {active && !clearCommand && !modeCommand && <button className="btn small" disabled={!savedDraft || unavailable || sending || uploading || (!draft.text.trim() && !hasAttachments) || modelCommand} onClick={()=>send(true)}>下一轮发送</button>}
          {active && <button className="send stop" disabled={!canStop} aria-label="停止生成" aria-keyshortcuts="Escape" title="停止生成（Esc 打开确认框）" onClick={() => stop(session.turn)}><Square size={14} fill="currentColor"/></button>}
          {(!active || canSteer || liveCommand || clearCommand) && <button className={liveCommand || canSteer ? "btn primary small" : "send"} aria-label={clearCommand ? '重置当前上下文' : liveCommand ? '执行会话命令' : canSteer ? '追加消息' : '发送消息'} title={clearCommand ? '重置当前上下文' : liveCommand ? '执行会话命令' : canSteer ? '追加到当前轮次' : '发送消息'} disabled={(!readyToSend && !modelCommand) || (!draft.text.trim() && !hasAttachments)} onClick={()=>send()}>{liveCommand ? '执行命令' : canSteer && !clearCommand ? '追加本轮' : <ArrowUp size={19}/>}</button>}
        </div>
      </div>}
      {compact
        ? <details className="session-details"><summary>会话详情</summary>{details}</details>
        : details}
    </div>
    {canStop && stopTurn === session.turn && <Dialog title="停止当前轮次？" close={() => setStopTurn(null)}>
      <p>停止「{session.title}」的本轮任务？</p>
      <div className="form-actions end"><button className="btn" autoFocus onClick={() => setStopTurn(null)}>继续运行（Esc）</button>
        <button className="btn danger" onClick={() => stop(stopTurn)}>停止本轮</button></div>
    </Dialog>}
    {handoff && <Handoff session={session} cwd={project.cwd} open={openSession} close={()=>setHandoff(false)}/>}
    {review && <ReviewPanel contextStart={contextStart} open={openSession} reviewer={agents[agent === 'codex' ? 'agy' : 'codex']} id={id} projectId={project.id} cwd={project.cwd} messages={messages} close={()=>setReview(false)} attach={appendToDraft}/>}
    {queueView && <QueuePanel session={session} canSteer={canSteer} close={()=>setQueueView(false)}/>}
    {compact && showModels && <Dialog title="选择模型" close={closeModels}>{modelPicker}<ErrorLine>{error}</ErrorLine></Dialog>}
  </div>;
}
