import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dockSize, initialLayout, maxSplits, maxTerminals, terminalCount, updateLayout } from '../src/core/terminalLayout.ts';

test('每个标签保留独立的焦点和分屏方向，切换布局不替换终端', () => {
  const first = initialLayout();
  const pair = updateLayout(first, { type: 'split', direction: 'rows' });
  const rotated = updateLayout(pair, { type: 'rotate' });
  assert.equal(rotated.tabs[0].direction, 'columns');
  assert.deepEqual(rotated.tabs[0].panes, [1, 2]);
  const second = updateLayout(rotated, { type: 'add' });
  const selected = updateLayout(second, { type: 'select', pane: 1 });
  assert.equal(selected.active, first.active);
  assert.equal(selected.tabs[0].selected, 1);
  assert.equal(selected.tabs[1].selected, 3);
  const removed = updateLayout(selected, { type: 'remove', pane: 1 });
  assert.equal(removed.tabs[0].selected, 2);
  assert.equal(removed.active, first.active);
  assert.equal(updateLayout(removed, { type: 'remove', pane: 2 }).active, second.active);
  assert.equal(updateLayout(removed, { type: 'remove', pane: 3 }).active, first.active);
  assert.deepEqual(first, initialLayout());
});

test('重启已退出的终端使用新编号，过期的操作不会关闭新进程', () => {
  const after = updateLayout(initialLayout(), { type: 'restart', pane: 1 });
  assert.deepEqual(after.tabs[0].panes, [2]);
  assert.equal(updateLayout(after, { type: 'remove', pane: 1 }), after);
  assert.equal(updateLayout(after, { type: 'select', pane: 1 }), after);
});

test('分屏和标签共享会话上限，关闭后可重新添加', () => {
  let layout = initialLayout();
  for (let i = 1; i <= maxSplits; i++) layout = updateLayout(layout, { type: 'split', direction: 'rows' });
  assert.equal(terminalCount(layout), maxSplits);
  for (let i = 0; i < maxTerminals; i++) layout = updateLayout(layout, { type: 'add' });
  assert.equal(terminalCount(layout), maxTerminals);
  assert.equal(updateLayout(layout, { type: 'split', direction: 'columns' }), layout);
  assert.equal(updateLayout(layout, { type: 'add' }), layout);
  const closed = updateLayout(layout, { type: 'remove', pane: 1 });
  assert.equal(terminalCount(updateLayout(closed, { type: 'add' })), maxTerminals);
});

test('终端默认占四成空间，横排和竖排均为会话保留空间', () => {
  assert.equal(dockSize(1000, false, .4).size, 400);
  assert.equal(dockSize(1000, false, .95).size, 590);
  assert.equal(dockSize(1000, false, .05).size, 288);
  assert.equal(dockSize(600, true, .95).size, 320);
  assert.equal(dockSize(600, true, .05).size, 168);
  for (const stacked of [true, false]) {
    for (const space of [0, 260, 430, 780]) {
      const { min, size, max } = dockSize(space, stacked, .4);
      assert.ok(0 <= min && min <= size && size <= max && max <= space);
    }
  }
});
