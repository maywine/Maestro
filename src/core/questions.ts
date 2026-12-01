type Answer = { questionItemId: string; question: string; answer: string };
export const start = '<send_user_message_question_reply>';
export const end = '</send_user_message_question_reply>';
export const questionItemKey = (itemId: string | undefined, index: number) =>
  JSON.stringify(['request_user_input_async', itemId, index]);

export function readAnswers(text: string): Answer[] {
  if (!text?.startsWith(start) || !text.endsWith(end)) return [];
  try {
    const list = JSON.parse(text.slice(start.length, -end.length));
    return Array.isArray(list)
      ? list.filter(
          (a) =>
            typeof a?.questionItemId === 'string' &&
            typeof a.question === 'string' &&
            typeof a.answer === 'string',
        )
      : [];
  } catch {
    return [];
  }
}
