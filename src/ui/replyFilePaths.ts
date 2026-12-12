import type { Root } from 'hast';
import { visit } from 'unist-util-visit';

function displayPath(href: string) {
  let path = href;
  if (/^file:\//i.test(href)) {
    path = href.replace(/^file:(?:\/\/(?:localhost)?(?=\/))?/i, '').replace(/^\/(?=[A-Z]:\/)/i, '');
  } else if (/^sandbox:\/(?!\/)/i.test(href)) {
    path = href.slice('sandbox:'.length);
  } else if (/^(?:\/\/|[?#])/.test(href)) {
    return '';
  } else if (/^[a-z][a-z\d+.-]*:/i.test(href) && !/^[A-Z]:(?:\/|%5C)/i.test(href) && !/^[^/:]+\.\w+:\d+(?::\d+)?$/.test(href)) {
    return '';
  }
  try {
    const decoded = decodeURIComponent(path);
    return /[\u0000-\u001f\u007f]/u.test(decoded) ? path : decoded;
  } catch {
    return path;
  }
}

export function replyFilePaths() {
  return (tree: Root) => {
    visit(tree, 'element', node => {
      const href = node.properties.href;
      if (node.tagName !== 'a' || typeof href !== 'string') return;
      const path = displayPath(href);
      if (!path) return;
      let label = '';
      visit(node, 'text', text => { label += text.value; });
      node.tagName = 'span';
      node.properties = {};
      if (label === path || label === href) node.children = [];
      if (node.children.length) node.children.push({ type: 'text', value: ' ' });
      node.children.push({ type: 'element', tagName: 'code', properties: { className: ['file-path'] }, children: [{ type: 'text', value: path }] });
    });
  };
}
