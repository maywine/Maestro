import { useEffect, useMemo, useState } from 'react';
import type { Message, Session } from '../core/types.ts';
import { messageReference, quotedReferences } from './messageQuote.ts';
import { api } from './shared.tsx';

export type QuoteSource = Pick<Message, 'id' | 'time' | 'kind' | 'body'> & { sessionId?: string; title?: string };

export function useQuoteSources(id: string, messages: Message[], draft: string, sessions: Session[]) {
  const [older, setOlder] = useState<QuoteSource[]>([]);
  const loaded = useMemo(() => new Map(messages.filter(m => ['assistant', 'tool', 'error'].includes(m.kind))
    .map(m => [messageReference(m), m])), [messages]);
  const sent = useMemo(() => messages.flatMap(m => m.kind === 'user' ? quotedReferences(m.body) : []), [messages]);
  const missing = [...new Set([...sent, ...quotedReferences(draft)].filter(reference => !loaded.has(reference)))].join(',');
  useEffect(() => {
    if (!missing) return;
    let live = true;
    const grouped = Map.groupBy(missing.split(','), ref => ref.split('@')[1] || id);
    Promise.all(Array.from(grouped, async ([source, refs]) => {
      const keys = refs.map(ref => parseInt(ref.split('-')[0], 36)).filter(Number.isSafeInteger);
      const rows = await api.quoteSources(id, keys, source);
      return rows.map(row => source === id ? row : { ...row, sessionId: source });
    })).then(groups => {
      if (live) setOlder(groups.flat());
    }).catch(() => { if (live) setOlder([]); });
    return () => { live = false; };
  }, [id, missing]);
  return useMemo(() => {
    const sources = new Map<string, QuoteSource>(loaded);
    if (missing) for (const m of older) {
      const source = sessions.find(s => s.id === m.sessionId);
      if (m.sessionId && !source) continue;
      const reference = messageReference(m) + (source ? '@' + source.id : '');
      if (!sources.has(reference)) sources.set(reference, source ? {...m, title:source.title} : m);
    }
    return sources;
  }, [loaded, missing, older, sessions]);
}
