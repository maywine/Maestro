import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RequestTarget, Requests } from '../desktop/api.ts';
import type { Session } from '../core/types.ts';
import { mergeById, mergeMessages, retryAfterScroll, type PageAction } from '../core/messagePage.ts';
import { api, explain } from './shared.tsx';

type History = Awaited<ReturnType<Requests['historyPage']>>;
type Direction = 'older' | 'newer';

function highlight(element: HTMLElement, text: string, feed: HTMLElement) {
  const ranges: Range[] = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode() && ranges.length < 500) {
    const node = walker.currentNode;
    const value = node.textContent ?? '';
    for (let index = value.indexOf(text); index >= 0 && ranges.length < 500; index = value.indexOf(text, index + text.length)) {
      const range = new Range();
      range.setStart(node, index);
      range.setEnd(node, index + text.length);
      ranges.push(range);
    }
  }
  if (!ranges.length) return;
  CSS.highlights.set('search-match', new Highlight(...ranges));
  const pre = ranges[0].startContainer.parentElement?.closest('pre');
  if (pre) {
    const rect = ranges[0].getBoundingClientRect();
    const box = pre.getBoundingClientRect();
    pre.scrollTop += rect.top - box.top - pre.clientHeight / 2;
    pre.scrollLeft += rect.left - box.left - pre.clientWidth / 2;
  }
  const rect = ranges[0].getBoundingClientRect();
  feed.scrollTop += rect.top - feed.getBoundingClientRect().top - feed.clientHeight / 2;
}

