import type { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { readAnswers } from './questions.ts';
import type { MessageKind, Question } from './types.ts';

export interface SearchOptions {
  text: string;
  kind?: MessageKind;
  before?: number;
  turn?: { from: number; direction: 'previous' | 'next' };
}

export interface SearchHit {
  id: number;
  kind: MessageKind;
  time: number;
  prefix: string;
  match: string;
  suffix: string;
}

export async function searchMessages(db: DatabaseSync, session: string, options: SearchOptions) {
  const { turn } = options;
  const text = turn ? '' : options.text.trim();
  if (text.length > 256) throw new Error('搜索文字最多 256 个字符。');
  const forward = turn?.direction === 'next';
  const kind = text ? options.kind : 'user';
  const pattern = text && new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  const query = db.prepare(`SELECT m.id,m.kind,m.label,m.time,m.body,q.data FROM messages m
    LEFT JOIN message_questions q ON q.messageId=m.id
    WHERE m.sessionId=? AND m.id${forward ? '>' : '<'}? ${kind ? 'AND m.kind=?' : ''}
    ORDER BY m.id ${forward ? 'ASC' : 'DESC'}`);
  const hits: SearchHit[] = [];
  let cursor = turn?.from ?? options.before ?? Number.MAX_SAFE_INTEGER;
  for (;;) {
    const start = performance.now();
    let more = false;
    for (const row of query.iterate(session, cursor, ...(kind ? [kind] : []))) {
      cursor = Number(row.id);
      const body = String(row.body);
      const answers = row.kind === 'user' ? readAnswers(body) : [];
      const questions: Question[] = row.data ? JSON.parse(String(row.data)) : [];
      const content = answers.length ? answers.map(a => a.question + '\n' + a.answer).join('\n\n') :
        [row.label, body, ...questions.flatMap(q => [q.title, ...(q.options ?? [])])].filter(Boolean).join('\n');
      const match = pattern && pattern.exec(content);
      if (text ? match : !answers.length) {
        if (hits.length === 40) return { hits, more: true };
        const index = match ? match.index : 0;
        const end = index + (match ? match[0].length : 0);
        hits.push({
          id: cursor, kind: row.kind as MessageKind, time: Number(row.time),
          prefix: (index > 30 ? '…' : '') + content.slice(Math.max(0, index - 30), index),
          match: match ? match[0] : '',
          suffix: content ? content.slice(end, end + 86) + (content.length > end + 86 ? '…' : '') : '图片消息',
        });
        if (turn) return { hits, more: false };
      }
      if (performance.now() - start >= 8) { more = true; break; }
    }
    if (!more) return { hits, more: false };
    await setImmediate();
  }
}
