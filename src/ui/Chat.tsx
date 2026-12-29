import type { ReactNode, ClipboardEvent, RefObject } from 'react';
import type { RequestTarget } from '../desktop/api.ts';
import type { Components } from 'react-markdown';
import type { Agent, AgentRequest, Message as ChatMessage, ModelPreference, Project, Session } from '../core/types.ts';
import { usesDefaultMacCodex } from '../core/types.ts';
import { IMAGE_TYPES, MAX_IMAGES } from '../core/imageLimits.ts';
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { TerminalDock, useTerminalPanel } from './TerminalDock.tsx';
import { TeamProgress } from './TeamProgress.tsx';
import { progressText } from '../core/taskProgress.ts';
import { CrossAgentQuote, type ShareSelection } from './CrossAgentQuote.tsx';
import { ConversationNavigator } from './ConversationNavigator.tsx';
import { queueStatus } from './queueStatus.ts';
import { QueuePanel } from './QueuePanel.tsx';
import { Handoff } from './Handoff.tsx';
import { isModeCommand, liveSessionCommand, sessionCommand, skillCommand } from '../core/commands.ts';
import type { MergeFix } from './Fixes.tsx';
import { ReviewPanel } from './ReviewPanel.tsx';
import { discardEarlierReview } from './reviewNotes.ts';
import { CommandInput } from './CommandInput.tsx';
import { QuoteButton } from './QuoteButton.tsx';
import { watchMessageSelection } from './selectionCopy.ts';
import { PreviewImage, SavedImage } from './SavedImage.tsx';
import { appendQuote, messageReference, quotedReferences, quoteText } from './messageQuote.ts';
import { stepPromptHistory, type PromptHistory } from './promptHistory.ts';
import { AsyncQuestions } from './AsyncQuestions.tsx';
import { useChatHistory } from './useChatHistory.ts';
import { ChatTimeline } from './ChatTimeline.tsx';
import { chatOutcome } from './chatOutcome.ts';
import { useQuoteSources, type QuoteSource } from './useQuoteSources.ts';
import { readAnswers } from '../core/questions.ts';
import Markdown from 'react-markdown';
import { ModelPicker, useModelCatalog } from './ModelPicker.tsx';
import { AgyQuota } from './AgyQuota.tsx';
import remarkGfm from 'remark-gfm';
import { replyFilePaths } from './replyFilePaths.ts';
import { ArrowDown, ArrowUp, Check, ChevronRight, CircleAlert, Copy, Cpu, Ellipsis, FileUp, Folder, GitBranch, ImagePlus, LoaderCircle, MessageSquareText, PencilLine, ShieldQuestion, Square, SquareTerminal, X, Zap } from 'lucide-react';
import { AgentIcon, agents, api, Dialog, ErrorLine, explain, messageTime, sessionStatus, states } from './shared.tsx';
import {BrowserPreview} from './BrowserPreview.tsx';
import { emptyDraft, useSessionDraft } from './sessionDraft.ts';

const markdownParts: Components = {
  a: ({ children, href }) => /^https?:\/\//i.test(href || '') ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>,
  img: ({ alt }) => <span>{alt || '图片'}</span>,
};
function useCopyText() {
  const [status, setStatus] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const request = useRef(0);
  useEffect(() => () => { request.current++; clearTimeout(timer.current); }, []);
  const copy = useCallback(async (text: string) => {
    const current = ++request.current;
    let result = '已复制';
    try {
      await navigator.clipboard.writeText(text);
    } catch { result = '复制失败，请重试'; }
    if (current !== request.current) return;
    clearTimeout(timer.current);
    setStatus(result);
    timer.current = setTimeout(() => setStatus(''), 1800);
  }, []);
  return { status, copy };
}

function CopyText({ text, label, iconOnly = false }: {text: string; label: string; iconOnly?: boolean}) {
  const { status, copy } = useCopyText();
  return <button type="button" className={iconOnly ? 'icon copy' : 'btn small'} aria-label={status || label} title={status || label} onClick={() => copy(text)}>
    {status === '已复制' ? <Check/> : <Copy/>}
    {!iconOnly && <span aria-live="polite">{status || '复制'}</span>}
  </button>;
}

const shortcutKey = 'maestro.sendWithModifier';
const modifierName = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl';
const autoCopyKey = 'maestro.copySelection';

