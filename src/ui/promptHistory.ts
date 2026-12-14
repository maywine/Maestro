import { readAnswers } from '../core/questions.ts';
import type { Message } from '../core/types.ts';

export interface PromptHistory {
  entries: string[];
  index: number;
  before?: number;
}

export function stepPromptHistory(messages: readonly Pick<Message, 'kind' | 'body'>[], text: string,
  current: PromptHistory | null, key: 'ArrowUp' | 'ArrowDown'): PromptHistory | null {
  if (current && current.entries[current.index] === text) {
    const index = key === 'ArrowUp' ? Math.min(current.index + 1, current.entries.length - 1) : current.index - 1;
    return { ...current, index: Math.max(0, index) };
  }
  if (key !== 'ArrowUp' || text.trim()) return null;
  const entries = [text];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.kind === 'user' && message.body.trim() && !readAnswers(message.body).length) {
      entries.push(message.body);
    }
  }
  return entries.length > 1 ? { entries, index: 1 } : null;
}
