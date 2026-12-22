import { randomUUID } from 'node:crypto';
import type { Store } from './store.ts';
import type { Lesson, LessonDraft, LessonLibrary, LessonOption, LessonRef } from './causes.ts';
import { normalizeCause, searchKeywords } from './causes.ts';

export const lessonSchema = `
  CREATE TABLE IF NOT EXISTS prevention_watch(projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE);
  CREATE TRIGGER IF NOT EXISTS clear_moved_watch AFTER UPDATE OF target,cwd ON projects
  WHEN OLD.target <> NEW.target OR OLD.cwd <> NEW.cwd BEGIN
    DELETE FROM prevention_watch WHERE projectId=NEW.id;
  END;
  CREATE TABLE IF NOT EXISTS lesson_collection(projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS lesson_sources(projectId TEXT REFERENCES projects(id) ON DELETE CASCADE,source TEXT,PRIMARY KEY(projectId,source));
  CREATE TRIGGER IF NOT EXISTS clear_moved_collection AFTER UPDATE OF target,cwd ON projects
  WHEN OLD.target <> NEW.target OR OLD.cwd <> NEW.cwd BEGIN
    DELETE FROM lesson_collection WHERE projectId=NEW.id;
    DELETE FROM lesson_sources WHERE projectId=NEW.id;
  END;
  CREATE TABLE IF NOT EXISTS cause_lessons(
    id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    identity TEXT NOT NULL, cause TEXT NOT NULL, prevention TEXT NOT NULL, keywords TEXT NOT NULL,
    shared INTEGER NOT NULL, appliedAt INTEGER, revision INTEGER NOT NULL, UNIQUE(projectId,identity),
    UNIQUE(projectId,id)
  );
  CREATE TABLE IF NOT EXISTS cause_links(
    projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, incident TEXT NOT NULL, lesson TEXT,
    PRIMARY KEY(projectId,incident),
    FOREIGN KEY(projectId,lesson) REFERENCES cause_lessons(projectId,id) ON DELETE CASCADE
  );
  CREATE TRIGGER IF NOT EXISTS clear_moved_lessons AFTER UPDATE OF target,cwd ON projects
  WHEN OLD.target <> NEW.target OR OLD.cwd <> NEW.cwd BEGIN
    DELETE FROM cause_links WHERE projectId=NEW.id;
    DELETE FROM cause_lessons WHERE projectId=NEW.id;
  END;
`;

function field(text: string, limit: number) {
  if (typeof text !== 'string' || !text.trim() || text.includes('\0') || Array.from(text).length>limit)
    throw new Error('请检查根因、预防措施和关键词。');
  return text.trim();
}

export function lessonLibrary(store: Store, projectId: string): LessonLibrary {
  store.project(projectId);
  const lessons = store.db.prepare('SELECT id,revision,cause,prevention,keywords,shared,appliedAt FROM cause_lessons WHERE projectId=? ORDER BY rowid DESC')
    .all(projectId).map(row=>({...row, shared:!!row.shared})) as unknown as Lesson[];
  const links = store.db.prepare('SELECT incident,lesson FROM cause_links WHERE projectId=?').all(projectId);
  return {lessons, links:Object.fromEntries(links.map(row=>[String(row.incident),row.lesson as string | null]))};
}

function assign(store: Store, projectId: string, keys: string[], lesson: string | null) {
  const statement = store.db.prepare(`INSERT INTO cause_links(projectId,incident,lesson) VALUES(?,?,?)
    ON CONFLICT(projectId,incident) DO UPDATE SET lesson=excluded.lesson`);
  for (const key of keys) {
    if (!/^(fix|git|ticket|mr):.+$/u.test(key) || key.length > 2200) throw new Error('无效的缺陷引用。');
    statement.run(projectId,key,lesson);
  }
}

