import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Markdown from 'react-markdown';
import { replyFilePaths } from '../src/ui/replyFilePaths.ts';

function render(markdown: string) {
  return renderToStaticMarkup(createElement(Markdown, { rehypePlugins: [replyFilePaths] }, markdown));
}

test('回复中带说明的文件引用显示可选取的完整路径并保留行号', () => {
  for (const [target, path] of [
    ['/work/demo/token.txt', '/work/demo/token.txt'],
    ['<./测试 文件/a.ts#L12>', './测试 文件/a.ts#L12'],
    ['README.md', 'README.md'],
    ['app.ts:12:4', 'app.ts:12:4'],
    ['file:///tmp/%E6%B5%8B%E8%AF%95%20A.txt', '/tmp/测试 A.txt'],
    ['file://localhost/work/log.txt', '/work/log.txt'],
    ['file://server/share/a.txt', '//server/share/a.txt'],
    ['file:///C:/Users/demo/a.txt', 'C:/Users/demo/a.txt'],
    ['C:%5Cwork%5Ca.txt', 'C:\\work\\a.txt'],
    ['sandbox:/mnt/data/a.txt', '/mnt/data/a.txt'],
    ['../a%2g.txt:12', '../a%2g.txt:12'],
  ]) {
    assert.equal(render('[打开令牌文件](' + target + ')'), '<p><span>打开令牌文件 <code class="file-path">' + path + '</code></span></p>');
  }
});

test('引用式文件链接保留标题格式，标题已是路径时只显示一次', () => {
  assert.equal(render('[**查看文件**][f]\n\n[f]: /work/a.txt'), '<p><span><strong>查看文件</strong> <code class="file-path">/work/a.txt</code></span></p>');
  assert.equal(render('[`src/a.ts`](src/a.ts)'), '<p><span><code class="file-path">src/a.ts</code></span></p>');
});

test('网页、页内引用、未知协议和代码示例仍按原有 Markdown 规则渲染', () => {
  for (const source of ['[网站](https://example.com/doc)', '[网站](//example.com/doc)', '[章节](#one)',
    '[写信](mailto:a@example.com)', '[其他](custom:thing)', '`[文档](/a.txt)`']) {
    assert.equal(render(source), renderToStaticMarkup(createElement(Markdown, {}, source)));
  }
});
