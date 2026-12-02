import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageReference, quotedReferences, quoteText } from '../src/ui/messageQuote.ts';

test('多段引用保留空行、缩进和命令原文，重复引用可返回同一条消息', () => {
  const reference = messageReference({ id: 123, time: 123456789 });
  const reply = quoteText('Codex 回复', '  first\r\n\r\n/clear\n', reference);
  assert.equal(reply, '引用「Codex 回复」 [#' + reference + ']\n>   first\n> \n> /clear\n> \n\n');
  assert.deepEqual(quotedReferences(reply.replaceAll('\n', '\r\n')), [reference]);
  const second = messageReference({ id: 124, time: 123456789 });
  const nested = quoteText('工具输出 ·\n测试', reply, second);
  assert.deepEqual(quotedReferences(nested), [second]);
  assert.deepEqual(quotedReferences([reply, nested, reply].join('\n\n')), [reference, second]);
});

test('项目命令引用包含退出码；普通标记和缺少正文的引用不生成跳转', () => {
  const text = quoteText('项目命令 · 本地 CI · 退出码 1', 'expected: 2\nreceived: 3');
  assert.equal(text, '引用「项目命令 · 本地 CI · 退出码 1」\n> expected: 2\n> received: 3\n\n');
  assert.deepEqual(quotedReferences(text + '\n[#1-2]'), []);
  assert.deepEqual(quotedReferences('引用「工具输出」 [#1-2]\n普通正文'), []);
});
