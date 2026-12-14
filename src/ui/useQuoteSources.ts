import { useEffect, useMemo, useState } from 'react';
import type { Message } from '../core/types.ts';
import { messageReference, quotedReferences } from './messageQuote.ts';
import { api } from './shared.tsx';

export type QuoteSource = Pick<Message, 'id' | 'time' | 'kind' | 'body'>;

export function useQuoteSources(id: string, messages: Message[], draft: string) {
  const [older, setOlder] = useState<QuoteSource[]>([]);
  const loaded = useMemo(() => new Map(messages.filter(m => ['assistant', 'tool', 'error'].includes(m.kind))
    .map(m => [messageReference(m), m])), [messages]);
  const sent = useMemo(() => messages.flatMap(m => m.kind === 'user' ? quotedReferences(m.body) : []), [messages]);
  const missing = [...new Set([...sent, ...quotedReferences(draft)].filter(reference => !loaded.has(reference))
    .map(reference => parseInt(reference.split('-')[0], 36)).filter(Number.isSafeInteger))].join(',');
  useEffect(() => {
    if (!missing) return;
    let live = true;
    api.quoteSources(id, missing.split(',').map(Number)).then(sources => {
      if (live) setOlder(sources);
    }).catch(() => { if (live) setOlder([]); });
    return () => { live = false; };
  }, [id, missing]);
  return useMemo(() => {
    const sources = new Map<string, QuoteSource>(loaded);
    if (missing) for (const m of older) {
      const reference = messageReference(m);
      if (!sources.has(reference)) sources.set(reference, m);
    }
    return sources;
  }, [loaded, missing, older]);
}
