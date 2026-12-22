import { filePatch, numberedDiff, type DiffLine } from '../core/diffs.ts';
import type { FileChange, Message } from '../core/types.ts';

export function checkEvidenceURL(value:string) {
  try {
    const url=new URL(value);
    if (!['https:','http:'].includes(url.protocol) || url.username || url.password) return '';
    return url.origin+url.pathname;
  } catch {
    return '';
  }
}

type ReviewLine = DiffLine & { messageId?: number; patchNumber?: number };
export type SelectedLine = ReviewLine & { index: number };
export type ReviewNote = { path: string; source: string; comment: string; lines: SelectedLine[] };
type Notes = Record<string, ReviewNote>;
type ReviewDraft = { contextStart: number; notes: Notes };

function decodeReview(text: string): ReviewDraft {
  if (text) {
    try {
      const saved = JSON.parse(text);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        return typeof saved.contextStart === 'number' ? saved : { contextStart: 0, notes: saved };
      }
    } catch {}
  }
  return { contextStart: 0, notes: {} };
}

export function discardEarlierReview(text: string, contextStart: number) {
  return text && decodeReview(text).contextStart < contextStart ? '' : text;
}

export function readReviewNotes(text: string, contextStart: number): Notes {
  const saved = decodeReview(text);
  return saved.contextStart === contextStart ? saved.notes : {};
}

export function editReviewNote(text: string, contextStart: number, key: string, edit: (note?: ReviewNote) => ReviewNote | undefined) {
  const saved = decodeReview(text);
  if (saved.contextStart > contextStart) return text;
  const notes = saved.contextStart === contextStart ? saved.notes : {};
  const note = edit(notes[key]);
  if (note && (note.comment || note.lines.length)) notes[key] = note;
  else delete notes[key];
  return Object.keys(notes).length ? JSON.stringify({ contextStart, notes }) : '';
}

type ReportedFile = FileChange & { messageId: number; patchNumber: number };
export function turnReports(messages: Message[]) {
  const nativeItems = new Map<string, Message[]>();
  for (const m of messages) {
    if (!m.originNativeTurn || !m.itemId || !m.fileChanges) continue;
    const key = JSON.stringify([m.originTurn, m.itemId]);
    const items = nativeItems.get(key);
    if (items) items.push(m);
    else nativeItems.set(key, [m]);
  }
  const groups = new Map<string, { time: number; files: ReportedFile[]; snapshot: boolean }>();
  for (const message of messages) {
    if (!message.fileChanges || !message.originTurn) continue;
    if (!message.originNativeTurn && message.itemId) {
      const live = nativeItems.get(JSON.stringify([message.originTurn, message.itemId]));
      if (live?.some(m => JSON.stringify(m.fileChanges) === JSON.stringify(message.fileChanges))) continue;
    }
    const turn = message.originNativeTurn || message.originTurn;
    const group = groups.get(turn) || { time: message.time, files: [], snapshot: false };
    if (message.label === '本轮累计变更') {
      group.files = [];
      group.snapshot = true;
    } else if (group.snapshot) continue;
    const occurrences = new Map<string, number>();
    for (const file of message.fileChanges) {
      const occurrence = (occurrences.get(file.path) ?? 0) + 1;
      occurrences.set(file.path, occurrence);
      group.files.push({ ...file, messageId: message.id, patchNumber: occurrence });
    }
    groups.set(turn, group);
  }
  return [...groups].reverse();
}

export function reportedLines(files: ReportedFile[], path: string): ReviewLine[] {
  return files.filter(file => file.path === path).flatMap(file =>
    numberedDiff(filePatch(file)).map(line => ({ ...line, messageId: file.messageId, patchNumber: file.patchNumber })));
}

export function lineLocation(line: DiffLine) {
  if (line.old === undefined) return '新增 · 新文件第 ' + line.next + ' 行';
  if (line.next === undefined) return '删除 · 旧文件第 ' + line.old + ' 行';
  return '上下文 · 旧文件第 ' + line.old + ' 行，新文件第 ' + line.next + ' 行';
}

export function selectedLineText(line: SelectedLine) {
  const source = line.messageId === undefined ? '' : '变更记录 #' + line.messageId + ' 第 ' + line.patchNumber + ' 段 · ';
  return source + lineLocation(line) + ' ' + line.text;
}

function lineKey(line: DiffLine) {
  return JSON.stringify([line.old, line.next, line.text]);
}

export function locateReviewLines(lines: ReviewLine[]) {
  const positions = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const key = lineKey(line);
    const matches = positions.get(key);
    if (matches) matches.push(index);
    else positions.set(key, [index]);
  });
  return (saved: SelectedLine) => {
    const matches = positions.get(lineKey(saved)) || [];
    const candidates = saved.messageId === undefined ? matches : matches.filter(index =>
      lines[index].messageId === saved.messageId && lines[index].patchNumber === saved.patchNumber);
    if (candidates.length === 1) return candidates[0];
    if (candidates.includes(saved.index)) return saved.index;
    return undefined;
  };
}

export function savedReviewEntries(notes: Notes) {
  return Object.entries(notes).filter(([, note]) => note.comment.trim() || note.lines.length);
}
