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
export interface DiffLine {
  kind: 'hunk' | 'meta' | 'added' | 'removed' | 'context';
  text: string;
  old?: number;
  next?: number;
}

export function numberedDiff(patch: string): DiffLine[] {
  if (!patch) return [];
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  let before = 0, after = 0, oldLeft = 0, newLeft = 0;
  return lines.map(text => {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(text);
    if (hunk) {
      before = Number(hunk[1]);
      oldLeft = Number(hunk[2] ?? 1);
      after = Number(hunk[3]);
      newLeft = Number(hunk[4] ?? 1);
      return { kind: 'hunk', text };
    }
    if (oldLeft && text.startsWith('-')) {
      oldLeft--;
      return { kind: 'removed', text, old: before++ };
    }
    if (newLeft && text.startsWith('+')) {
      newLeft--;
      return { kind: 'added', text, next: after++ };
    }
    if (oldLeft && newLeft && (text.startsWith(' ') || text === '')) {
      oldLeft--;
      newLeft--;
      return { kind: 'context', text, old: before++, next: after++ };
    }
    if (!text.startsWith('\\')) { oldLeft = 0; newLeft = 0; }
    return { kind: 'meta', text };
  });
}

export interface DiffRow { before?: number; after?: number }

export function splitDiffRows(lines: DiffLine[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind === 'removed' || lines[i].kind === 'added') {
      const take = (kind: 'removed' | 'added') => {
        const indices: number[] = [];
        while (lines[i]?.kind === kind) {
          indices.push(i++);
          if (lines[i]?.text.startsWith('\\')) i++;
        }
        return indices;
      };
      const old = take('removed');
      const next = take('added');
      for (let offset = 0; offset < Math.max(old.length, next.length); offset++) {
        const before = old[offset], after = next[offset];
        rows.push({before, after});
        const oldNote = before !== undefined && lines[before + 1]?.text.startsWith('\\') ? before + 1 : undefined;
        const newNote = after !== undefined && lines[after + 1]?.text.startsWith('\\') ? after + 1 : undefined;
        if (oldNote !== undefined || newNote !== undefined) rows.push({before: oldNote, after: newNote});
      }
    } else {
      rows.push({ before: i, after: i });
      i++;
    }
  }
  return rows;
}
