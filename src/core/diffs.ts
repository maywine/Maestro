import type { FileChange } from './types.ts';
import type { AgyTool } from './protocol.ts';

export function patchFiles(patch: string): FileChange[] {
  return patch
    .split(/^(?=diff --git )/mu)
    .filter(Boolean)
    .flatMap((diff) => {
      const header = /^\+\+\+ (.+)$/mu.exec(diff)?.[1] || '';
      const old = /^--- (.+)$/mu.exec(diff)?.[1] || '';
      const raw =
        (header && header !== '/dev/null' ? header : old) || /^diff --git a\/.+ b\/(.+)$/mu.exec(diff)?.[1];
      if (!raw) return [];
      return [{ path: raw.split('\t')[0].replace(/^[ab]\//u, ''), diff }];
    });
}
export function agyChanges(tool: AgyTool): FileChange[] {
  return (tool.content || []).flatMap((b) =>
    b.type === 'diff' && b.path ? [{ path: b.path, oldText: b.oldText || '', newText: b.newText || '' }] : [],
  );
}
export function filePatch(file: FileChange) {
  if (file.diff !== undefined) return file.diff;
  const lines = (s = '') => (s ? s.replace(/\n$/u, '').split('\n') : []);
  const old = lines(file.oldText),
    next = lines(file.newText);
  let start = 0,
    end = 0;
  while (start < Math.min(old.length, next.length) && old[start] === next[start]) start++;
  while (
    start + end < Math.min(old.length, next.length) &&
    old[old.length - end - 1] === next[next.length - end - 1]
  )
    end++;
  const before = old.slice(start, old.length - end),
    after = next.slice(start, next.length - end);
  const oldStart = start + Number(before.length > 0);
  const newStart = start + Number(after.length > 0);
  const header = `@@ -${oldStart},${before.length} +${newStart},${after.length} @@`;
  return [header, ...before.map((line) => '-' + line), ...after.map((line) => '+' + line)].join('\n');
}
export function numberedDiff(patch: string) {
  let before = 0,
    after = 0,
    inHunk = false;
  return patch.split('\n').map((text) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(text);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      inHunk = true;
    }
    const old = inHunk && /^[ -]/u.test(text) ? before++ : undefined;
    const next = inHunk && /^[ +]/u.test(text) ? after++ : undefined;
    return { text, old, next };
  });
}
