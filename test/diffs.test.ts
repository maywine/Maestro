import assert from 'node:assert/strict';
import { test } from 'node:test';
import { numberedDiff, splitDiffRows } from '../src/core/diffs.ts';

test('统一差异正确区分文件头、代码中的加减号、空行和各段的新旧行号', () => {
  const lines = numberedDiff([
    '--- a/one', '+++ b/one', '@@ -20,2 +19,2 @@ fn', '--- old', '+++ new', '',
    '--- a/two', '+++ b/two', '@@ -0,0 +1 @@', '+first', '',
  ].join('\n'));
  assert.deepEqual(lines.map(l => l.kind), ['meta', 'meta', 'hunk', 'removed', 'added', 'context', 'meta', 'meta', 'hunk', 'added']);
  assert.deepEqual(lines.filter(l => l.old !== undefined || l.next !== undefined).map(l => [l.old, l.next]),
    [[20, undefined], [undefined, 19], [21, 20], [undefined, 1]]);
  assert.deepEqual(numberedDiff(''), []);
});

test('并排差异按同一段对齐增删，保留不等长变更和文件末尾说明的原始行索引', () => {
  const lines = numberedDiff([
    '@@ -1,3 +1,4 @@', ' same', '-old', '-last', '\\ No newline at end of file',
    '+new', '+second', '+third', '\\ No newline at end of file', '@@ -30 +31,0 @@', '-gone',
  ].join('\n'));
  assert.deepEqual(splitDiffRows(lines).map(r => [r.before, r.after]), [
    [0,0], [1,1], [2,5], [3,6], [4,undefined], [undefined,7], [undefined,8], [9,9], [10,undefined],
  ]);
});
