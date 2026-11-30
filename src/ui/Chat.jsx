import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import { ModelPicker, useModelCatalog } from './ModelPicker.jsx';
import remarkGfm from 'remark-gfm';
import { ArrowDown, ArrowUp, Check, ChevronRight, CircleAlert, Copy, Cpu, Folder, GitBranch, ImagePlus, LoaderCircle, MessageSquareText, PencilLine, ShieldQuestion, Square, SquareTerminal, X } from 'lucide-react';
import { AgentIcon, agents, api, ErrorLine, explain, sessionStatus, states, useHistory } from './shared.jsx';
import { emptyDraft, useSessionDraft } from './sessionDraft.js';

const time = stamp => new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(stamp);
const markdownParts = {
  a: ({ children, href }) => /^https?:\/\//i.test(href || '') ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span>{children}</span>,
  img: ({ alt }) => <span>{alt || '图片'}</span>,
};
function CopyText({ text }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef();
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1400);
    } catch { setCopied(false); }
  }
  return <button className="icon copy" aria-label={copied ? '已复制' : '复制回复'} title={copied ? '已复制' : '复制回复'} onClick={copy}>{copied ? <Check/> : <Copy/>}</button>;
}
function SavedImage({ image }) {
  const [url, setUrl] = useState('');
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    api.image(image.id).then(src => { if (current) setUrl(src); }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [image.id]);
  return url ? <img className="sent-image" src={url} alt={image.name} loading="lazy"/> : <span>{error ? '图片读取失败' : '正在载入图片…'}</span>;
}
const Message = memo(function Message({ m, agent }) {
  if (m.kind === 'tool') return <details className="tool-entry"><summary><SquareTerminal size={15}/><strong>{m.label}</strong><ChevronRight className="disclosure" size={15}/></summary><pre>{m.body || m.label}</pre></details>;
  if (m.kind === 'notice' || m.kind === 'error') return <div role={m.kind === 'error' ? 'alert' : 'status'} className={'chat-notice ' + m.kind}><CircleAlert size={16}/><span>{m.body}</span></div>;
  const user = m.kind === 'user';
  return <article className={'message ' + (user ? 'user-message' : 'ai-message')}>
    <div className="message-by">{!user && <span className={'agent-mark mini ' + agent}><AgentIcon size={14} agent={agent}/></span>}
      <b>{user ? '你' : agents[agent]}</b><time>{time(m.time)}</time>{!user && <CopyText text={m.body}/>}</div>
    <div className={user ? 'bubble' : 'answer'}>
      {m.images?.length > 0 && <div className="image-row">{m.images.map(i => <SavedImage key={i.id} image={i}/>)}</div>}
      {user ? m.body && <div className="plain">{m.body}</div> : <Markdown remarkPlugins={[remarkGfm]} components={markdownParts} skipHtml>{m.body}</Markdown>}
    </div>
  </article>;
});

