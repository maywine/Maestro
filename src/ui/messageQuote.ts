export { messageReference, quoteText } from '../core/messageQuote.ts';

export function quotedReferences(text: string) {
  const matches = text.matchAll(/^引用「[^\r\n]*」 \[#([0-9a-z]+-[0-9a-z]+(?:@[0-9a-f-]{36})?)\]\r?\n(?=> )/gmu);
  return [...new Set(Array.from(matches, match => match[1]))];
}

export function appendQuote(previous: string, text: string) {
  if (!previous || previous.endsWith('\n\n')) return previous + text;
  return previous + (previous.endsWith('\n') ? '\n' : '\n\n') + text;
}