function ChatActions({ id, feed, children }: { id: string; feed: RefObject<HTMLDivElement | null>; children: ReactNode }) {
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem(autoCopyKey) !== 'off'; } catch { return true; }
  });
  const { status, copy } = useCopyText();
  useEffect(() => {
    if (enabled && feed.current) return watchMessageSelection(feed.current, copy);
  }, [enabled, feed, copy]);
  return <>
    <div id={id} className="chat-actions" popover="auto" role="group" aria-label="会话操作">
      {children}
      <label title="适用于本机所有会话">
        <input type="checkbox" checked={enabled} onChange={event => {
          const checked = event.target.checked;
          setEnabled(checked);
          try { localStorage.setItem(autoCopyKey, checked ? 'on' : 'off'); } catch {}
        }}/>
        选中文字自动复制
      </label>
    </div>
    <span className="copy-status" role="status">{status}</span>
  </>;
}
function QuoteLinks({ text, sources, jump, open }: {
  open: (id: string, anchor?: string) => void;
  text: string; sources: Map<string, QuoteSource>; jump: (anchor: string, messageId: number) => void;
}) {
  const references = quotedReferences(text).filter(reference => sources.has(reference));
  if (!references.length) return null;
  return <div className="quote-links">{references.map(reference => {
    const source = sources.get(reference)!;
    const label = source.kind === 'assistant' ? '查看原回复' : source.kind === 'error' ? '查看原报错' : '查看工具输出';
    return <button type="button" className="btn small" key={reference} title={source.body.slice(0, 100)}
      onMouseDown={event => event.preventDefault()} onClick={() => source.sessionId ? open(source.sessionId, 'message-' + messageReference(source)) :
        jump('message-' + reference, source.id)}>
      {source.title && <span className="quote-title">{source.title} · </span>}
      {label} · {messageTime(source.time)}
    </button>;
  })}</div>;
}

function ErrorNotice({ messageId, anchor, outcomeId, quote, children }: {
  messageId?: number; anchor?: string; outcomeId?: string; quote?: ReactNode; children: ReactNode;
}) {
  const [closed, setClosed] = useState(false);
  return <div data-message-id={messageId} id={anchor} tabIndex={-1} onFocus={event => {
    if (event.target === event.currentTarget || event.target.id === outcomeId) setClosed(false);
  }}>
    <div id={outcomeId} tabIndex={outcomeId ? -1 : undefined}
      role={closed ? undefined : 'alert'} className={closed ? undefined : 'chat-notice error'}>
      {!closed && <><CircleAlert size={16} aria-hidden="true"/>{children}</>}
      <div className="error-actions">
        {!closed && quote}
        <button type="button" className="btn small" aria-expanded={!closed} onClick={() => setClosed(!closed)}>
          {closed ? '查看报错' : '确定'}
        </button>
      </div>
    </div>
  </div>;
}