function AgentQuestion({ q, id, unavailable, report }) {
  const [text, setText] = useState('');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  async function answer(value) {
    if (busy || unavailable) return;
    setBusy(true);
    try { await api.answer({ id, key: q.key, answer: value }); }
    catch (err) { report(explain(err)); }
    finally { setBusy(false); }
  }
  return <section className="agent-question" aria-label="Agent 请求">
    <strong><ShieldQuestion size={16}/>{q.title}</strong>
    {q.details && <pre>{q.details}</pre>}
    {q.picker ? <form onSubmit={e => { e.preventDefault(); if (selected) answer(selected); }}>
      <select aria-label={q.title} value={selected} disabled={busy || unavailable} onChange={e => setSelected(e.target.value)}>
        <option value="" disabled>请选择…</option>{q.options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
      <button className="btn small" disabled={!selected || busy || unavailable}>选择</button>
    </form> : <div className="options">{(q.options || []).map(o => <button className="btn small" key={o.id} disabled={busy || unavailable} onClick={() => answer(o.id)}>{o.label}</button>)}</div>}
    {q.picker && selected && <p className="choice-description">{q.options.find(o => o.id === selected)?.description}</p>}
    {q.freeText && <form onSubmit={e => { e.preventDefault(); answer(text); }}><input aria-label="填写回答" value={text} onChange={e => setText(e.target.value)}/><button className="btn small" disabled={!text.trim() || busy || unavailable}>回答</button></form>}
  </section>;
}

const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

function CodexFooter({ session, project }) {
  const { model, effort, cwd = project.cwd, branch, context, weekly, version } = session.codexStatus || {};
  const hasStatus = !!session.codexStatus;
  const canRead = !!session.nativeId && !hasStatus && !session.offline && ['idle', 'unknown'].includes(session.state);
  useEffect(() => {
    if (canRead) api.readCodexStatus(session.id).catch(() => {});
  }, [session.id, canRead]);
  const directory = cwd.split('/').filter(Boolean).at(-1) || cwd;
  const reset = weekly?.resetsAt && new Date(weekly.resetsAt * 1000);
  return <footer className="codex-footer" aria-label="Codex 会话状态">
    {model && <span className="codex-model" title={effort ? `模型 ${model} · 思考强度 ${effort}` : `模型 ${model}`}><Cpu size={13}/><code>{model}{effort && ' · ' + effort}</code></span>}
    <span title={'工作目录 ' + cwd}><Folder size={13}/><code>{directory}</code></span>
    {branch && <span title={'Git 分支 ' + branch}><GitBranch size={13}/><code>{branch}</code></span>}
    {context && <span title={'上下文已用 ' + context.tokens.toLocaleString() + (context.window ? ' / ' + context.window.toLocaleString() : '') + ' tokens'}>
      上下文 {compactTokens.format(context.tokens)}{context.window ? ' / ' + compactTokens.format(context.window) : ''}</span>}
    {weekly && <span title={'账号周额度，上次报告的剩余比例' + (reset ? '。重置时间 ' + reset.toLocaleString() : '')}>周额度剩余 {weekly.remaining}%</span>}
    {version && <span title="开发机上的 Codex CLI 版本">Codex {version}</span>}
  </footer>;
}

async function readImage(file) {
  if (!allowed.includes(file.type) || file.size > 8 * 1024 * 1024) throw new Error('请选择 8 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。');
  const src = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('无法读取图片。'));
    reader.readAsDataURL(file);
  });
  const decoded = new Image();
  decoded.src = src;
  try { await decoded.decode(); } catch { throw new Error('图片内容无效，请重新粘贴或选择文件。'); }
  return { key: crypto.randomUUID(), name: file.name || '粘贴的图片', mime: file.type, data: src.split(',')[1], size: file.size };
}

