import type { ClipboardEventHandler, CSSProperties, KeyboardEvent, RefObject } from 'react';
import type { Agent, Command, Project, Session } from '../core/types.ts';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { sendsMessage } from './sendShortcut.ts';
import { agents, api, explain } from './shared.tsx';

type Suggestion = Command & {insert: string};
const common: Suggestion[] = [
  { name: 'model', description: '选择模型和推理等级', insert: '/model' },
  { name: 'skills', description: '选择技能或命令', insert: '/skills' },
  { name: 'skill', description: '按名称调用技能或命令', insert: '/skill ' },
  { name: 'compact', description: '压缩当前会话的上下文', insert: '/compact' },
  { name: 'clear', description: '重置 Agent 上下文，保留聊天记录', insert: '/clear' },
  { name: 'help', description: '查看命令帮助', insert: '/help' },
];
const controls: Suggestion[] = [
  { name: 'goal', description: '设置或查看目标，使用 pause、resume、edit、clear 管理目标', insert: '/goal' },
  { name: 'fast', description: '切换快速模式，或使用 on、off、status', insert: '/fast' },
];
const token = /^\/[\p{L}\p{N}_.:-]*$/u;
const skill = /^\/skills? ([\p{L}\p{N}_.:-]*)$/u;
const mention = /(?:^|[\s(（，,。；：、\p{Script=Han}])\$([\p{L}\p{N}_.:-]*)$/u;

function suggestions(agent: Agent, query: string, commands: Command[], active: boolean, choosingSkill: boolean) {
  const options = choosingSkill ? [] : common.filter(c => (!active || ['model', 'skill', 'skills'].includes(c.name)) &&
    (c.name !== 'compact' || agent === 'codex' || commands.some(cmd => cmd.name === 'compact')));
  if (!choosingSkill) options.push(...controls.filter(c => c.name === 'goal' || agent === 'codex'));
  const seen = new Set();
  for (const { name, description } of commands) {
    if (!name || seen.has(name)) continue;
    seen.add(name);
    if (agent === 'agy' && (name === 'goal' || (!choosingSkill && ['clear', 'compact'].includes(name)))) continue;
    const useSkill = active || choosingSkill || agent === 'codex' || common.some(c => c.name === name);
    options.push({ name, description, insert: (useSkill ? '/skill ' : '/') + name + ' ' });
  }
  return options.filter(c => c.name.toLowerCase().includes(query) || c.description?.toLowerCase().includes(query))
    .sort((a, b) => Number(b.name.toLowerCase().startsWith(query)) - Number(a.name.toLowerCase().startsWith(query)));
}

export function CommandInput({ modifierRequired, input, text, session, project, active, readOnly, hasAttachments, canSubmit, recalling, onRecall, onText, onPaste, onSubmit }: {
  modifierRequired: boolean;
  input: RefObject<HTMLTextAreaElement | null>; text: string; session: Session; project: Project;
  active: boolean; readOnly: boolean; hasAttachments: boolean; canSubmit: boolean;
  recalling: boolean; onRecall: (key: 'ArrowUp' | 'ArrowDown') => boolean;
  onText: (text: string) => void; onPaste: ClipboardEventHandler<HTMLTextAreaElement>; onSubmit: () => void;
}) {
  const listId = useId(), menu = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false), [atEnd, setAtEnd] = useState(true);
  const [dismissed, setDismissed] = useState<string | null>(null), [chosen, setChosen] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const [catalog, setCatalog] = useState<{commands: Command[]; scope?: string; loading?: boolean; error?: string}>({ commands: [] });
  const refreshed = useRef<string | null>(null);
  const [box, setBox] = useState<CSSProperties | null>(null);
  const empty = !text;
  useLayoutEffect(() => {
    if (empty) input.current?.style.removeProperty('height');
  }, [empty, input]);
  const { id, agent, offline } = session;
  const scope = JSON.stringify([id, project.target, project.cwd, project[`${agent}Bin`]]);
  const mentioned = agent === 'codex' ? mention.exec(text)?.[1] : undefined;
  const skillQuery = mentioned ?? skill.exec(text)?.[1];
  const choosingSkill = skillQuery !== undefined;
  const open = focused && atEnd && !readOnly && !recalling && !composing && text !== dismissed && text !== '/model' &&
    ((!hasAttachments && token.test(text)) || choosingSkill);
  const cachedOnly = active && agent === 'agy';
  const version = JSON.stringify([scope, session.turn, cachedOnly]);
  useEffect(() => {
    if (offline) refreshed.current = null;
    if (!open || (!offline && refreshed.current === version)) return;
    let current = true;
    async function load() {
      try {
        const cached = await api.cachedCommands(id);
        if (!current) return;
        setCatalog({ scope, commands: cached, loading: !offline && !cachedOnly, error: offline ? '离线，显示本机已保存的命令。' : '' });
        if (offline || cachedOnly) return;
        const commands = await api.refreshCommands(id);
        if (current) { refreshed.current = version; setCatalog({ scope, commands }); }
      } catch (error) {
        const message = explain(error).includes('未知的服务请求') ? '请更新开发机上的 Maestro 服务以读取远端命令。' : '远端命令未刷新。重新输入 / 可重试。';
        if (current) setCatalog(old => ({ scope, commands: old.scope === scope ? old.commands : [], error: message }));
      }
    }
    load();
    return () => { current = false; };
  }, [open, scope, version, id, offline, cachedOnly]);
  const options = open ? suggestions(agent, (skillQuery ?? text.slice(1)).toLowerCase(),
    catalog.scope === scope ? catalog.commands : [], active, choosingSkill) : [];
  const index = Math.max(0, options.findIndex(c => c.insert === chosen));
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      if (!input.current) return;
      const rect = input.current.getBoundingClientRect();
      setBox({ left: rect.left, width: rect.width, bottom: window.innerHeight - rect.top + 5, maxHeight: Math.max(40, Math.min(320, rect.top - 16)) });
    };
    place();
    const observer = new ResizeObserver(place);
    const area = input.current?.closest('.compose-area');
    if (area) observer.observe(area);
    window.addEventListener('resize', place);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); };
  }, [open, input]);
  useLayoutEffect(() => {
    menu.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [index, open]);
  function select(option: Suggestion) {
    const insert = mentioned !== undefined ? text.slice(0, text.length - mentioned.length) + option.name + ' ' :
      active && option.insert === '/skills' ? '/skill ' : option.insert;
    onText(insert);
    setChosen(null);
    setDismissed(insert === '/skill ' ? null : insert);
    input.current?.focus();
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (composing || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (open && event.key === 'Escape') { event.preventDefault(); setDismissed(text); return; }
    const unmodified = !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (open && options.length && unmodified) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
        setChosen(options[next].insert);
        return;
      }
      const exact = options.some(o => choosingSkill ? o.name === skillQuery : o.insert.trimEnd() === text);
      if (event.key === 'Tab' || (event.key === 'Enter' && (chosen || (mentioned === undefined && !exact)))) {
        event.preventDefault(); select(options[index]); return;
      }
    }
    if (!open && !readOnly && !hasAttachments && unmodified && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const field = event.currentTarget;
      const atHistoryEnd = recalling && field.selectionEnd === field.value.length;
      if (field.selectionStart === field.selectionEnd && (!text.trim() || atHistoryEnd) && onRecall(event.key)) {
        event.preventDefault();
        return;
      }
    }
    if (canSubmit && sendsMessage(event.nativeEvent, modifierRequired)) { event.preventDefault(); onSubmit(); }
  }
  return <><textarea ref={input} aria-label="消息" aria-describedby="send-hint" aria-autocomplete="list" aria-haspopup="listbox"
    aria-controls={open ? listId : undefined} aria-activedescendant={open && options.length ? listId + index : undefined}
    placeholder={'给 ' + agents[agent] + ' 发消息，或输入 / 查看命令…'} readOnly={readOnly} value={text}
    onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onSelect={e => {
      const el = e.currentTarget;
      setAtEnd(el.selectionStart === el.value.length && el.selectionEnd === el.value.length);
    }}
    onPaste={onPaste} onChange={e => {
      const el = e.currentTarget;
      setFocused(el === document.activeElement);
      setAtEnd(el.selectionStart === el.value.length && el.selectionEnd === el.value.length);
      setDismissed(null); setChosen(null); onText(el.value);
    }} onKeyDown={keyDown}/>
    {open && box && createPortal(<div className="command-menu" style={box}>
      <div ref={menu} role="listbox" id={listId} aria-label={choosingSkill ? '可用技能' : '可用命令'}>{options.map((c, i) => {
        const optionId = listId + i;
        const label = choosingSkill ? c.name : c.insert.trimEnd();
        return <button type="button" role="option" id={optionId} key={c.insert} tabIndex={-1}
          aria-selected={i === index} aria-label={label} aria-describedby={c.description ? optionId + '-description' : undefined}
          onMouseDown={e => e.preventDefault()} onClick={() => select(c)}>
          <code>{label}</code>
          {c.description && <span id={optionId + '-description'} title={c.description}>{c.description}</span>}
        </button>;
      })}</div>
      {catalog.scope === scope && catalog.error ? <small role="status">{catalog.error}</small> :
        catalog.loading || catalog.scope !== scope ? <small role="status">正在读取远端命令…</small> :
        cachedOnly && !catalog.commands.length ? <small role="status">可输入 /skill 技能名 任务，排到下一轮发送。</small> :
        !options.length && <small role="status">{choosingSkill ? '没有匹配的技能' : '没有匹配的命令'}</small>}
      {!!options.length && <small className="command-keys">↑ ↓ 选择 · Tab 补全 · Esc 收起</small>}
    </div>, document.body)}
  </>;
}
