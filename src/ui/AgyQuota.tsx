import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { QuotaBucket, SessionState } from '../core/types.ts';
import { api, explain } from './shared.tsx';

const interval = 60_000;
const afterTurnInterval = 10_000;
const resetTime = new Intl.DateTimeFormat('zh-CN', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
type Reading = { buckets: QuotaBucket[]; time: number };
type View = { reading?: Reading; error?: string };
type Cache = { view: View; due: number; pending?: Promise<void> };
const caches = new Map<string, Cache>();

function subscribeNetwork(update: () => void) {
  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  return () => {
    window.removeEventListener('online', update);
    window.removeEventListener('offline', update);
  };
}
const networkOnline = () => navigator.onLine;

function cachedQuota(scope: string) {
  const existing = caches.get(scope);
  if (existing) return existing;
  let reading: Reading | undefined;
  try {
    const saved = JSON.parse(localStorage.getItem('maestro.agy-quota.' + scope) || 'null');
    if (saved && Number.isSafeInteger(saved.time) && saved.time <= Date.now() && Array.isArray(saved.buckets) &&
        saved.buckets.every((b: QuotaBucket) => b && typeof b.group === 'string' && typeof b.window === 'string' &&
          Number.isFinite(b.remaining) && (!b.resetsAt || Number.isFinite(Date.parse(b.resetsAt))))) reading = saved;
  } catch {}
  const cache: Cache = { view: { reading }, due: reading ? reading.time + interval : 0 };
  caches.set(scope, cache);
  return cache;
}

function refresh(cache: Cache, scope: string, id: string) {
  if (cache.pending) return cache.pending;
  if (Date.now() < cache.due) return;
  cache.pending = api.agyQuota(id).then(buckets => {
    const reading = { buckets, time: Date.now() };
    cache.view = { reading };
    try { localStorage.setItem('maestro.agy-quota.' + scope, JSON.stringify(reading)); } catch {}
  }).catch(err => {
    cache.view = { reading: cache.view.reading, error: explain(err) };
  }).finally(() => {
    cache.pending = undefined;
    cache.due = Date.now() + interval;
  });
  return cache.pending;
}

export function AgyQuota({ scope, id, offline, state }: {scope: string; id: string; offline: boolean; state: SessionState}) {
  const cache = cachedQuota(scope);
  const [view, setView] = useState(cache.view);
  const lastState = useRef(state);
  const online = useSyncExternalStore(subscribeNetwork, networkOnline) && !offline;
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current && cache.view.error) cache.due = 0;
    wasOnline.current = online;
    if (state === 'idle' && lastState.current !== 'idle' && cache.view.reading && !cache.view.error) {
      cache.due = Math.min(cache.due, cache.view.reading.time + afterTurnInterval);
    }
    lastState.current = state;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      clearTimeout(timer);
      if (!online || document.hidden) return;
      await refresh(cache, scope, id);
      if (!active) return;
      setView(cache.view);
      clearTimeout(timer);
      if (!document.hidden) timer = setTimeout(poll, Math.max(0, cache.due - Date.now()));
    }
    void poll();
    document.addEventListener('visibilitychange', poll);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [scope, cache, id, online, state]);

  const { reading, error } = view;
  return <>
    {reading?.buckets.map((bucket, index) => <span key={index} className="quota-bucket">
      <span>{bucket.group} · {bucket.window}剩余 {bucket.remaining}%</span>
      {bucket.resetsAt && <time dateTime={bucket.resetsAt} title={new Date(bucket.resetsAt).toLocaleString()}>
        {resetTime.format(new Date(bucket.resetsAt))} 重置
      </time>}
    </span>)}
    {reading && !reading.buckets.length && <span>当前账号未报告额度</span>}
    {reading && (!online || error) && <span title={error}>额度上次更新于 {new Date(reading.time).toLocaleString()}</span>}
    {!reading && <span role="status">{!online ? '离线，暂无额度记录' : error || '正在读取额度…'}</span>}
  </>;
}