export function Chat({ session, project, rename, compact }) {
  const { id, agent, state } = session;
  const [messages, historyError] = useHistory(id);
  const { draft: savedDraft, savedImages, change, error: draftError, retry } = useSessionDraft(id);
  const draft = savedDraft ?? emptyDraft;
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [nearBottom, setNearBottom] = useState(true);
  const scroll = useRef(null), stick = useRef(true), input = useRef(null), files = useRef(null);
  const locked = useRef(false), reading = useRef(false), mounted = useRef(true);
  const active = ['connecting','running','waiting','stopping','recovering'].includes(state);
  const needsCheck = session.imported || state === 'unknown';
  const [confirmed, setConfirmed] = useState(false);
  const unavailable = !!session.offline || session.pending;
  const canSend = !unavailable && (!needsCheck || confirmed);
  const catalog = useModelCatalog(id, project[agent + 'Bin'], project.target, project.cwd);
  const [localSelection, setLocalSelection] = useState(null);
  const selectedSession = localSelection ? { ...session, ...localSelection } : session;
  useEffect(() => {
    if (localSelection && localSelection.model === session.model && localSelection.effort === (session.effort ?? ''))
      setLocalSelection(null);
  }, [localSelection, session.model, session.effort]);
  const modelRef = useRef(null);
  const modelCommand = /^\/model(?:\s|$)/u.test(draft.text.trim());
  const showModels = draft.text.trim() === '/model' && !draft.images.length;
  const readyToSend = !!savedDraft && canSend && !active && !sending && !uploading;
  let hint = '';
  if (!savedDraft) hint = draftError ? '请先恢复草稿' : '正在读取草稿…';
  else if (session.offline) hint = '离线，可编辑草稿';
  else if (session.pending || sending) hint = '正在等待操作回执';
  else if (state === 'waiting') hint = '请先处理上方请求，可编辑草稿';
  else if (active) hint = '本轮结束后可发送，当前可编辑草稿';
  else if (!canSend) hint = '请先确认远端任务状态';
  else if (uploading) hint = '正在读取图片…';
  useEffect(() => {
    mounted.current = true;
    input.current?.focus();
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    if (stick.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, state]);
  function track() {
    const el = scroll.current;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setNearBottom(stick.current);
  }
  async function addFiles(list) {
    if (!savedDraft || reading.current) return;
    reading.current = true; setUploading(true); setError('');
    try {
      const batch = Array.from(list);
      if (draft.images.length + batch.length > 4) throw new Error('每条消息最多添加 4 张图片。');
      if ([...draft.images, ...batch].reduce((n, f) => n + f.size, 0) > 16 * 1024 * 1024) throw new Error('图片总大小最多 16 MB。');
      const images = await Promise.all(batch.map(readImage));
      change(old => ({ ...old, images: [...old.images, ...images] }));
    } catch (e) { if (mounted.current) setError(explain(e)); }
    finally { reading.current = false; if (mounted.current) setUploading(false); }
  }
  function paste(e) {
    const imgs = Array.from(e.clipboardData.items).filter(x => x.kind === 'file' && x.type.startsWith('image/')).map(x => x.getAsFile()).filter(Boolean);
    if (!imgs.length) return;
    e.preventDefault();
    const pasted = e.clipboardData.getData('text/plain');
    if (pasted) {
      const start = e.target.selectionStart, end = e.target.selectionEnd;
      change(old => ({ ...old, text: old.text.slice(0, start) + pasted + old.text.slice(end) }));
    }
    addFiles(imgs);
  }
  function closeModels() {
    change(old => ({ ...old, text: '' }));
    input.current?.focus();
  }
  async function selectModel(model, effort) {
    const sent = draft;
    try {
      await api.selectModel({ id, model, effort });
      if (mounted.current) {
        setLocalSelection({ model, effort });
        setError('');
        change(old => old === sent ? { ...old, text: '' } : old);
        input.current?.focus();
      }
    } catch (err) { if (mounted.current) setError(explain(err)); }
  }
  async function send() {
    if (modelCommand) {
      if (draft.images.length) { setError('请先移除图片，再选择模型。'); return; }
      if (showModels) { modelRef.current?.focus(); return; }
      const [, model, effort = '', ...extra] = draft.text.trim().split(/\s+/u);
      if (extra.length) { setError('用法为 /model 模型ID [推理等级]。'); return; }
      await selectModel(model, effort);
      return;
    }
    if (locked.current || reading.current || !readyToSend || (!draft.text.trim() && !draft.images.length)) return;
    locked.current = true; setSending(true); setError('');
    const sent = draft;
    try {
      await api.send({ id, confirmed, text: sent.text, images: sent.images.map(({ name, mime, data }) => ({ name, mime, data })) });
      setConfirmed(false);
      change(old => old === sent ? emptyDraft : old);
      stick.current = true;
    } catch (err) { if (mounted.current) setError(explain(err)); }
    finally { locked.current = false; if (mounted.current) { setSending(false); input.current?.focus(); } }
  }
  async function stop() {
    try { await api.stop(id); } catch (e) { setError(explain(e)); }
  }
  const details = <>
    {agent === 'codex' && <CodexFooter session={session} project={project}/>}
    {session.model && (session.model !== session.codexStatus?.model || (session.effort && session.effort !== session.codexStatus?.effort)) &&
      <div className="native-id">已选模型 <code>{[session.model, session.effort].filter(Boolean).join(' · ')}</code></div>}
    {session.nativeId && <div className="native-id" title={session.nativeId}><MessageSquareText size={11}/> 原生会话 <code>{session.nativeId}</code></div>}
  </>;
  return <div className="chat">
    <header className="chat-head">
      <div className={'agent-mark big ' + agent}><AgentIcon agent={agent} size={22}/></div>
      <div className="chat-heading"><h1>{session.title}</h1><span>{agents[agent]} <i>·</i> <code title={project.cwd}>{agent === 'codex' ? project.name : project.cwd}</code></span></div>
      <button className="icon" title="重命名会话" aria-label="重命名会话" onClick={rename}><PencilLine size={16}/></button>
      <span role="status" className={'state ' + (session.offline ? 'offline' : state)}><i/>{sessionStatus(session)}</span>
    </header>
    <div className="feed" ref={scroll} onScroll={track}>
      <div className="feed-content">
        {!messages.length && !active && !historyError && <div className="empty-chat">
          <span className={'agent-mark hero ' + agent}><AgentIcon agent={agent} size={30}/></span>
          <h2>向 {agents[agent]} 发送消息</h2><p>当前项目 <strong>{project.name}</strong> · 支持文字和截图</p>
        </div>}
        {messages.map(m => <Message m={m} agent={agent} key={m.id}/>)}
        <ErrorLine>{historyError}</ErrorLine>
        {active && !session.offline && <div className="live-state" role="status">{state === 'waiting' ? <ShieldQuestion size={14}/> : <LoaderCircle className="spin" size={14}/>}
          {state === 'connecting' ? '正在连接远端会话…' : state === 'running' ? agents[agent] + ' 正在处理…' : states[state]}</div>}
      </div>
    </div>
    <div className="compose-area">
      {!nearBottom && <button className="jump btn small" onClick={() => { scroll.current.scrollTop = scroll.current.scrollHeight; }}><ArrowDown/> 最新消息</button>}
      {session.offline && <div className="chat-notice notice" role="status">离线 · 上次状态为{states[state]}。{session.requests.length > 0 && '重连后可处理请求。'}{session.offline}</div>}
      {session.requests.map(q => <AgentQuestion key={q.key + q.title + q.details} q={q} id={id} unavailable={unavailable} report={setError}/>)}
      {session.pending && <div className="chat-notice notice" role="status">正在核对操作回执…</div>}
      {needsCheck && !active && <label className="terminal-check"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>已检查远端任务，本轮仅从 Maestro 发送消息</label>}
      <ErrorLine>{error}</ErrorLine>
      {showModels && <ModelPicker catalog={catalog} session={selectedSession} onSave={selectModel} onCancel={closeModels} modelRef={modelRef}/>}
      {draftError && <div className="draft-error" role="alert">{draftError}<button className="btn small" onClick={retry}>{savedDraft ? '重试保存' : '重新读取'}</button></div>}
      <div className="composer">
        {draft.images.length > 0 && <div className="attachments">{draft.images.map(img =>
          <div key={img.key}>{savedImages.includes(img)
            ? <img src={`data:${img.mime};base64,${img.data}`} alt={img.name}/>
            : <span className="attachment-pending" role="status">{draftError ? '待保存' : '保存中…'}</span>}
            <button className="remove" title="移除图片" aria-label={'移除 ' + img.name} onClick={() => change(old => ({ ...old, images: old.images.filter(i => i.key !== img.key) }))}><X size={12}/></button></div>)}</div>}
        <textarea ref={input} aria-label="消息" aria-describedby="send-hint" readOnly={!savedDraft} placeholder={'给 ' + agents[agent] + ' 发消息，或输入 / 查看命令…'} value={draft.text}
          onPaste={paste} onChange={e => change(old => ({ ...old, text: e.target.value }))}
          onKeyDown={e => { if ((readyToSend || modelCommand) && e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) { e.preventDefault(); send(); } }}/>
        <div className="composer-tools">
          <input className="sr-only" type="file" accept={allowed.join(',')} multiple ref={files} tabIndex={-1} onChange={e => { addFiles(e.target.files); e.target.value = ''; }}/>
          <button className="attach" disabled={!savedDraft || uploading} aria-label="添加图片" onClick={() => files.current.click()}><ImagePlus size={17}/><span>{uploading ? '读取中…' : '添加图片'}</span></button>
          <span id="send-hint" className="send-hint">{hint || <>Enter 发送<span> · Shift + Enter 换行</span></>}</span>
          {active ? <button className="send stop" disabled={unavailable || state === 'stopping' || state === 'recovering'} aria-label="停止生成" title="停止生成" onClick={stop}><Square size={14} fill="currentColor"/></button> :
            <button className="send" aria-label="发送消息" title="发送消息" disabled={(!readyToSend && !modelCommand) || (!draft.text.trim() && !draft.images.length)} onClick={send}><ArrowUp size={19}/></button>}
        </div>
      </div>
      {compact && (agent === 'codex' || session.model || session.nativeId)
        ? <details className="session-details"><summary>会话详情</summary>{details}</details>
        : details}
    </div>
  </div>;
}
