import assert from 'node:assert/strict';
import { test } from 'node:test';
import { watchMessageSelection } from '../src/ui/selectionCopy.ts';

function fixture() {
  const copies: string[] = [];
  const message = {};
  let text = '';
  const range = {
    startContainer: message, startOffset: 0, endContainer: message, endOffset: 0, commonAncestorContainer: message,
    cloneRange() { return { ...this }; },
  };
  const selection = {
    anchorNode: message, rangeCount: 1, get isCollapsed() { return !text; },
    getRangeAt: () => range, toString: () => text,
  };
  class Surface extends EventTarget {
    control = false;
    closest(selector: string) { return selector === '[data-message-id]' || this.control ? this : null; }
    contains(node: object) { return node === message; }
    fire(type: string, fields = {}) { this.dispatchEvent(Object.assign(new Event(type), fields)); }
  }
  const view = Object.assign(new Surface(), { Element: Surface });
  const feed = Object.assign(new Surface(), { ownerDocument: { defaultView: view, getSelection: () => selection } });
  const stop = watchMessageSelection(feed as unknown as HTMLElement, value => copies.push(value));
  function select(value: string, inside = true) {
    text = value;
    range.endOffset = value.length;
    range.commonAncestorContainer = inside ? message : {};
  }
  const down = (button = 0) => feed.fire('pointerdown', { button, isPrimary: true, pointerId: 1 });
  const up = () => view.fire('pointerup', { pointerId: 1 });
  return { copies, feed, view, select, down, up, stop };
}

test('松开主键后仅复制最终选区，保留缩进和换行，重复点击不复制', () => {
  const { copies, select, down, up, stop } = fixture();
  down();
  select('  first');
  select('  first\n    second\n');
  assert.equal(copies.length, 0);
  up();
  down();
  up();
  assert.deepEqual(copies, ['  first\n    second\n']);
  stop();
});

test('编辑控件、空白、跨区、右键、取消和关闭功能时均不写入剪贴板', () => {
  const { copies, feed, view, select, down, up, stop } = fixture();
  feed.control = true;
  down(); select('自定义回答'); up();
  feed.control = false;
  down(); select('  \n'); up();
  down(); select('跨区内容', false); up();
  down(2); select('右键'); up();
  down(); select('取消的拖选'); view.fire('pointercancel'); up();
  down(); select('切换窗口'); view.fire('blur'); up();
  down(); select('关闭'); stop(); up();
  down(); select('再次选中'); up();
  assert.deepEqual(copies, []);
});

test('键盘扩选在松开方向键后复制，普通光标移动不触发复制', () => {
  const { copies, view, select, stop } = fixture();
  view.fire('keydown', { key: 'ArrowRight', shiftKey: true });
  select('路径');
  view.fire('keydown', { key: 'ArrowRight', shiftKey: true });
  select('路径/文件');
  assert.equal(copies.length, 0);
  view.fire('keyup', { key: 'ArrowRight' });
  view.fire('keydown', { key: 'ArrowLeft' });
  select('路径');
  view.fire('keyup', { key: 'ArrowLeft' });
  assert.deepEqual(copies, ['路径/文件']);
  stop();
});
