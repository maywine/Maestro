import { useEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search } from 'lucide-react';
import type { MessageKind } from '../core/types.ts';
import type { SearchHit } from '../core/conversationSearch.ts';
import { messageReference } from './messageQuote.ts';
import { api, Dialog, ErrorLine, explain } from './shared.tsx';

const kinds: Record<MessageKind, string> = {
  user: '我的消息', assistant: 'Agent 回复', tool: '工具输出', error: '报错', notice: '通知',
};
const mac = navigator.platform.startsWith('Mac');
const turnKeys = mac ? '⌘ + Option + ' : 'Ctrl + Alt + ';

function Results({ id, text, kind, select, chooseFirst }: {
  id: string; text: string; kind?: MessageKind; select: (hit: SearchHit) => void; chooseFirst: RefObject<boolean>;
}) {
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [page, setPage] = useState<{before?: number}>({});
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const result = await api.searchHistory(id, { text, kind, ...page });
        if (!live) return;
        setHits(old => [...old, ...result.hits]);
        setMore(result.more);
      } catch (e) { if (live) setError(explain(e)); }
      finally { if (live) setLoading(false); }
    }, text && !page.before ? 160 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [id, text, kind, page]);
  useEffect(() => {
    if (!loading && chooseFirst.current) {
      chooseFirst.current = false;
      if (hits.length) select(hits[0]);
    }
  }, [loading, hits, select, chooseFirst]);
  useEffect(() => {
    if (!loading && page.before && !error)
      field.current?.querySelector<HTMLButtonElement>('[data-hit="' + page.before + '"] + button')?.focus();
  }, [loading, page, error]);
  return <div ref={field} className="conversation-results">
    <p role="status">{loading ? '正在查找…' : error ? '' : !hits.length ? (text ? '没有匹配消息' : '暂无提问') :
      (text ? '匹配消息' : '轮次目录') + ' · 已显示 ' + hits.length + ' 条，最新在前'}</p>
    {hits.map(hit => <button key={hit.id} data-hit={hit.id} onClick={() => select(hit)}>
      <span>{kinds[hit.kind]} · {new Date(hit.time).toLocaleString()}</span>
      <span>{hit.prefix}{hit.match && <mark>{hit.match}</mark>}{hit.suffix}</span>
    </button>)}
    <ErrorLine>{error}</ErrorLine>
    {(more || error) && <button className="btn small" disabled={loading} onClick={() => {
      setError(''); setLoading(true); setPage({before: hits.at(-1)?.id});
    }}>{error ? '重试' : '加载更早的结果'}</button>}
  </div>;
}

export function ConversationNavigator({ id, feed, jump }: {
  id: string; feed: RefObject<HTMLDivElement | null>; jump: (anchor: string, id: number, match?: string) => void;
}) {
  const chooseFirst = useRef(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<MessageKind | ''>('');
  const [notice, setNotice] = useState('');
  const cursor = useRef<number | undefined>(undefined);
  const generation = useRef(0);
  const field = useRef<HTMLInputElement>(null);
  const text = query.trim();
  function select(hit: SearchHit) {
    generation.current++;
    setOpen(false);
    setNotice('');
    chooseFirst.current = false;
    const ticket = generation.current;
    requestAnimationFrame(() => {
      if (ticket === generation.current) jump('message-' + messageReference(hit), hit.id, hit.match);
    });
  }
  async function turn(direction: 'previous' | 'next') {
    const list = feed.current;
    if (!list) return;
    const rect = list.getBoundingClientRect();
    const focused = document.activeElement?.closest<HTMLElement>('[data-message-id]');
    const visible = Array.from(list.querySelectorAll<HTMLElement>('[data-message-id]')).find(el =>
      el.getBoundingClientRect().bottom > rect.top);
    const current = focused && list.contains(focused) && focused.getBoundingClientRect().bottom > rect.top &&
      focused.getBoundingClientRect().top < rect.bottom ? focused : visible;
    const anchor = open && cursor.current ? cursor.current : Number(current?.dataset.messageId ?? 0);
    const from = direction === 'previous' && list.dataset.following ? Number.MAX_SAFE_INTEGER : anchor;
    const ticket = ++generation.current;
    try {
      const { hits } = await api.searchHistory(id, { text: '', turn: { from, direction } });
      if (ticket !== generation.current) return;
      if (hits.length) select(hits[0]);
      else setNotice(direction === 'previous' ? '没有更早的提问' : '没有后续提问');
    } catch (error) { if (ticket === generation.current) setNotice(explain(error)); }
  }
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 2600);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => () => { generation.current++; }, []);
  function show() {
    chooseFirst.current = false;
    cursor.current = Number(document.activeElement?.closest<HTMLElement>('[data-message-id]')?.dataset.messageId) || undefined;
    setOpen(true);
  }
  useEffect(() => {
    if (open) { field.current?.focus(); field.current?.select(); }
  }, [open]);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.shiftKey || !(mac ? e.metaKey : e.ctrlKey) ||
          document.querySelector('dialog[open], :popover-open, [role="dialog"][aria-modal="true"]')) return;
      if (!e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault(); show();
      } else if (e.altKey && ['BracketLeft','BracketRight'].includes(e.code)) {
        e.preventDefault(); void turn(e.code === 'BracketLeft' ? 'previous' : 'next');
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  return <>
    <button className="icon" aria-label="搜索会话和轮次导航" title={'搜索会话和轮次导航（' + (mac ? '⌘' : 'Ctrl') + ' + F）'}
      onMouseDown={e => e.preventDefault()} onClick={show}><Search size={17}/></button>
    {notice && <span className="copy-status" role="status">{notice}</span>}
    {open && <Dialog wide title="搜索会话和轮次导航" close={() => { generation.current++; setOpen(false); }}>
      <div className="conversation-search" onKeyDown={e => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.target === field.current) {
          e.preventDefault();
          const first = e.currentTarget.querySelector<HTMLButtonElement>('[data-hit]');
          if (first) first.click();
          else chooseFirst.current = true;
        }
      }}>
        <div className="conversation-controls">
          <input type="search" ref={field} aria-label="搜索当前会话" placeholder="搜索本机已同步的消息" maxLength={256}
            value={query} onChange={e => { chooseFirst.current = false; setQuery(e.target.value); }}/>
          <select aria-label="消息类型" disabled={!text} value={text ? kind : ''} onChange={e => { chooseFirst.current = false; setKind(e.target.value as MessageKind | ''); }}>
            <option value="">全部类型</option>
            {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </div>
        <div className="conversation-controls">
          <button className="btn small" onClick={() => turn('previous')}><ChevronUp/>上一条提问 <kbd>{turnKeys}[</kbd></button>
          <button className="btn small" onClick={() => turn('next')}><ChevronDown/>下一条提问 <kbd>{turnKeys}]</kbd></button>
        </div>
        {notice && <p role="status">{notice}</p>}
        <Results chooseFirst={chooseFirst} key={JSON.stringify([text,kind])} id={id} text={text} kind={kind || undefined} select={select}/>
      </div>
    </Dialog>}
  </>;
}
