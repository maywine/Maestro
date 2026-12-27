import type { DatabaseSync } from 'node:sqlite';
import type { Message } from './types.ts';
import { readAnswers, start as answerStart } from './questions.ts';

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

export interface TimelineEntry {
  id: number;
  time: number;
  prompt: string;
  reply: string;
  bookmarked: boolean;
}

export function timelineChanges(db: DatabaseSync, sessionId: string, after?: number): TimelineEntry[] {
  const changed = after === undefined ? '' : `AND u.id IN (
    SELECT (SELECT MAX(p.id) FROM messages p WHERE p.sessionId=m.sessionId AND p.kind='user' AND p.id<=m.id)
    FROM messages m WHERE m.sessionId=? AND m.revision>? AND m.kind IN ('user','assistant','error')
  )`;
  const prompts = db.prepare(`SELECT u.id, u.time, b.messageId,
    CASE WHEN u.body GLOB '${answerStart}*' THEN u.body ELSE substr(u.body,1,120) END AS body
    FROM messages u LEFT JOIN message_bookmarks b ON b.messageId=u.id
    WHERE u.sessionId=? AND u.kind='user' ${changed} ORDER BY u.id`);
  const reply = db.prepare(`SELECT substr(body,1,240) AS body FROM messages
    WHERE sessionId=:sessionId AND kind IN ('assistant','error') AND id>:id AND body!=''
    AND id<COALESCE((SELECT MIN(id) FROM messages WHERE sessionId=:sessionId AND kind='user' AND id>:id),:end)
    ORDER BY id DESC LIMIT 1`);
  const rows = after === undefined ? prompts.all(sessionId) : prompts.all(sessionId, sessionId, after);
  return rows.map(row => {
    const id = Number(row.id), body = String(row.body);
    const answers = readAnswers(body);
    const text = answers.length ? answers.map(answer => answer.answer).join('、') : body;
    const prompt = text.length > 120 ? Array.from(text).slice(0, 120).join('') : text;
    const response = reply.get({ sessionId, id, end: Number.MAX_SAFE_INTEGER });
    return { id, time: Number(row.time), prompt: prompt.trim() || '图片消息', reply: String(response?.body ?? '').trim(), bookmarked: !!row.messageId };
  });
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
  return mergeById(retained, changes);
}

export function mergeById<T extends { id: number }>(previous: T[], changes: T[]) {
  if (!changes.length) return previous;
  const messages = new Map(previous.map(m => [m.id, m]));
  for (const m of changes) messages.set(m.id, m);
  return [...messages.values()].sort((a, b) => a.id - b.id);
}