const Message = memo(function Message({ m, agent, attach, links, children, outcomeId, share }: {
  share: (selection: ShareSelection) => void;
  outcomeId?: string;
  m: ChatMessage; agent: Agent; attach?: (body: string) => void; links?: ReactNode; children?: ReactNode;
}) {
  const body = useRef<HTMLDivElement>(null);
  const reference = messageReference(m);
  const anchor = 'message-' + reference;
  const label = m.kind === 'assistant' ? agents[agent] + ' 回复' : m.kind === 'error' ? '报错' : '工具输出';
  const quote = <QuoteButton share={excerpt => share({message:m, excerpt})} source={body} label={label} disabled={!attach} attach={text =>
    attach?.(quoteText(m.kind === 'tool' && m.label ? label + ' · ' + m.label : label, text, reference))}/>;
  if (m.progress?.length) {
    const completed = m.progress.filter(item => item.state === 'completed').length;
    const failed = m.progress.filter(item => item.state === 'failed' || item.state === 'interrupted').length;
    return <details className="tool-entry task-progress" data-message-id={m.id} id={anchor} tabIndex={-1}>
      <summary>
        <strong>{m.label}</strong>
        <progress aria-label={m.label} max={m.progress.length} value={completed}/>
        <span>完成 {completed} / {m.progress.length}</span>
        {!!failed && <span className="task-failure">失败或中断 {failed}</span>}
        <ChevronRight className="disclosure" size={15}/>
      </summary>
      <p>Agent 上次报告的状态</p>
      <div ref={body}>{m.progress.map((step,index) =>
        <div key={index} data-step={step.state}>{progressText(step)}</div>)}</div>
      {quote}
    </details>;
  }
  if (m.kind === 'tool') return <details data-message-id={m.id} id={anchor} tabIndex={-1} className="tool-entry"><summary><SquareTerminal size={15}/><strong>{m.label}</strong><ChevronRight className="disclosure" size={15}/></summary>
    <div ref={body}><pre>{m.body || m.label}</pre></div>{quote}</details>;
  if (m.kind === 'notice') return <div data-message-id={m.id} id={anchor} tabIndex={-1} role="status" className="chat-notice notice"><CircleAlert size={16}/><span>{m.body}</span></div>;
  if (m.kind === 'error') return <ErrorNotice messageId={m.id} anchor={anchor} outcomeId={outcomeId} quote={m.body && quote}>
    <div className="plain" ref={body}>{m.body || '本轮失败。'}</div>
  </ErrorNotice>;
  const user = m.kind === 'user';
  const answers = user ? readAnswers(m.body) : [];
  const questionText = m.questions?.map(q => [q.title, ...(q.options || []).map(o => '- ' + o)].join('\n')).join('\n\n');
  const hasReply = !user && !!m.body && m.body !== questionText;
  return <article data-message-id={m.id} id={anchor} tabIndex={-1} className={'message ' + (user ? 'user-message' : 'ai-message')}>
    <div className="message-by">{!user && <span className={'agent-mark mini ' + agent}><AgentIcon size={14} agent={agent}/></span>}
      <b>{user ? '你' : agents[agent]}</b><time>{messageTime(m.time)}</time>{!user && <CopyText text={m.body} label="复制回复" iconOnly/>}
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

function AgentQuestion({ q, id, turn, unavailable, report, onAnswered }: {
  turn: string; q: AgentRequest; id: string; unavailable: boolean; report: (text: string) => void; onAnswered: () => void;
}) {
  const editingGoal = q.goalEdit && q.freeText;
  const [text, setText] = useState(editingGoal ? q.details ?? '' : '');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  async function answer(value: string) {
    if (busy || unavailable) return;
    setBusy(true);
    report('');
    try {
      await api.answer({ id, key: q.key, answer: value });
      onAnswered();
    } catch (err) { report(explain(err)); }
    finally { setBusy(false); }
  }
  if (editingGoal) return <section tabIndex={-1} id={'request-'+q.key} className="agent-question" aria-label={q.title}>
    <strong><PencilLine size={16} aria-hidden="true"/><label htmlFor={'objective-'+q.key}>{q.title}</label></strong>
    <form className="goal-edit" onSubmit={e => { e.preventDefault(); answer(text); }}>
      <textarea id={'objective-'+q.key} rows={4} value={text} onChange={e => setText(e.target.value)} readOnly={busy}/>
      <button className="btn small" type="button" disabled={busy || unavailable} onClick={() => answer('')}>取消修改</button>
      <button className="btn small primary" disabled={busy || unavailable || !text.trim() || text.trim() === q.details}>保存目标</button>
    </form>
  </section>;
  return <section tabIndex={-1} id={'request-'+q.key} className="agent-question" aria-label="Agent 请求">
    <strong><ShieldQuestion size={16}/>{q.title}</strong>
    {q.details && <pre className={q.goalEdit ? 'goal-preview' : undefined}>{q.details}</pre>}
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

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

function sessionSpeed(session: Session) {
  if (session.agent !== 'codex') return;
  if (session.serviceTier) return session.serviceTier === 'default' ? '标准速度' : '快速模式';
  const tier = session.codexStatus?.serviceTier;
  if (tier === 'priority' || tier === 'fast') return '快速模式';
  if (tier === 'default') return '标准速度';
}

function SessionFooter({ session, project, speed }: {session: Session; project: Project; speed?: string}) {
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
    {speed && <span role="status" title="输入 /fast 切换后续轮次的速度">
      {speed === '快速模式' && <Zap size={13} aria-hidden="true"/>}{speed}
    </span>}
    <span title={'工作目录 ' + cwd}><Folder size={13}/><code>{directory}</code></span>
    {branch && <span title={'Git 分支 ' + branch}><GitBranch size={13}/><code>{branch}</code></span>}
    {context && <span title={'上下文已用 ' + context.tokens.toLocaleString() + (context.window ? ' / ' + context.window.toLocaleString() : '') + ' tokens'}>
      上下文 {compactTokens.format(context.tokens)}{context.window ? ' / ' + compactTokens.format(context.window) : ''}</span>}
    {weekly && <span title={'账号周额度，上次报告的剩余比例' + (reset ? '。重置时间 ' + reset.toLocaleString() : '')}>周额度剩余 {weekly.remaining}%</span>}
    {version && <span title={agy ? '开发机上的 Antigravity ACP 运行时版本' : '开发机上的 Codex CLI 版本'}>{agy ? 'Antigravity ACP' : 'Codex'} {version}</span>}
    {agy && <AgyQuota key={quotaScope} scope={quotaScope} id={session.id} offline={!!session.offline} state={session.state}/>}
  </footer>;
}

export function Chat({ session, sessions, showFix, project, rename, compact: narrow, openSession, focus, clearFocus, fixMerge }: {
  fixMerge: (seed: MergeFix) => void;
  focus?: RequestTarget; clearFocus: (target: RequestTarget) => void;
  sessions: Session[]; showFix: (id: string) => void;
  session: Session; project: Project; rename: () => void; compact: boolean; openSession: (id: string, anchor?: string) => void;
}) {
  const { id, agent, state } = session;
  const { history, error: historyError, retryHistory, loading, nearBottom, pausedForQuestion, scroll, feedContent,
    track, jumpLatest, jumpTo, pauseQuestionFollow, load } = useChatHistory(session, focus, clearFocus);
  const messages = history?.messages ?? [];
  const outcome = chatOutcome(session, history);
  const outcomeId = 'outcome-' + session.turn;
  const previousAnswers = useMemo(() => new Map(history?.answers.map(([id, replies]) => [id, new Map(replies)])), [history?.answers]);
  const latestQuestion = history?.question;
  const earlierQuestions = useMemo(() => new Set(history?.earlierQuestions), [history?.earlierQuestions]);
  const missingChoices = agent === 'codex' && history?.missingChoices;
  useEffect(() => {
    if (missingChoices && session.nativeId && !session.offline) api.readQuestionChoices(id).catch(() => {});
  }, [id, missingChoices, session.nativeId, session.offline]);
  const { draft: savedDraft, savedImages, change, changeReview, uploadFiles, addImages, preparing, attachmentError, error: draftError, retry } = useSessionDraft(id, !!session.handoff);
  const contextStart = session.contextStart ?? 0;
  const draftLoaded = !!savedDraft;
  useEffect(() => {
    if (draftLoaded) changeReview(previous => discardEarlierReview(previous, contextStart));
  }, [draftLoaded, contextStart, changeReview]);
  const draft = savedDraft ?? emptyDraft;
  const quoteSources = useQuoteSources(id, messages, draft.text, sessions);
  const [share, setShare] = useState<ShareSelection>();
  const hasAttachments = draft.images.length > 0 || draft.files.length > 0;
  const [historyPosition, setHistoryPosition] = useState<PromptHistory | null>(null);
  const recalling = !!historyPosition && historyPosition.entries[historyPosition.index] === draft.text && !hasAttachments;
  const [error, setError] = useState('');
  const uploading = !!preparing;
  const [sending, setSending] = useState(false);
  const recallingPrompt = useRef(false);
  const [browser,browse]=useState(false);
  const [review,setReview] = useState(false), [queueView,setQueueView] = useState(false);
  const [handoff,setHandoff] = useState(false);
  const [modifierRequired, setModifierRequired] = useState(() => {
    try { return localStorage.getItem(shortcutKey) === 'on'; } catch { return false; }
  });
  const sendKey = modifierRequired ? modifierName + ' + Enter' : 'Enter';
  const actionsId = useId();
  const moreActions = useRef<HTMLButtonElement>(null);
  function runChatAction(action: () => void) {
    document.getElementById(actionsId)?.hidePopover();
    moreActions.current?.focus();
    action();
  }
  const [stopTurn, setStopTurn] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null), files = useRef<HTMLInputElement>(null);
  const [holdComposerSize, setHoldComposerSize] = useState(false);
  useEffect(() => {
    if (!holdComposerSize) return;
    const release = () => setHoldComposerSize(false);
    const events = new AbortController();
    for (const type of ['pointerup', 'pointercancel', 'blur'])
      window.addEventListener(type, release, { signal: events.signal });
    return () => events.abort();
  }, [holdComposerSize]);
  const [answerSubmitted, setAnswerSubmitted] = useState(false);
  function onAnswered() {
    setAnswerSubmitted(true);
  }
  function showLatest() {
    setAnswerSubmitted(false);
    input.current?.focus({ preventScroll: true });
    jumpLatest();
  }
  useLayoutEffect(() => {
    if (answerSubmitted && !session.pending && !session.requests.length) showLatest();
  }, [answerSubmitted, session.pending, session.requests.length, showLatest]);
  const locked = useRef(false), mounted = useRef(true);
  const active = ['connecting','running','waiting','stopping','recovering'].includes(state);
  const needsCheck = session.imported || state === 'unknown';
  const [confirmed, setConfirmed] = useState(false);
  const cleaned = session.worktree?.status === 'cleaned';
  const terminal = useTerminalPanel(id, cleaned, setError);
  const compact = narrow || terminal.visible;
  const terminalTip = (terminal.visible ? '收起终端' : terminal.mode === 'window' ? '移回会话' : '打开终端') + '（Ctrl + `）';
  const unavailable = !!session.offline || session.pending || cleaned;
  const canStop = !unavailable && ['connecting', 'running', 'waiting'].includes(state) && !!session.turn;
  const canSend = !unavailable && (!needsCheck || confirmed);
  const [localSelection, setLocalSelection] = useState<ModelPreference | null>(null);
  const [switchingModel, setSwitchingModel] = useState(false);
  const selectedSession = localSelection ? { ...session, ...localSelection } : session;
  const reported = agent === 'agy' ? session.agyStatus : session.codexStatus;
  const modelChanged = !!selectedSession.model && (selectedSession.model !== reported?.model ||
    !!selectedSession.effort && selectedSession.effort !== reported?.effort);
  const pendingSwitch = (!!localSelection || session.modelPending) && modelChanged;
  useEffect(() => {
    if (localSelection && localSelection.model === session.model && localSelection.effort === (session.effort ?? ''))
      setLocalSelection(null);
  }, [localSelection, session.model, session.effort]);
  const modelRef = useRef<HTMLSelectElement>(null);
  const modelCommand = /^\/model(?:\s|$)/u.test(draft.text.trim());
  const showModels = draft.text.trim() === '/model' && !hasAttachments && !recalling;
  const catalog = useModelCatalog(id, project[`${agent}Bin`], project.target, project.cwd, showModels || !usesDefaultMacCodex(project, agent));
  const clearCommand = /^\/clear(?:\s|$)/u.test(draft.text.trim());
  const canSteer = agent === 'codex' && !session.compacting && !!session.nativeTurn && ['running','waiting'].includes(state);
  const canSwitchModel = canSteer && !!session.turn && (!unavailable || switchingModel);
  const modeCommand = isModeCommand(agent, draft.text);
  const liveCommand = modeCommand && liveSessionCommand(draft.text) && !session.compacting && ['running','waiting'].includes(state);
  const queueOnEnter = active && (!canSteer || pendingSwitch) && !clearCommand && !modeCommand;
  const canDeliver = !unavailable && (canSteer || (canSend && !active));
  const canClear = canSend && state === 'idle' && !session.queue?.length;
  const readyToSend = !!savedDraft && (clearCommand ? canClear : modeCommand && active ? liveCommand && !unavailable : canDeliver) && !sending && !uploading;
  let hint = '';
  if (!savedDraft) hint = draftError ? '请先恢复草稿' : '正在读取草稿…';
  else if (session.offline) hint = '离线，可编辑草稿';
  else if (uploading) hint = preparing === 'files' ? '正在上传到开发机…' : '正在读取图片…';
  else if (session.pending || sending) hint = '正在等待操作回执';
  else if (clearCommand) hint = canClear ? sendKey + ' 重置上下文，保留聊天记录' : session.queue?.length ? '请先处理排队消息' : '请先结束或核对当前任务';
  else if (modeCommand && active) hint = liveCommand ? sendKey + ' 执行会话命令' : '请在本轮结束后使用此命令';
  else if (queueOnEnter) hint = sendKey + ' 加入下一轮队列';
  else if (canSteer) hint = sendKey + ' 追加到当前轮次';
  else if (!canSend) hint = '请先确认远端任务状态';
  useEffect(() => {
    mounted.current = true;
    if (!focus) input.current?.focus();
    return () => { mounted.current = false; };
  }, []);
  const goalEditor = session.requests.find(q => q.goalEdit && q.freeText);
  useEffect(() => {
    if (goalEditor && !sending && input.current === document.activeElement && !input.current?.value)
      document.getElementById('objective-' + goalEditor.key)?.focus();
  }, [goalEditor?.key, sending]);
  const appendToDraft = useCallback((body: string, clearReview = false) => {
    setHistoryPosition(null);
    change(old => ({ ...old, text:appendQuote(old.text, body) }), clearReview ? '' : undefined);
    requestAnimationFrame(() => {
      const field = input.current;
      if (!field) return;
      field.focus({ preventScroll: true });
      field.setSelectionRange(field.value.length, field.value.length);
    });
  }, [change]);
  function paste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const imgs = Array.from(e.clipboardData.items).filter(x => x.kind === 'file' && x.type.startsWith('image/')).map(x => x.getAsFile()).filter((f): f is File => f !== null);
    if (!imgs.length) return;
    e.preventDefault();
    const pasted = e.clipboardData.getData('text/plain');
    if (pasted) {
      const start = e.currentTarget.selectionStart, end = e.currentTarget.selectionEnd;
      change(old => ({ ...old, text: old.text.slice(0, start) + pasted + old.text.slice(end) }));
    }
    if (!locked.current) { setError(''); void addImages(imgs); }
  }
  function closeModels() {
    if (switchingModel) return;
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
  async function selectModel(model: string, effort: string, applyNow = true) {
    if (locked.current) return;
    locked.current = true;
    const live = applyNow && canSwitchModel;
    setSwitchingModel(live);
    const sent = draft;
    try {
      const preference = await api.selectModel({ id, model, effort,
        ...(live && { turn: session.turn, nativeTurn: session.nativeTurn }) });
      if (mounted.current) {
        setLocalSelection(preference);
        setError('');
        change(old => old === sent ? { ...old, text: '' } : old);
        requestAnimationFrame(() => input.current?.focus());
      }
    } catch (err) { if (mounted.current) setError(explain(err)); }
    finally { locked.current = false; if (mounted.current) setSwitchingModel(false); }
  }
  function recallPrompt(key: 'ArrowUp' | 'ArrowDown') {
    if (!savedDraft || hasAttachments) return false;
    if (recallingPrompt.current) return true;
    const current = recalling ? historyPosition : null;
    const recent = history?.window.hasNewer ? [] : messages;
    const next = stepPromptHistory(recent, draft.text, current, key);
    if (key === 'ArrowUp' && (!next || next.index === current?.index)) {
      recallingPrompt.current = true;
      api.promptBefore(id, current?.before ?? recent[0]?.id).then(prompt => {
        if (!mounted.current || !prompt) return;
        change(old => {
          if (old !== savedDraft) return old;
          const entries = [...(current?.entries ?? [old.text]), prompt.body];
          setHistoryPosition({ entries, index: entries.length - 1, before: prompt.id });
          return { ...old, text: prompt.body };
        });
      }).catch(err => { if (mounted.current) setError(explain(err)); })
        .finally(() => { recallingPrompt.current = false; });
      return true;
    }
    if (!next) return false;
    const text = next.entries[next.index];
    setHistoryPosition(next.index ? { ...next, before: current?.before ?? recent[0]?.id } : null);
    if (text !== draft.text) change(old => ({ ...old, text }));
    return true;
  }
  async function send(next = false) {
    if (uploading || locked.current) return;
    const command = sessionCommand(draft.text.trim());
    const skill = skillCommand(command);
    if (active && skill && !skill.name) {
      setHistoryPosition(null);
      change(old => ({ ...old, text: '/skill ' }));
      input.current?.focus();
      return;
    }
    if (draft.files.length && command && !skill?.name) {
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
        if (!sent.images.length && !sent.files.length) return old;
        return {
          ...old,
          images: sent.images.length ? old.images.filter(image => !sent.images.includes(image)) : old.images,
          files: sent.files.length ? old.files.filter(path => !sent.files.includes(path)) : old.files,
        };
      });
      if (mounted.current && !pausedForQuestion.current) jumpLatest();
    } catch (err) { if (mounted.current) setError(explain(err)); }
    finally { locked.current = false; if (mounted.current) { setSending(false); input.current?.focus(); } }
  }
  async function stop(turn?: string | null) {
    setStopTurn(null);
    if (!turn || !canStop || turn !== session.turn) return;
    try { await api.stop(id, turn); } catch (e) { if (mounted.current) setError(explain(e)); }
  }
  const modelLabel = [selectedSession.model, selectedSession.effort].filter(Boolean).join(' · ');
  const speed = sessionSpeed(session);
  const details = <>
    <SessionFooter session={session} project={project} speed={compact ? undefined : speed}/>
    {modelChanged && !pendingSwitch && <div className="selected-model">已选模型 <code>{modelLabel}</code></div>}
    {session.nativeId && <div className="native-id">
      <span><MessageSquareText size={13} aria-hidden="true"/> 原生会话 ID</span>
      <code>{session.nativeId}</code>
      <CopyText key={session.nativeId} text={session.nativeId} label="复制原生会话 ID"/>
    </div>}
  </>;
  const sourceId = session.handoff?.sourceId;
  const modelPicker = showModels && <ModelPicker catalog={catalog} session={selectedSession} canSwitchModel={canSwitchModel}
    onSave={selectModel} onCancel={closeModels} modelRef={modelRef}/>;
  return <div className="session-layout"><div className="chat">
    <header className="chat-head">
      <div className={'agent-mark big ' + agent}><AgentIcon agent={agent} size={22}/></div>
      <div className="chat-heading"><h1 title={session.title}>{session.title}</h1><span>{agents[agent]} <i>·</i> <code title={project.cwd}>{session.worktree?.branch || (agent === 'codex' ? project.name : project.cwd)}</code></span></div>
      <button className="btn small terminal-toggle" disabled={cleaned} title={terminalTip} aria-label={terminalTip}
        aria-expanded={terminal.visible} aria-keyshortcuts="Control+`" data-mode={terminal.mode} onClick={terminal.toggle}>
        <SquareTerminal size={16}/><span>{terminal.mode === 'window' ? '收回终端' : '终端'}</span>
      </button>
      <ConversationNavigator id={id} feed={scroll} jump={jumpTo}/>
      <button className="btn small" disabled={!savedDraft || cleaned} onClick={()=>setReview(true)}>审阅变更</button>
      <button className="btn small chat-secondary" disabled={cleaned} onClick={()=>setHandoff(true)}>交接给 {agents[agent === 'codex' ? 'agy' : 'codex']}</button>
      <button className="icon chat-secondary" title="重命名会话" aria-label="重命名会话" onClick={rename}><PencilLine size={16}/></button>
      <button ref={moreActions} className="icon" popoverTarget={actionsId} aria-label="更多会话操作" title="更多会话操作"><Ellipsis size={18}/></button>
      <ChatActions id={actionsId} feed={feedContent}>
        <button className="chat-duplicate" disabled={cleaned} onClick={() => runChatAction(() => setHandoff(true))}>交接给 {agents[agent === 'codex' ? 'agy' : 'codex']}</button>
        <button disabled={!savedDraft} onClick={()=>runChatAction(()=>browse(true))}>浏览器预览</button>
        <button className="chat-duplicate" onClick={() => runChatAction(rename)}>重命名会话</button>
        <label title="适用于本机所有会话">
          <input type="checkbox" checked={modifierRequired} onChange={event => {
            const checked = event.target.checked;
            setModifierRequired(checked);
            try { localStorage.setItem(shortcutKey, checked ? 'on' : 'off'); } catch {}
          }}/>
          {modifierName} + Enter 发送，Enter 换行
        </label>
      </ChatActions>
      <span role="status" className={'state ' + (session.offline ? 'offline' : state)}><i/>{sessionStatus(session)}</span>
    </header>
    <TeamProgress session={session} sessions={sessions} open={openSession} report={showFix}/>
    <div className="chat-history">
      {!!history?.timeline.length && <ChatTimeline sessionId={id} entries={history.timeline} feed={scroll}
        following={nearBottom} jump={jumpTo} report={setError}/>}
      <div className="feed" data-following={nearBottom || undefined} data-reading-question={pausedForQuestion.current || undefined} ref={scroll} onScroll={track}
        onPointerDownCapture={() => {
          if (input.current?.closest('.compose-area')?.contains(document.activeElement)) setHoldComposerSize(true);
        }}>
        <div className="feed-content" ref={feedContent}>
          {sourceId && <div><button className="btn small" onClick={()=>openSession(sourceId)}>返回原会话</button></div>}
          {history?.window.hasOlder && <button className="btn small history-page" disabled={!!loading} onClick={() => load('older')}>
            <ArrowUp/>{loading === 'older' ? '正在加载…' : '加载更早的消息'}
          </button>}
          {!history && !historyError && <div className="live-state" role="status">正在加载消息…</div>}
          {history && !messages.length && !active && !historyError && <div className="empty-chat">
            <span className={'agent-mark hero ' + agent}><AgentIcon agent={agent} size={30}/></span>
            <h2>向 {agents[agent]} 发送消息</h2><p>当前项目 <strong>{project.name}</strong> · 支持文字和截图</p>
          </div>}
          {messages.map(m => <Message share={setShare} m={m} agent={agent} key={m.id} outcomeId={m.id === outcome?.messageId ? outcomeId : undefined} attach={savedDraft ? appendToDraft : undefined}
            links={m.kind === 'user' && m.body.includes('[#') && <QuoteLinks open={openSession} text={m.body} sources={quoteSources} jump={jumpTo}/>}>
            {m.itemId && !!m.questions?.length && <AsyncQuestions item={m} previous={previousAnswers.get(m.id)} session={session} active={active} pauseFollow={pauseQuestionFollow} disabled={!canDeliver || sending}
              hasFollowUp={earlierQuestions.has('question-' + m.id)} onAnswered={onAnswered}
              send={(text, turn, nativeTurn) => api.send({ id, confirmed, ...(nativeTurn ? { steerTurn: turn, expectedNativeTurn: nativeTurn } : { expectedTurn: turn }), text, images: [] })}/>}
          </Message>)}
          {history?.window.hasNewer && <button className="btn small history-page" disabled={!!loading} onClick={() => load('newer')}>
            <ArrowDown/>{loading === 'newer' ? '正在加载…' : '加载后续消息'}
          </button>}
          {outcome?.kind === 'failed' && outcome.messageId === undefined && <ErrorNotice key={outcomeId} outcomeId={outcomeId}><span>本轮失败。</span></ErrorNotice>}
          {outcome?.kind === 'unknown' && <div tabIndex={-1} id={outcomeId} className="chat-notice notice">
            <span>请在开发机上确认原生任务是否已结束。</span>
            <button className="btn small" disabled={!confirmed || unavailable} onClick={()=>api.acknowledge(id,session.turn || '').catch(e=>setError(explain(e)))}>已核对，标记空闲</button>
          </div>}
          {!history?.window.hasNewer && active && !session.offline && <div className="live-state" role="status">{state === 'waiting' ? <ShieldQuestion size={14}/> : <LoaderCircle className="spin" size={14}/>}
            {state === 'connecting' ? '正在连接远端会话…' : state === 'running' ? agents[agent] + ' 正在处理…' : states[state]}</div>}
        </div>
      </div>
    </div>
    <div className="compose-area" data-hold-size={holdComposerSize || undefined}>
      {historyError && <div className="draft-error" role="alert">{historyError}<button className="btn small" onClick={retryHistory}>重新加载消息</button></div>}
      {cleaned && <p role="status">工作树已清理。可以查看此会话的历史记录。</p>}
      {session.offline && <div className="chat-notice notice" role="status">离线 · 上次状态为{states[state]}。{session.requests.length > 0 && '重连后可处理请求。'}{session.offline}</div>}
      {session.requests.map(q => <AgentQuestion key={q.key + q.title + q.details} q={q} id={id} turn={session.turn || ''} unavailable={unavailable} report={setError} onAnswered={onAnswered}/>)}
      {(!nearBottom || latestQuestion) && <div className="feed-actions">
        {!nearBottom && <button className="btn small" onClick={showLatest}><ArrowDown/> 最新消息</button>}
        {latestQuestion && <button className="btn small question-link" onClick={() =>
          jumpTo(latestQuestion, Number(latestQuestion.slice('question-'.length)))}>
          {earlierQuestions.has(latestQuestion) ? '查看旧提问 · 可能已解决' : '查看待回答的提问'}</button>}
      </div>}
      {!!session.queue?.length && <button className="btn small queue-open" onClick={()=>setQueueView(true)}>待发送 {session.queue.length} 条{session.queuePaused?' · 已暂停':''} · {queueStatus(session).label}</button>}
      {session.pending && !switchingModel && <div className="chat-notice notice" role="status">正在核对操作回执…</div>}
      {needsCheck && !active && <label className="terminal-check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>已检查远端任务，本轮仅从 Maestro 发送消息</label>}
      <ErrorLine>{error}</ErrorLine>
      <ErrorLine>{attachmentError}</ErrorLine>
      {!cleaned && !compact && modelPicker}
      {draftError && <div className="draft-error" role="alert">{draftError}<button className="btn small" onClick={retry}>{savedDraft ? '重试保存' : '重新读取'}</button></div>}
      {!cleaned && <div className="composer">
        <QuoteLinks open={openSession} text={draft.text} sources={quoteSources} jump={jumpTo}/>
        {draft.images.length > 0 && <div className="attachments">{draft.images.map(img =>
          <div key={img.key}>{savedImages.includes(img)
            ? <PreviewImage thumbnail="draft-image" src={`data:${img.mime};base64,${img.data}`} name={img.name}/>
            : <span className="attachment-pending" role="status">{draftError ? '待保存' : '保存中…'}</span>}
            <button className="remove" title="移除图片" aria-label={'移除 ' + img.name} onClick={() => change(old => ({ ...old, images: old.images.filter(i => i.key !== img.key) }))}><X size={12}/></button></div>)}</div>}
        {draft.files.length > 0 && <ul className="uploaded-files" aria-label="已上传的文件">{draft.files.map(path =>
          <li key={path}><code>{path}</code><button type="button" className="icon" title="从草稿移除" aria-label={'从草稿移除 ' + path}
            onClick={() => change(old => ({ ...old, files: old.files.filter(file => file !== path) }))}><X size={14}/></button></li>)}</ul>}
        <CommandInput modifierRequired={modifierRequired} input={input} text={draft.text} session={session} project={project} active={active}
          recalling={recalling} onRecall={recallPrompt}
          readOnly={!savedDraft} hasAttachments={hasAttachments} canSubmit={readyToSend || modelCommand || (active && !modeCommand && !unavailable && !!savedDraft)}
          onText={text => { setHistoryPosition(null); change(old => ({ ...old, text })); }} onPaste={paste} onSubmit={()=>send(queueOnEnter)}/>
        <div className="composer-tools">
          <input className="sr-only" type="file" accept={IMAGE_TYPES.join(',')} multiple ref={files} tabIndex={-1} onChange={e => {
            const selected = Array.from(e.target.files ?? []);
            e.target.value = '';
            if (!locked.current && selected.length) { setError(''); void addImages(selected); }
          }}/>
          <button type="button" className="attach" aria-label="添加图片" disabled={!savedDraft || uploading || sending || draft.images.length >= MAX_IMAGES}
            title={`可多选或分次添加，每条消息最多 ${MAX_IMAGES} 张图片`} onClick={() => files.current?.click()}><ImagePlus size={17}/>
            <span>{preparing === 'images' ? '读取中…' : draft.images.length ? `添加图片（${draft.images.length}/${MAX_IMAGES}）` : '添加图片（可多选）'}</span></button>
          <button type="button" className="attach" aria-label="上传文件" disabled={!savedDraft || uploading || sending || unavailable} onClick={uploadFiles}
            title={'上传到 ' + project.cwd + '/.maestro-uploads，发送时附上文件路径'}><FileUp size={17}/><span>{preparing === 'files' ? '上传中…' : '上传文件'}</span></button>
          <span id="send-hint" className="send-hint" role="status">{hint || <>{sendKey} 发送<span> · {modifierRequired ? 'Enter' : 'Shift + Enter'} 换行</span></>}</span>
          {active && !clearCommand && !modeCommand && <button className={pendingSwitch ? 'btn primary small' : 'btn small'} disabled={!savedDraft || unavailable || sending || uploading || (!draft.text.trim() && !hasAttachments) || modelCommand} onClick={()=>send(true)}>下一轮发送</button>}
          {active && <button className="send stop" disabled={!canStop} aria-label="停止生成" aria-keyshortcuts="Escape" title="停止生成（Esc 打开确认框）" onClick={() => stop(session.turn)}><Square size={14} fill="currentColor"/></button>}
          {(!active || canSteer || liveCommand || clearCommand) && <button className={liveCommand || canSteer ? (queueOnEnter ? 'btn small' : 'btn primary small') : 'send'} aria-label={clearCommand ? '重置当前上下文' : liveCommand ? '执行会话命令' : canSteer ? '追加消息' : '发送消息'} title={clearCommand ? '重置当前上下文' : liveCommand ? '执行会话命令' : canSteer ? '追加到当前轮次' : '发送消息'} disabled={(!readyToSend && !modelCommand) || (!draft.text.trim() && !hasAttachments)} onClick={()=>send()}>{liveCommand ? '执行命令' : canSteer && !clearCommand ? '追加本轮' : <ArrowUp size={19}/>}</button>}
        </div>
      </div>}
      {switchingModel ? <div className="selected-model" role="status">正在等待 Codex 确认本轮模型设置…</div> :
        pendingSwitch && <div className="selected-model" role="status">下一轮模型 <code title={modelLabel}>{modelLabel}</code></div>}
      {compact
        ? <details className="session-details"><summary>会话详情{speed && <span role="status"> · {speed}</span>}</summary>{details}</details>
        : details}
    </div>
    {canStop && stopTurn === session.turn && <Dialog title="停止当前轮次？" close={() => setStopTurn(null)}>
      <p>停止「{session.title}」的本轮任务？</p>
      <div className="form-actions end"><button className="btn" autoFocus onClick={() => setStopTurn(null)}>继续运行（Esc）</button>
        <button className="btn danger" onClick={() => stop(stopTurn)}>停止本轮</button></div>
    </Dialog>}
    {share && <CrossAgentQuote session={session} sessions={sessions} selection={share} open={openSession} close={() => setShare(undefined)}/>}
    {handoff && <Handoff session={session} cwd={project.cwd} open={openSession} close={()=>setHandoff(false)}/>}
    {browser&&<BrowserPreview close={()=>browse(false)} append={appendToDraft}/>}
    {review && <ReviewPanel fixMerge={fixMerge} contextStart={contextStart} open={openSession} reviewer={agents[agent === 'codex' ? 'agy' : 'codex']} id={id} projectId={project.id} cwd={project.cwd} close={()=>setReview(false)} attach={appendToDraft}/>}
    {queueView && <QueuePanel locate={anchor => jumpTo(anchor, 0)} session={session} canSteer={canSteer} close={()=>setQueueView(false)}/>}
    {compact && showModels && <Dialog title="选择模型" close={closeModels}>{modelPicker}<ErrorLine>{error}</ErrorLine></Dialog>}
  </div>
  {terminal.visible && <TerminalDock id={id} report={setError}/>}
  </div>;
}
