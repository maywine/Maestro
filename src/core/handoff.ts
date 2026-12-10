import { readAnswers, questionItemKey } from './questions.ts';
import type { Message, Session } from './types.ts';

export function handoffText(session: Session, messages: Message[]) {
  const first = messages.find((message) => message.kind === 'user');
  const recent = messages
    .filter((message) => message !== first && ['assistant', 'user'].includes(message.kind))
    .slice(-6);
  const paths = new Set(messages.flatMap((message) => message.fileChanges?.map((file) => file.path) || []));
  const tools = messages
    .filter((message) => ['error', 'tool'].includes(message.kind) && !message.fileChanges)
    .slice(-4);
  const answered = new Set(
    messages.flatMap((m) => (m.kind === 'user' ? readAnswers(m.body).map((a) => a.questionItemId) : [])),
  );
  const pending = messages.filter(m => !m.questionsClosed).flatMap((m) =>
    (m.questions || []).filter((_, i) => !answered.has(questionItemKey(m.itemId, i))).map((q) => q.title),
  );
  pending.push(...session.requests.map((q) => [q.title, q.details].filter(Boolean).join(' · ')));
  const excerpt = (body: string, limit: number) =>
    body.length <= limit ? body : body.slice(0, limit / 2) + '\n…\n' + body.slice(-limit / 2);
  const section = (name: string, rows: string[]) => (rows.length ? [name, ...rows].join('\n') : '');
  return [
    '接续任务 · ' + session.title,
    section('原始目标', first ? [excerpt(first.body || '见原会话的附件', 2200)] : []),
    section(
      '最近对话',
      recent.map((m) => (m.kind === 'user' ? '用户：' : 'Agent：') + excerpt(m.body, 1000)),
    ),
    section(
      '涉及文件',
      [...paths].slice(-30).map((path) => excerpt(path, 300)),
    ),
    section(
      '最近工具结果和错误',
      tools.map((m) => [m.label, excerpt(m.body, 800)].filter(Boolean).join('\n')),
    ),
    section(
      '原会话待处理',
      [...new Set(pending)].slice(-8).map((text) => excerpt(text, 400)),
    ),
    '下一步\n',
  ]
    .filter(Boolean)
    .join('\n\n');
}
