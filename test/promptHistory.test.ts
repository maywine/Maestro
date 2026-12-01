import assert from 'node:assert/strict';
import { test } from 'node:test';
import { end, start } from '../src/core/questions.ts';
import { stepPromptHistory } from '../src/ui/promptHistory.ts';

test('历史输入按发送顺序浏览并恢复原草稿', () => {
  const messages = [
    { kind: 'user', body: '第一行\n第二行' },
    { kind: 'assistant', body: '回复' },
    { kind: 'user', body: '/compact' },
    { kind: 'user', body: '' },
    { kind: 'user', body: start + '[{"questionItemId":"1","question":"是否继续","answer":"是"}]' + end },
  ] as const;
  const blank = '  ';
  assert.equal(stepPromptHistory(messages, blank, null, 'ArrowDown'), null);
  assert.equal(stepPromptHistory(messages, '自己写的草稿', null, 'ArrowUp'), null);
  const latest = stepPromptHistory(messages, blank, null, 'ArrowUp')!;
  assert.equal(latest.entries[latest.index], '/compact');
  const older = stepPromptHistory(messages, '/compact', latest, 'ArrowUp')!;
  assert.equal(older.entries[older.index], '第一行\n第二行');
  assert.equal(stepPromptHistory(messages, '第一行\n第二行', older, 'ArrowUp')?.index, older.index);
  assert.equal(stepPromptHistory(messages, '编辑过的文字', older, 'ArrowDown'), null);
  const newer = stepPromptHistory([...messages, { kind: 'user', body: '新到的消息' }], '第一行\n第二行', older, 'ArrowDown')!;
  assert.equal(newer.entries[newer.index], '/compact');
  const restored = stepPromptHistory(messages, '/compact', newer, 'ArrowDown')!;
  assert.equal(restored.entries[restored.index], blank);
});
