import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message } from '../src/core/types.ts';
import { discardEarlierReview, editReviewNote, locateReviewLines, readReviewNotes, reportedLines, savedReviewEntries, selectedLineText, turnReports } from '../src/ui/reviewNotes.ts';

const key = JSON.stringify(['workspace', '', 'a.txt']);
const note = { path: 'a.txt', source: '工作区', comment: '请核对', lines: [] };

test('审阅草稿按上下文读取和更新，旧格式只属于初始上下文', () => {
  const legacy = JSON.stringify({ [key]: note });
  assert.deepEqual(readReviewNotes(legacy, 0), { [key]: note });
  assert.deepEqual(readReviewNotes(legacy, 12), {});
  const reset = editReviewNote(legacy, 12, key, () => ({ ...note, comment: '新轮次' }));
  assert.equal(readReviewNotes(reset, 12)[key].comment, '新轮次');
  assert.deepEqual(readReviewNotes(reset, 26), {});
  assert.equal(discardEarlierReview(reset, 26), '');
  assert.equal(discardEarlierReview(reset, 12), reset);
  assert.equal(discardEarlierReview(reset, 0), reset);
  assert.equal(editReviewNote(reset, 0, key, () => undefined), reset);
});

function report(id: number, copies: number, label = ''): Message {
  const file = { path: 'a.txt', diff: '@@ -0,0 +1 @@\n+ready' };
  return { id, kind: 'tool', label, body: '', time: id, images: [], originTurn: 'one',
    fileChanges: Array.from({ length: copies }, () => file) };
}

test('同一轮中同文同行号的选行按消息和补丁独立恢复，累计报告替换后旧选行失效', () => {
  const reports = [report(9, 2), report(12, 1)];
  const lines = reportedLines(turnReports(reports)[0][1].files, 'a.txt');
  const saved = [1, 3, 5].map(index => ({ ...lines[index], index }));
  assert.equal(new Set(saved.map(selectedLineText)).size, 3);
  assert.deepEqual(saved.map(locateReviewLines(lines)), [1, 3, 5]);
  const earlierReport = reportedLines(turnReports([report(4, 1), ...reports])[0][1].files, 'a.txt');
  assert.deepEqual(saved.map(locateReviewLines(earlierReport)), [3, 5, 7]);
  const snapshot = reportedLines(turnReports([...reports, report(20, 1, '本轮累计变更')])[0][1].files, 'a.txt');
  assert.deepEqual(saved.map(locateReviewLines(snapshot)), [undefined, undefined, undefined]);
  const legacy = { ...saved[0], messageId: undefined, patchNumber: undefined };
  assert.equal(locateReviewLines(lines)(legacy), 1);
  assert.equal(locateReviewLines(lines)({ ...legacy, index: 22 }), undefined);
});

test('待加入的批注独立于当前文件列表，移除一个来源后保留同名文件的其他来源和选行', () => {
  const branchKey = JSON.stringify(['branch', 'main', 'a.txt']);
  const lines = [{ kind: 'added' as const, text: '+ready', next: 1, index: 1 }];
  const workspace = editReviewNote('', 4, key, () => ({ ...note, lines }));
  const both = editReviewNote(workspace, 4, branchKey, () => ({ ...note, source: '对比 main', lines }));
  assert.deepEqual(savedReviewEntries(readReviewNotes(both, 4)).map(([id]) => id), [key, branchKey]);
  const one = editReviewNote(both, 4, key, () => undefined);
  assert.deepEqual(savedReviewEntries(readReviewNotes(one, 4)), [[branchKey, { ...note, source: '对比 main', lines }]]);
  assert.equal(editReviewNote(one, 4, branchKey, () => undefined), '');
});

test('旧回放中缺少原生轮次的重复文件记录只出现一次', () => {
  const live = {...report(1,1), originNativeTurn:'native-1', itemId:'patch'};
  const replay = {...report(2,1), itemId:'patch'};
  const other = {...report(3,1), itemId:'other'};
  const groups = turnReports([live,replay,other]);
  assert.deepEqual(groups.map(([key,g])=>[key,g.files.map(f=>f.messageId)]), [['one',[3]],['native-1',[1]]]);
});
