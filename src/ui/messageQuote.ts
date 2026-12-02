import type { Message } from '../core/types.ts';

export function messageReference(message: Pick<Message, 'id' | 'time'>) {
  return message.id.toString(36) + '-' + message.time.toString(36);
}

export function quoteText(label: string, excerpt: string, reference?: string) {
  const source = label.replace(/\s+/gu, ' ').trim();
  const header = '引用「' + source + '」' + (reference ? ' [#' + reference + ']' : '');
  const lines = excerpt.replace(/\r\n?/gu, '\n').split('\n').map(line => '> ' + line);
  return [header, ...lines, '', ''].join('\n');
}

export function quotedReferences(text: string) {
  const matches = text.matchAll(/^引用「[^\r\n]*」 \[#([0-9a-z]+-[0-9a-z]+)\]\r?\n(?=> )/gmu);
  return [...new Set(Array.from(matches, match => match[1]))];
}
