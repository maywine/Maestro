import type { DatabaseSync } from 'node:sqlite';
import type { Message } from './types.ts';

export const pageSize = 100;
export const maxMessages = 3 * pageSize;
export type PageAction = 'latest' | 'older' | 'newer' | 'follow' | 'refresh' | { around: number };
export interface MessageWindow {
  first: number;
  last: number;
  hasOlder: boolean;
  hasNewer: boolean;
  revision: number;
}

export function messageRange(db: DatabaseSync, id: string, action: PageAction, current?: MessageWindow) {
  const end = Number.MAX_SAFE_INTEGER;
  function range(first: number, last: number, descending: boolean, limit: number) {
    const rows = db.prepare(`SELECT id FROM messages WHERE sessionId=? AND id BETWEEN ? AND ?
      ORDER BY id ${descending ? 'DESC' : 'ASC'} LIMIT ?`).all(id, first, last, limit);
    if (descending) rows.reverse();
    return rows.map(row => Number(row.id));
  }

  if (typeof action === 'object' && db.prepare('SELECT 1 FROM messages WHERE sessionId=? AND id=?').get(id, action.around)) {
    const first = range(0, action.around, true, pageSize / 2 + 1)[0];
    return range(first, end, false, pageSize);
  }
  if (!current?.first || action === 'latest' || typeof action === 'object') return range(0, end, true, pageSize);
  const { first, last, hasNewer } = current;
  if (action === 'older') {
    const start = range(0, first - 1, true, pageSize)[0] ?? first;
    return range(start, last, false, maxMessages);
  }
  if (action === 'newer') {
    const stop = range(last + 1, end, false, pageSize).at(-1) ?? last;
    return range(first, stop, true, maxMessages);
  }
  return range(first, hasNewer ? last : end, action === 'follow', maxMessages);
}

export function retryAfterScroll(action: PageAction, current: MessageWindow | undefined, next: MessageWindow, following: boolean) {
  if (following && next.hasNewer && (action === 'older' || action === 'refresh')) return 'latest';
  if (!following && action === 'follow' && current && next.first > current.first) return 'refresh';
}

export function mergeMessages(previous: Message[], changes: Message[], window: MessageWindow) {
  const retained = previous.filter(m => m.id >= window.first && m.id <= window.last);
  if (!changes.length && retained.length === previous.length) return previous;
  const messages = new Map(retained.map(m => [m.id, m]));
  for (const m of changes) messages.set(m.id, m);
  return [...messages.values()].sort((a, b) => a.id - b.id);
}