function checkVersion(store: Store, projectId: string, ref: LessonRef) {
  const row = store.db.prepare('SELECT appliedAt FROM cause_lessons WHERE projectId=? AND id=? AND revision=?')
    .get(projectId,ref.id,ref.revision);
  if (!row) throw new Error('预防建议已变化或不属于此项目，请刷新。');
  return row;
}

export function saveLesson(store: Store, projectId: string, draft: LessonDraft, keys: string[]) {
  const cause = field(draft.cause,120), prevention = field(draft.prevention,1000), keywords = field(draft.keywords,240);
  const identity = normalizeCause(cause);
  if (!searchKeywords(keywords).length) throw new Error('请至少填写一个长度为 2 至 80 个字符的关键词。');
  if (!identity || typeof draft.shared !== 'boolean' || typeof draft.applied !== 'boolean') throw new Error('请检查预防建议的内容。');
  store.project(projectId);
  return store.transaction(()=>{
    const current = draft.previous && checkVersion(store,projectId,draft.previous);
    const id = draft.previous?.id ?? randomUUID();
    if (store.db.prepare('SELECT id FROM cause_lessons WHERE identity=? AND projectId=? AND id<>?').get(identity,projectId,id))
      throw new Error('已有同名根因，请选择已有建议。');
    const appliedAt = draft.applied ? current?.appliedAt ?? Date.now() : null;
    if (current) {
      store.db.prepare('UPDATE cause_lessons SET identity=?,cause=?,prevention=?,keywords=?,shared=?,appliedAt=?,revision=revision+1 WHERE id=?')
        .run(identity,cause,prevention,keywords,Number(draft.shared),appliedAt,id);
    } else {
      store.db.prepare('INSERT INTO cause_lessons(id,projectId,identity,cause,prevention,keywords,shared,appliedAt,revision) VALUES(?,?,?,?,?,?,?,?,1)')
        .run(id,projectId,identity,cause,prevention,keywords,Number(draft.shared),appliedAt);
    }
    if (!current) assign(store,projectId,keys,id);
    return id;
  });
}

export function manageLessons(store: Store, projectId: string, keys: string[], operation: 'ignore'|'restore'|'assign'|'remove', ref?: LessonRef) {
  store.project(projectId);
  store.transaction(()=>{
    if (operation==='ignore') return assign(store,projectId,keys,null);
    if (operation==='restore') {
      const unlink = store.db.prepare('DELETE FROM cause_links WHERE projectId=? AND incident=?');
      for (const key of keys) unlink.run(projectId,key);
      return;
    }
    if (!ref) throw new Error('请选择预防建议。');
    checkVersion(store,projectId,ref);
    if (operation==='assign') assign(store,projectId,keys,ref.id);
    else if (operation==='remove') store.db.prepare('DELETE FROM cause_lessons WHERE id=? AND projectId=?').run(ref.id,projectId);
    else throw new Error('未知的归因操作。');
  });
}

export function lessonOptions(store: Store, projectId: string): LessonOption[] {
  store.project(projectId);
  return store.db.prepare(`SELECT id,revision,cause,prevention,keywords,projectId=? AS local FROM cause_lessons
    WHERE projectId=? OR shared=1 ORDER BY local DESC,rowid DESC`).all(projectId,projectId)
    .map(row=>({...row,local:!!row.local})) as unknown as LessonOption[];
}

export function selectedGuidance(store: Store, projectId: string, refs: LessonRef[]) {
  if (!Array.isArray(refs) || refs.length>3 || new Set(refs.map(r=>r.id)).size!==refs.length)
    throw new Error('每次最多选择三条不同的预防建议。');
  if (!refs.length) return '';
  const options=lessonOptions(store,projectId);
  return refs.map(ref=>{
    const item=options.find(lesson=>lesson.id===ref.id && lesson.revision===ref.revision);
    if (!item) throw new Error('所选预防建议已更新、撤销共享或删除。请重新选择。');
    return [item.cause,item.prevention].join('\n');
  }).join('\n\n');
}
