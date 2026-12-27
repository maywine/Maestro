import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { Bookmark } from 'lucide-react';
import Markdown from 'react-markdown';
import type { TimelineEntry } from '../core/messagePage.ts';
import { messageReference } from './messageQuote.ts';
import { api, explain, messageTime } from './shared.tsx';

function readingPosition(feed: HTMLElement, entries: TimelineEntry[]) {
  if (feed.scrollHeight <= feed.clientHeight) {
    const focused = feed.querySelector<HTMLElement>('.user-message:focus');
    if (focused) return entries.findIndex(entry => entry.id === Number(focused.dataset.messageId));
  }
  const messages = feed.querySelectorAll<HTMLElement>('[data-message-id]');
  const top = feed.getBoundingClientRect().top + 36;
  let first = 0, last = messages.length - 1;
  while (first < last) {
    const middle = Math.floor((first + last) / 2);
    if (messages[middle].getBoundingClientRect().bottom < top) first = middle + 1;
    else last = middle;
  }
  const id = Number(messages[first]?.dataset.messageId);
  return entries.findLastIndex(entry => entry.id <= id);
}

export function ChatTimeline({ sessionId, entries, feed, following, jump, report }: {
  sessionId: string; entries: TimelineEntry[]; feed: RefObject<HTMLDivElement | null>; following: boolean;
  jump: (anchor: string, messageId: number) => void; report: (error: string) => void;
}) {
  const ticks = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const description = useId();
  const [reading, setReading] = useState(-1);
  const [preview, setPreview] = useState<number | null>(null);
  const current = following ? entries.length - 1 : reading;
  const selected = preview === null ? undefined : entries[preview];

  useLayoutEffect(() => {
    const element = feed.current;
    if (!element || following) return;
    const update = () => setReading(readingPosition(element, entries));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    observer.observe(element.firstElementChild!);
    element.addEventListener('scroll', update);
    element.addEventListener('focusin', update);
    return () => {
      observer.disconnect();
      element.removeEventListener('scroll', update);
      element.removeEventListener('focusin', update);
    };
  }, [feed, following, entries]);

  useLayoutEffect(() => {
    const list = ticks.current!;
    if (!list.matches(':hover, :focus-within')) list.children[current]?.scrollIntoView({ block: 'nearest' });
  }, [current, entries.length]);

  useLayoutEffect(() => {
    if (preview === null || !card.current) return;
    const list = ticks.current!, panel = card.current;
    const marker = list.children[preview] as HTMLElement;
    const nav = list.parentElement!;
    function place() {
      const center = list.offsetTop + marker.offsetTop + marker.offsetHeight / 2 - list.scrollTop;
      const top = Math.min(center - panel.offsetHeight / 2, nav.clientHeight - panel.offsetHeight);
      panel.style.top = Math.max(0, top) + 'px';
    }
    function close(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open], :popover-open')) return;
      event.preventDefault();
      if (panel.contains(document.activeElement)) marker.focus();
      setPreview(null);
    }
    place();
    const observer = new ResizeObserver(place);
    observer.observe(nav);
    observer.observe(panel);
    list.addEventListener('scroll', place);
    document.addEventListener('keydown', close);
    return () => {
      observer.disconnect();
      list.removeEventListener('scroll', place);
      document.removeEventListener('keydown', close);
    };
  }, [preview, entries.length]);

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = event.key === 'ArrowUp' ? index - 1 : event.key === 'ArrowDown' ? index + 1 :
      event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1 : undefined;
    if (next === undefined) return;
    event.preventDefault();
    const item = ticks.current!.children[next] as HTMLButtonElement | undefined;
    item?.focus();
  }

  function open(entry: TimelineEntry) {
    setPreview(null);
    jump('message-' + messageReference(entry), entry.id);
  }

  function previewDistance(index: number) {
    if (preview !== null && Math.abs(index - preview) <= 3) return Math.abs(index - preview);
  }

  async function toggle(entry: TimelineEntry) {
    try {
      await api.setMessageBookmark(sessionId, entry.id, !entry.bookmarked);
    } catch (error) { report(explain(error)); }
  }

  return <nav className="chat-timeline" aria-label="会话时间轴"
    onPointerLeave={event => {
      if (event.pointerType !== 'touch' && !event.currentTarget.querySelector(':focus-visible')) setPreview(null);
    }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setPreview(null); }}>
    <div className="timeline-ticks" ref={ticks}>
      {entries.map((entry, index) => <button key={entry.id} type="button"
        aria-label={`第 ${index + 1} 条${entry.bookmarked ? '，已加书签' : ''}，${entry.prompt}`}
        aria-describedby={preview === index ? description : undefined}
        aria-current={index === current ? 'location' : undefined}
        tabIndex={index === (preview ?? Math.max(0, current)) ? 0 : -1}
        data-distance={previewDistance(index)}
        data-bookmarked={entry.bookmarked || undefined}
        onMouseEnter={() => { if (preview !== null && !ticks.current?.matches(':focus-within')) setPreview(index); }}
        onMouseMove={() => setPreview(index)} onFocus={() => setPreview(index)}
        onKeyDown={event => navigate(event, index)} onClick={event => {
          if (event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === 'touch') setPreview(index);
          else open(entry);
        }}/>)}
    </div>
    {selected && <div className="timeline-card" ref={card}>
      <button type="button" className="timeline-excerpt" onClick={() => open(selected)} tabIndex={-1}>
        <strong>{selected.prompt}</strong>
        <span id={description}><Markdown allowedElements={['strong', 'em', 'code']} unwrapDisallowed skipHtml>
          {selected.reply || '暂无回复'}
        </Markdown></span>
        <time>{messageTime(selected.time)}</time>
      </button>
      <button type="button" className="timeline-bookmark" aria-label="书签" aria-pressed={selected.bookmarked}
        title={selected.bookmarked ? '移除书签' : '添加书签'} onClick={() => toggle(selected)}>
        <Bookmark size={14} fill={selected.bookmarked ? 'currentColor' : 'none'} aria-hidden="true"/>
      </button>
    </div>}
  </nav>;
}