export function useChatHistory({ id, requests }: Session, focus: RequestTarget | undefined, clearFocus: (target: RequestTarget) => void) {
  const [history, setHistory] = useState<History>();
  const [failure, setFailure] = useState<{ action: PageAction; error: string }>();
  const [loading, setLoading] = useState<Direction>();
  const [nearBottom, setNearBottom] = useState(true);
  const scroll = useRef<HTMLDivElement>(null), feedContent = useRef<HTMLDivElement>(null);
  const stick = useRef(true), pausedForQuestion = useRef(false), lastPinnedTop = useRef(0);
  const match = useRef('');
  const target = useRef(focus?.anchor);
  const position = useRef<{ element: Element; top: number } | null>(null);
  const load = useRef<(action: PageAction) => void>(() => {});

  function rememberPosition() {
    const feed = scroll.current;
    if (!feed) return;
    const top = feed.getBoundingClientRect().top;
    for (const element of feed.querySelectorAll('[data-message-id]')) {
      const rect = element.getBoundingClientRect();
      if (rect.bottom > top) {
        position.current = { element, top: rect.top };
        return;
      }
    }
  }

  useEffect(() => {
    let live = true, busy = false;
    let current: History | undefined;
    let queued: PageAction | undefined;
    async function read(action: PageAction) {
      const paging = action === 'older' || action === 'newer';
      if (busy) {
        if (!queued || action === 'latest' || typeof action === 'object' ||
            (paging && (queued === 'follow' || queued === 'refresh'))) queued = action;
        return;
      }
      busy = true;
      if (paging) setLoading(action);
      try {
        const page = await api.historyPage(id, action, current?.window);
        if (!live || queued === 'latest' || typeof queued === 'object') return;
        const retry = retryAfterScroll(action, current?.window, page.window, stick.current);
        if (retry) {
          queued ??= retry;
          return;
        }
        const messages = mergeMessages(current?.messages ?? [], page.messages, page.window);
        const timeline = mergeById(current?.timeline ?? [], page.timeline);
        current = { ...page, messages, timeline };
        if (paging && !stick.current) rememberPosition();
        setHistory(current);
        setFailure(undefined);
      } catch (cause) {
        if (live) setFailure({ action, error: explain(cause) });
      } finally {
        busy = false;
        if (live && paging) setLoading(undefined);
        if (live && queued) {
          const next = queued;
          queued = undefined;
          void read(next);
        }
      }
    }
    load.current = read;
    const off = api.onChange(change => {
      if (change.sessions.includes(id)) void read(stick.current ? 'follow' : 'refresh');
    });
    const question = target.current?.match(/^question-(\d+)$/u);
    const message = target.current?.match(/^message-([0-9a-z]+)-/u);
    const around = question ? Number(question[1]) : message ? parseInt(message[1], 36) : 0;
    void read(around ? { around } : 'latest');
    return () => { live = false; off(); CSS.highlights.delete('search-match'); };
  }, [id]);

  function scrollToBottom() {
    const feed = scroll.current;
    if (!feed) return;
    feed.scrollTop = feed.scrollHeight;
    lastPinnedTop.current = feed.scrollTop;
  }

  function pauseFollow(forQuestion: boolean) {
    pausedForQuestion.current = forQuestion;
    stick.current = false;
    setNearBottom(false);
  }

  function reveal(anchor: string) {
    const element = document.getElementById(anchor);
    if (!element) return false;
    const userMessage = !match.current && element.classList.contains('user-message');
    pauseFollow(!userMessage);
    for (let details = element.closest('details'); details; details = details.parentElement?.closest('details') ?? null)
      details.open = true;
    element.scrollIntoView({ block: userMessage ? 'start' : 'center' });
    element.focus({ preventScroll: true });
    const search = match.current;
    if (search) requestAnimationFrame(() => {
      if (scroll.current && element === document.activeElement) highlight(element, search, scroll.current);
    });
    match.current = '';
    target.current = undefined;
    if (focus) clearFocus(focus);
    return true;
  }

  useLayoutEffect(() => {
    if (!history) return;
    const saved = position.current;
    position.current = null;
    if (target.current && reveal(target.current)) return;
    if (stick.current && history.window.hasNewer && target.current) {
      target.current = undefined;
      if (focus) clearFocus(focus);
      load.current('latest');
      return;
    }
    if (stick.current && !history.window.hasNewer) scrollToBottom();
    else if (saved?.element.isConnected && scroll.current) {
      scroll.current.scrollTop += saved.element.getBoundingClientRect().top - saved.top;
    }
  }, [history, focus, requests]);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(() => {
      if (stick.current && !pausedForQuestion.current) scrollToBottom();
    });
    observer.observe(scroll.current!);
    observer.observe(feedContent.current!);
    return () => observer.disconnect();
  }, []);

  function jumpLatest() {
    CSS.highlights.delete('search-match');
    match.current = '';
    if (focus) clearFocus(focus);
    const shouldRead = history?.window.hasNewer || loading || target.current;
    target.current = undefined;
    pausedForQuestion.current = false;
    stick.current = true;
    if (shouldRead) load.current('latest');
    else scrollToBottom();
    setNearBottom(true);
  }

  function jumpTo(anchor: string, messageId: number, search = '') {
    CSS.highlights.delete('search-match');
    match.current = search;
    if ((!messageId || (!target.current && !loading)) && reveal(anchor)) return;
    target.current = anchor;
    load.current({ around: messageId });
  }

  function track() {
    const el = scroll.current;
    if (!el || !history || (stick.current && history.window.hasNewer)) return;
    const bottom = el.scrollHeight - el.clientHeight;
    const { hasNewer, hasOlder } = history.window;
    if (!pausedForQuestion.current) {
      const reference = stick.current ? Math.min(lastPinnedTop.current, bottom) : bottom;
      const near = !hasNewer && reference - el.scrollTop < 80;
      if (near && !stick.current) lastPinnedTop.current = bottom;
      stick.current = near;
      setNearBottom(near);
    }
    if (loading || failure || stick.current) return;
    if (hasOlder && el.scrollTop < 240) load.current('older');
    else if (hasNewer && bottom - el.scrollTop < 240) load.current('newer');
  }

  return {
    history, error: failure?.error, retryHistory: () => failure && load.current(failure.action),
    loading, nearBottom, pausedForQuestion, scroll, feedContent, track,
    jumpLatest, jumpTo, pauseQuestionFollow: () => pauseFollow(true), load: (direction: Direction) => load.current(direction),
  };
}
