import type { Message, TurnState } from '../core/types.ts';

function failureMessage(messages: Message[], turn?: string) {
  const exact = messages.findLast(m => m.kind === 'error' && m.originTurn === turn);
  if (exact) return exact;
  const start = messages.findIndex(m => m.originTurn === turn);
  return messages.findLast((m, index) => m.kind === 'error' && !m.originTurn &&
    (start < 0 ? index === messages.length - 1 : index > start));
}

export function chatOutcome({ state, outcome, turn }: TurnState, history?: { messages: Message[]; window: { hasNewer: boolean } }) {
  if (history?.window.hasNewer) return;
  if (state === 'unknown') return { kind: 'unknown' } as const;
  if (history && outcome === 'failed') {
    return { kind: 'failed', messageId: failureMessage(history.messages, turn)?.id } as const;
  }
}
