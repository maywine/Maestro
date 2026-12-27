import type { Agent, DeletedSession, TurnState, Entry, Message, ModelPreference, Project, ProjectInput, Question, QuestionHistory, SavedImage, Worktree, InboxItem, StoredSession, SyncPage } from './types.ts';
import { searchMessages, type SearchOptions } from './conversationSearch.ts';
import { messageRange, timelineChanges, type MessageWindow, type PageAction } from './messagePage.ts';
import { patchFiles } from './diffs.ts';
import { readAnswers, questionItemKey, start as replyStart } from './questions.ts';
import { lessonSchema } from './lessonStore.ts';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { agentName, projectInput } from './input.ts';
import { newerRelease, stableVersion } from './releaseVersion.ts';
import { normalizeUpdateProxy, type UpdateProxy } from './updateProxy.ts';

type Replica = { sessionId: string; remoteId: string; service: string; cursor: number; meta: string };
type MessageRow = Pick<Message, 'id' | 'kind' | 'label' | 'body' | 'time'> & { msgKey: string; data: string | null; nativeTurn: string | null; dismissed: number | null; changes: string | null; progress: string | null };
const questionCalls = "kind='assistant' AND (msgKey GLOB '*/ai:call_*' OR msgKey GLOB 'ai:call_*')";
const questionReplies = `kind='user' AND body GLOB '${replyStart}*'`;
const resetMarker = "msgKey GLOB 'context/*'";
const messageContext = `(SELECT MAX(b.id) FROM messages b WHERE b.sessionId=m.sessionId AND b.id<m.id AND b.${resetMarker})`;
const currentContext = `m.id > COALESCE((SELECT MAX(b.id) FROM messages b WHERE b.sessionId=m.sessionId AND b.${resetMarker}), 0)
  AND NOT EXISTS (SELECT 1 FROM replicas r WHERE r.sessionId=m.sessionId AND r.cursor<json_extract(r.meta,'$.contextStart'))`;

export class Store {
  readonly db: DatabaseSync;
  private revision: number;
  private questionCache?: { inbox: InboxItem[]; answers: Map<number, [string, string][]>; missingChoices: Set<string> };
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, target TEXT NOT NULL, cwd TEXT NOT NULL,
        codexBin TEXT NOT NULL, agyBin TEXT NOT NULL
      );
      ${lessonSchema}
      CREATE TABLE IF NOT EXISTS project_order (
        projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, position INTEGER NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS reset_project_order AFTER UPDATE OF target ON projects
      WHEN OLD.target <> NEW.target BEGIN
        DELETE FROM project_order WHERE projectId=NEW.id;
      END;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), agent TEXT NOT NULL,
        title TEXT NOT NULL, nativeId TEXT, updatedAt INTEGER NOT NULL, busy INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id),
        msgKey TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, body TEXT NOT NULL,
        time INTEGER NOT NULL, revision INTEGER NOT NULL, UNIQUE(sessionId, msgKey)
      );
      CREATE TABLE IF NOT EXISTS hosts(target TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO hosts SELECT DISTINCT target FROM projects;
      CREATE TABLE IF NOT EXISTS desktop_release (id INTEGER PRIMARY KEY CHECK(id=1), version TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS desktop_update_proxy (id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, address TEXT);
      CREATE TABLE IF NOT EXISTS pending_service_updates (
        target TEXT PRIMARY KEY REFERENCES hosts(target) ON DELETE CASCADE, version TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worktrees(id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), cwd TEXT NOT NULL, branch TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tree_lifecycle(tree TEXT PRIMARY KEY REFERENCES worktrees(id), base TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open');
      CREATE TABLE IF NOT EXISTS commit_reviews(reviewer TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        source TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, url TEXT NOT NULL, base TEXT NOT NULL, head TEXT NOT NULL, result TEXT,
        UNIQUE(source,url,base,head));
      CREATE TABLE IF NOT EXISTS session_trees(sessionId TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, tree TEXT NOT NULL REFERENCES worktrees(id));
      CREATE TABLE IF NOT EXISTS session_handoffs(sessionId TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
        sourceId TEXT REFERENCES sessions(id) ON DELETE SET NULL, draft TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS project_actions(id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL, command TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS actions_by_project ON project_actions(projectId);
      CREATE TABLE IF NOT EXISTS message_progress(messageId INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, progress TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS message_changes(messageId INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, changes TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS message_bookmarks(messageId INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS messages_revision ON messages(sessionId, revision);
      CREATE INDEX IF NOT EXISTS messages_by_session ON messages(sessionId, id);
      CREATE INDEX IF NOT EXISTS messages_by_user ON messages(sessionId, id) WHERE kind='user';
      CREATE INDEX IF NOT EXISTS messages_by_reply ON messages(sessionId, id) WHERE kind IN ('assistant','error');
      CREATE INDEX IF NOT EXISTS messages_answers ON messages(sessionId, id) WHERE ${questionReplies};
      CREATE INDEX IF NOT EXISTS messages_calls ON messages(sessionId, id) WHERE ${questionCalls};
      CREATE INDEX IF NOT EXISTS messages_resets ON messages(sessionId, id) WHERE ${resetMarker};
      CREATE TABLE IF NOT EXISTS images (
        id TEXT PRIMARY KEY, messageId INTEGER NOT NULL REFERENCES messages(id),
        name TEXT NOT NULL, mime TEXT NOT NULL, bytes BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS images_message ON images(messageId);
      CREATE TABLE IF NOT EXISTS replicas (
        sessionId TEXT PRIMARY KEY REFERENCES sessions(id), remoteId TEXT NOT NULL,
        service TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, meta TEXT NOT NULL DEFAULT '{}'
      );
      CREATE UNIQUE INDEX IF NOT EXISTS remote_session ON replicas(service,remoteId);
      CREATE TABLE IF NOT EXISTS outbox (
        sessionId TEXT PRIMARY KEY REFERENCES sessions(id), method TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS directory_sync(sessionId TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, registered INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, rename TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS hidden_sessions(target TEXT NOT NULL, remoteId TEXT NOT NULL, PRIMARY KEY(target,remoteId));
      CREATE TABLE IF NOT EXISTS hidden_projects(target TEXT NOT NULL, cwd TEXT NOT NULL, PRIMARY KEY(target,cwd));
      CREATE TABLE IF NOT EXISTS deleted_session_drafts (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS model_catalogs (scope TEXT PRIMARY KEY, models TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS command_catalogs (scope TEXT PRIMARY KEY, commands TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS message_questions (messageId INTEGER PRIMARY KEY REFERENCES messages(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_preferences (
        sessionId TEXT PRIMARY KEY REFERENCES sessions(id), model TEXT NOT NULL, effort TEXT NOT NULL, operation TEXT
      );
    `);
    this.revision = this.db.prepare('SELECT COALESCE(MAX(revision), 0) AS rev FROM messages').get()!.rev as number;
    this.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('message_questions') WHERE name='nativeTurn'").get())
        this.db.exec('ALTER TABLE message_questions ADD COLUMN nativeTurn TEXT');
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('message_questions') WHERE name='dismissed'").get())
        this.db.exec('ALTER TABLE message_questions ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0');
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='sidebarPosition'").get()) {
        this.db.exec(`
          ALTER TABLE sessions ADD COLUMN sidebarPosition INTEGER NOT NULL DEFAULT 0;
          WITH ranked AS (
            SELECT id, ROW_NUMBER() OVER (PARTITION BY projectId ORDER BY updatedAt DESC, rowid DESC) AS position
            FROM sessions
          )
          UPDATE sessions SET sidebarPosition=ranked.position FROM ranked WHERE sessions.id=ranked.id;
          CREATE INDEX sessions_sidebar_order ON sessions(projectId, sidebarPosition);
          CREATE TRIGGER append_sidebar_session AFTER INSERT ON sessions BEGIN
            UPDATE sessions SET sidebarPosition=(
              SELECT MAX(sidebarPosition)+1 FROM sessions WHERE projectId=NEW.projectId
            ) WHERE id=NEW.id;
          END;
        `);
      }
      for (const { id } of this.db.prepare('SELECT id FROM sessions WHERE busy=1').all() as {id: string}[]) {
        this.entry(id, { kind: 'notice', body: '上次连接已中断。请在继续前确认远端任务的执行情况。' });
        this.db.prepare('UPDATE sessions SET busy=0 WHERE id=?').run(id);
      }
    });
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  hosts() { return this.db.prepare('SELECT target FROM hosts ORDER BY target').all().map(r => String(r.target)); }

  desktopUpdateProxy(): UpdateProxy {
    const row = this.db.prepare('SELECT mode, address FROM desktop_update_proxy WHERE id=1').get();
    return row ? normalizeUpdateProxy(row as UpdateProxy) : { mode: 'system' };
  }

  saveDesktopUpdateProxy(input: UpdateProxy) {
    const proxy = normalizeUpdateProxy(input);
    this.db.prepare('INSERT OR REPLACE INTO desktop_update_proxy VALUES(1,?,?)')
      .run(proxy.mode, proxy.mode === 'manual' ? proxy.address : null);
    return proxy;
  }

  pendingServiceUpdates(version: string) {
    if (!stableVersion.test(version)) return [];
    return this.transaction(() => {
      const previous = this.db.prepare('SELECT version FROM desktop_release WHERE id=1').get()?.version;
      if (previous !== version) {
        if (previous && !newerRelease(version, String(previous))) return [];
        this.db.prepare('INSERT OR REPLACE INTO desktop_release VALUES(1,?)').run(version);
        this.db.prepare('INSERT OR REPLACE INTO pending_service_updates SELECT target,? FROM hosts').run(version);
      }
      return this.db.prepare('SELECT target FROM pending_service_updates WHERE version=?').all(version).map(row => String(row.target));
    });
  }

  finishServiceUpdateCheck(target: string, version: string) {
    this.db.prepare('DELETE FROM pending_service_updates WHERE target=? AND version=?').run(target, version);
  }

  worktrees() { return this.db.prepare("SELECT w.*, l.base, COALESCE(l.status,'open') status FROM worktrees w LEFT JOIN tree_lifecycle l ON l.tree=w.id ORDER BY w.rowid").all() as unknown as Worktree[]; }
  tree(id: string) { return this.db.prepare("SELECT w.*, l.base, COALESCE(l.status,'open') status FROM worktrees w JOIN session_trees t ON t.tree=w.id LEFT JOIN tree_lifecycle l ON l.tree=w.id WHERE t.sessionId=?").get(id) as unknown as Worktree | undefined; }
  projectAt(projectId: string, treeId?: string) {
    const project = this.project(projectId);
    if (!treeId) return project;
    const tree = this.db.prepare('SELECT cwd FROM worktrees WHERE id=? AND projectId=?').get(treeId, projectId);
    if (!tree) throw new Error('工作树与项目不匹配。');
    return {...project, cwd: String(tree.cwd)};
  }
  effectiveProject(id: string) { return this.projectAt(this.session(id).projectId, this.tree(id)?.id); }

  inbox(): InboxItem[] {
    return this.questionState().inbox;
  }

  private questionState() {
    if (this.questionCache) return this.questionCache;
    const inbox: InboxItem[] = [];
    const answers = new Map<number, [string, string][]>();
    const missingChoices = new Set(this.db.prepare(`SELECT DISTINCT sessionId FROM messages m
      LEFT JOIN message_questions q ON q.messageId=m.id WHERE ${questionCalls} AND q.messageId IS NULL AND ${currentContext}`).all().map(row => String(row.sessionId)));
    const rows = this.db.prepare(`SELECT m.id,m.sessionId,m.msgKey,m.time,q.data,q.dismissed,q.nativeTurn,${messageContext} AS contextId,${currentContext} AS active
      FROM message_questions q JOIN messages m ON m.id=q.messageId ORDER BY q.messageId`).all();
    if (rows.length) {
      const followUp = this.db.prepare(`SELECT 1 FROM messages WHERE sessionId=? AND id>? AND kind='user'
        AND body NOT GLOB '${replyStart}*' LIMIT 1`);
      const answered = new Map<string, string>();
      for (const row of this.db.prepare(`SELECT sessionId,body,${messageContext} AS contextId FROM messages m WHERE ${questionReplies} ORDER BY sessionId,id`).all()) {
        for (const answer of readAnswers(String(row.body))) answered.set(JSON.stringify([row.sessionId,row.contextId,answer.questionItemId]), answer.answer);
      }
      for (const row of rows) {
        const item = String(row.msgKey).match(/(?:^|\/)ai:([^/]+)$/u)?.[1];
        if (!item) continue;
        if (row.active && !row.nativeTurn && !/^remote\/history\/[^/]+\/ai:/.test(String(row.msgKey))) missingChoices.add(String(row.sessionId));
        const qs: Question[] = JSON.parse(String(row.data));
        const replies: [string, string][] = [];
        let pending: Question | undefined;
        qs.forEach((question, i) => {
          const key = questionItemKey(item, i);
          const reply = answered.get(JSON.stringify([row.sessionId, row.contextId, key]));
          if (reply !== undefined) replies.push([key, reply]);
          else pending ??= question;
        });
        if (replies.length) answers.set(Number(row.id), replies);
        if (row.active && pending && !row.dismissed) inbox.push({
          sessionId: String(row.sessionId), anchor: 'question-' + row.id, title: pending.title, questionKey: String(row.msgKey),
          askedAt: Number(row.time), hasFollowUp: !!followUp.get(row.sessionId, row.id),
        });
      }
    }
    return this.questionCache = { inbox, answers, missingChoices };
  }

  projects() { return this.db.prepare('SELECT * FROM projects ORDER BY rowid').all() as unknown as Project[]; }
  sidebarProjects() {
    return this.db.prepare(`SELECT p.* FROM projects p LEFT JOIN project_order o ON o.projectId=p.id
      ORDER BY o.position NULLS LAST, p.rowid`).all() as unknown as Project[];
  }
  sessions() { return this.db.prepare('SELECT * FROM sessions ORDER BY updatedAt DESC, rowid DESC').all() as unknown as StoredSession[]; }

  project(id: string): Project {
    const p = this.db.prepare('SELECT * FROM projects WHERE id=?').get(id);
    if (!p) throw new Error('项目不存在。');
    return p as unknown as Project;
  }

  session(id: string): StoredSession {
    const s = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
    if (!s) throw new Error('会话不存在。');
    return s as unknown as StoredSession;
  }

  addProject(input: ProjectInput) {
    const p = projectInput(input);
    const id = randomUUID();
    this.db.prepare('INSERT OR IGNORE INTO hosts VALUES(?)').run(p.target);
    this.db.prepare('INSERT INTO projects VALUES (?,?,?,?,?,?)').run(id, p.name, p.target, p.cwd, p.codexBin, p.agyBin);
    return id;
  }

  moveProject(id: string, targetId: string, placement: 'before' | 'after') {
    if (placement !== 'before' && placement !== 'after') throw new Error('无效的项目位置。');
    this.transaction(() => {
      const { target } = this.project(id);
      if (id === targetId) return;
      const ids = this.sidebarProjects().filter(p => p.target === target && p.id !== id).map(p => p.id);
      const index = ids.indexOf(targetId);
      if (index === -1) throw new Error('请在同一台开发机上选择目标项目。');
      ids.splice(placement === 'before' ? index : index + 1, 0, id);
      const update = this.db.prepare(`INSERT INTO project_order(projectId,position) VALUES (?,?)
        ON CONFLICT(projectId) DO UPDATE SET position=excluded.position WHERE position<>excluded.position`);
      ids.forEach((projectId, i) => update.run(projectId, i + 1));
    });
  }

  createSession(projectId: string, provider: Agent, name?: string) {
    this.project(projectId);
    const agent = agentName(provider);
    const id = randomUUID();
    const title = String(name || '').trim().slice(0, 100) || '新会话';
    this.db.prepare('INSERT INTO sessions (id,projectId,agent,title,updatedAt) VALUES (?,?,?,?,?)')
      .run(id, projectId, agent, title, Date.now());
    return id;
  }

  moveSession(id: string, targetId: string, placement: 'before' | 'after') {
    if (placement !== 'before' && placement !== 'after') throw new Error('无效的会话位置。');
    this.transaction(() => {
      const { projectId } = this.session(id);
      if (id === targetId) return;
      const ids = this.db.prepare('SELECT id FROM sessions WHERE projectId=? AND id<>? ORDER BY sidebarPosition')
        .all(projectId, id).map(row => String(row.id));
      const target = ids.indexOf(targetId);
      if (target === -1) throw new Error('请在同一项目中选择目标会话。');
      ids.splice(placement === 'before' ? target : target + 1, 0, id);
      const update = this.db.prepare('UPDATE sessions SET sidebarPosition=? WHERE id=? AND sidebarPosition<>?');
      ids.forEach((sessionId, index) => update.run(index + 1, sessionId, index + 1));
    });
  }

  hasSession(id: string) {
    return !!this.db.prepare('SELECT 1 FROM sessions WHERE id=?').get(id);
  }

  private clearMessages(id: string) {
    this.questionCache = undefined;
    this.db.prepare('DELETE FROM images WHERE messageId IN (SELECT id FROM messages WHERE sessionId=?)').run(id);
    this.db.prepare('DELETE FROM message_questions WHERE messageId IN (SELECT id FROM messages WHERE sessionId=?)').run(id);
    this.db.prepare('DELETE FROM messages WHERE sessionId=?').run(id);
  }

  deleteSession(id: string) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM outbox WHERE sessionId=?').run(id);
      this.removeSessionData(id);
    });
  }

  applyDeletedSessions(target: string, identity: string, removed: DeletedSession[]) {
    const ids = new Set<string>();
    const bound = this.db.prepare('SELECT sessionId FROM replicas WHERE service=? AND remoteId=?');
    const unbound = this.db.prepare(`SELECT s.id FROM sessions s JOIN projects p ON p.id=s.projectId
      LEFT JOIN session_trees t ON t.sessionId=s.id LEFT JOIN worktrees w ON w.id=t.tree
      WHERE p.target=? AND COALESCE(w.cwd,p.cwd)=? AND s.agent=? AND (s.id=? OR s.nativeId=?)
      AND NOT EXISTS(SELECT 1 FROM replicas r WHERE r.sessionId=s.id)`);
    this.transaction(() => {
      for (const item of removed) {
        const replica = bound.get(identity,item.id);
        if (replica) ids.add(String(replica.sessionId));
        for (const row of unbound.all(target,item.cwd,item.agent,item.id,item.nativeId || null)) ids.add(String(row.id));
      }
      for (const id of ids) {
        this.db.prepare('DELETE FROM outbox WHERE sessionId=?').run(id);
        this.removeSessionData(id);
      }
    });
    return [...ids];
  }

  private removeSessionData(id: string, hide = true) {
    if (hide) this.db.prepare(`INSERT OR IGNORE INTO hidden_sessions SELECT p.target,COALESCE(r.remoteId,s.id)
      FROM sessions s JOIN projects p ON p.id=s.projectId LEFT JOIN replicas r ON r.sessionId=s.id WHERE s.id=?`).run(id);
    this.clearMessages(id);
    this.db.prepare('DELETE FROM model_preferences WHERE sessionId=?').run(id);
    this.db.prepare('DELETE FROM replicas WHERE sessionId=?').run(id);
    this.db.prepare("DELETE FROM command_catalogs WHERE json_array_length(scope)=2 AND json_extract(scope,'$[1]')=?").run(id);
    this.db.prepare('DELETE FROM sessions WHERE id=?').run(id);
    this.db.prepare('INSERT OR IGNORE INTO deleted_session_drafts VALUES(?)').run(id);
  }

  deleteProject(id: string, checkSession: (sessionId: string, title: string) => void) {
    return this.transaction(() => {
      const sessions = this.db.prepare('SELECT id,title FROM sessions WHERE projectId=?').all(id) as {id: string; title: string}[];
      for (const session of sessions) checkSession(session.id, session.title);
      const project = this.db.prepare('SELECT target,cwd FROM projects WHERE id=?').get(id);
      if (!project) return [];
      const sameDirectory = this.db.prepare('SELECT 1 FROM projects WHERE id<>? AND target=? AND cwd=?').get(id,project.target,project.cwd);
      for (const session of sessions) this.removeSessionData(session.id, !!sameDirectory);
      this.db.prepare("DELETE FROM model_catalogs WHERE json_extract(scope,'$[0]')=?").run(id);
      this.db.prepare("DELETE FROM command_catalogs WHERE json_extract(scope,'$[0]')=?").run(id);
      this.db.prepare('DELETE FROM tree_lifecycle WHERE tree IN (SELECT id FROM worktrees WHERE projectId=?)').run(id);
      this.db.prepare('DELETE FROM worktrees WHERE projectId=?').run(id);
      if (!sameDirectory) this.db.prepare('INSERT OR IGNORE INTO hidden_projects VALUES(?,?)').run(project.target,project.cwd);
      this.db.prepare('DELETE FROM projects WHERE id=?').run(id);
      return sessions.map(session => session.id);
    });
  }

  saveNativeId(id: string, nativeId: string) {
    if (typeof nativeId !== 'string' || !nativeId) throw new Error('Agent 未返回原生会话 ID。');
    this.db.prepare('UPDATE sessions SET nativeId=? WHERE id=?').run(nativeId, id);
  }

  replica(id: string) {
    return this.db.prepare('SELECT * FROM replicas WHERE sessionId=?').get(id) as Replica | undefined;
  }

  modelPreference(id: string) {
    return this.db.prepare('SELECT model,effort FROM model_preferences WHERE sessionId=?').get(id) as ModelPreference | undefined;
  }

  bind(id: string, remoteId: string, service: string) {
    const current = this.replica(id);
    if (current && (current.service !== service || current.remoteId !== remoteId)) throw new Error('远端服务或账号已改变。请检查项目设置。');
    this.db.prepare('INSERT OR IGNORE INTO replicas(sessionId,remoteId,service) VALUES (?,?,?)').run(id, remoteId, service);
    if (!this.replica(id)) throw new Error('该原生会话已在工作区中打开。');
  }

  mergeHistory(id: string, pages: SyncPage[]) {
    if (pages.some(page => page.session.contextStart)) {
      for (const page of pages) this.applyPage(id, page);
      return;
    }
    const merged = new Map<string, SyncPage['events'][number]['entry']>();
    for (const page of pages) {
      for (const { entry } of page.events) {
        const previous = merged.get(entry.key);
        merged.set(entry.key, { ...entry, body: (entry.append ? previous?.body || '' : '') + entry.body });
      }
    }
    const old = this.history(id).messages;
    const matches = new Set<string>();
    let offset = 0;
    for (const entry of merged.values()) {
      const found = old.findIndex((m, i) => i >= offset && m.kind === entry.kind && m.body === entry.body);
      if (found < 0) continue;
      matches.add(entry.key);
      this.db.prepare('UPDATE messages SET msgKey=? WHERE id=?').run('remote/' + entry.key, old[found].id);
      if (entry.questions?.length) this.saveQuestions(old[found].id, entry.questions, entry.nativeTurn);
      if (entry.progress) this.saveProgress(old[found].id, entry.progress);
      if (entry.fileChanges) this.saveChanges(old[found].id,entry.fileChanges);
      offset = found + 1;
    }
    for (const page of pages) this.applyPage(id, page, matches);
  }

  apply(id: string, page: SyncPage) {
    return this.transaction(() => this.applyPage(id, page));
  }

  applyDirectoryTitle(id: string, title: string, revision: number) {
    const row = this.db.prepare("SELECT revision FROM directory_sync WHERE sessionId=? AND registered=1 AND rename=''").get(id);
    if (!row || Number(row.revision) > revision) return false;
    if (Number(row.revision) < revision)
      this.db.prepare('UPDATE directory_sync SET revision=? WHERE sessionId=?').run(revision,id);
    return !!title && !!this.db.prepare('UPDATE sessions SET title=? WHERE id=? AND title<>?').run(title,id,title).changes;
  }

  applyPage(id: string, page: SyncPage, existing?: Set<string>) {
    const replica = this.replica(id);
    if (!replica) throw new Error('找不到会话的远端记录。');
    if (page.session.seq < replica.cursor) return false;
    let cursor = replica.cursor;
    const s = page.session;
    const directoryOwnsTitle = !!page.directoryRevision &&
      !!this.db.prepare("SELECT 1 FROM directory_sync WHERE sessionId=? AND (registered=1 OR rename<>'')").get(id);
    if (s.contextStart && s.contextStart > cursor && s.contextStart !== JSON.parse(replica.meta).contextStart) {
      this.questionCache = undefined;
      this.db.prepare(`UPDATE messages AS m SET revision=? WHERE sessionId=? AND ${currentContext}
        AND id IN (SELECT messageId FROM message_questions WHERE dismissed=0)`).run(++this.revision, id);
      this.db.prepare("UPDATE sessions SET nativeId=NULL, title=COALESCE(NULLIF(?,''), title) WHERE id=?").run(directoryOwnsTitle ? '' : s.contextTitle || '', id);
      this.db.prepare('DELETE FROM session_handoffs WHERE sessionId=?').run(id);
      this.db.prepare('DELETE FROM commit_reviews WHERE reviewer=? AND result IS NULL').run(id);
      this.db.prepare("DELETE FROM command_catalogs WHERE json_array_length(scope)=2 AND json_extract(scope,'$[1]')=?").run(id);
    }
    const review = this.db.prepare('SELECT base,head FROM commit_reviews WHERE reviewer=? AND result IS NULL').get(id);
    for (const { seq, entry } of page.events) {
      if (seq <= cursor) continue;
      if (seq !== cursor + 1) throw new Error('事件序号不连续。');
      if (entry.kind === 'state') {
        const state: Partial<TurnState> = review || seq < (s.contextStart ?? 0) ? JSON.parse(entry.body || '{}') : {};
        if (seq === s.contextStart || seq === state.contextStart) {
          this.questionCache = undefined;
          this.entry(id, { key: 'context/' + seq, kind: 'notice', body: '已重置上下文。以上消息保留在聊天记录中，不会自动发给 Agent。', time: entry.time });
        }
        if (review && state.state === 'idle' && state.outcome === 'completed' && state.turn) {
          this.db.prepare(`UPDATE commit_reviews SET result=(SELECT body FROM messages WHERE sessionId=?
            AND kind='assistant' AND instr(msgKey,?)=1 AND body!='' ORDER BY id DESC LIMIT 1)
            WHERE reviewer=? AND result IS NULL AND EXISTS(SELECT 1 FROM messages
              WHERE sessionId=? AND msgKey=? AND instr(body,?)>0)`).run(id, 'remote/' + state.turn + '/', id,
              id, 'remote/' + state.turn + '/user', 'git diff ' + review.base + '...' + review.head);
        }
        cursor = seq;
        continue;
      }
      if (existing?.has(entry.key)) { cursor = seq; continue; }
      const messageId = this.entry(id, { ...entry, key: 'remote/' + entry.key });
      if (entry.questions?.length) this.saveQuestions(messageId, entry.questions, entry.nativeTurn);
      if (entry.progress) this.saveProgress(messageId, entry.progress);
      if (entry.fileChanges) this.saveChanges(messageId, entry.fileChanges);
      for (const img of entry.images || []) {
        this.db.prepare('INSERT INTO images VALUES (?,?,?,?,?)')
          .run(randomUUID(), messageId, img.name, img.mime, Buffer.from(img.data, 'base64'));
      }
      if (entry.kind === 'user' && !directoryOwnsTitle) {
        const title = entry.body.replace(/\s+/g, ' ').trim().slice(0,48) || '图片会话';
        this.db.prepare("UPDATE sessions SET title=? WHERE id=? AND title='新会话'").run(title, id);
      }
      this.db.prepare('UPDATE sessions SET updatedAt=? WHERE id=?').run(entry.time, id);
      cursor = seq;
    }
    const meta = JSON.stringify({ fixId: s.fixId, fixMain: s.fixMain, fixPhase: s.fixPhase, contextStart: s.contextStart, state: s.state, outcome: s.outcome, turn: s.turn, nativeTurn: s.nativeTurn, compacting: s.compacting, requests: s.requests || [], queue: s.queue, queuePaused: s.queuePaused, queueReason: s.queueReason, goalNeedsResume: s.goalNeedsResume, imported: s.imported, serviceTier: s.serviceTier, codexStatus: s.codexStatus, agyStatus: s.agyStatus, model: s.model, effort: s.effort });
    if (s.model && s.turn) this.db.prepare('DELETE FROM model_preferences WHERE sessionId=? AND operation=? AND model=? AND effort=?').run(id, s.turn, s.model, s.effort || '');
    if (s.nativeId && this.session(id).nativeId !== s.nativeId) this.saveNativeId(id, s.nativeId);
    const changed = cursor !== replica.cursor || meta !== replica.meta;
    if (changed) this.db.prepare('UPDATE replicas SET cursor=?,meta=? WHERE sessionId=?').run(cursor, meta, id);
    const titleChanged = directoryOwnsTitle && this.applyDirectoryTitle(id,page.directoryTitle || '',page.directoryRevision!);
    return changed || titleChanged;
  }

  entry(sessionId: string, { key = randomUUID(), kind, label = '', body = '', append = false, time = Date.now() }: Entry) {
    if (kind === 'user' || (kind === 'assistant' && /(?:^|\/)ai:call_/.test(key))) this.questionCache = undefined;
    const record = this.db.prepare(`
      INSERT INTO messages(sessionId,msgKey,kind,label,body,time,revision) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(sessionId,msgKey) DO UPDATE SET label=excluded.label,
        body=CASE WHEN ? THEN messages.body || excluded.body ELSE excluded.body END, revision=excluded.revision
      RETURNING id
    `).get(sessionId, key, kind, label, body, time, ++this.revision, Number(append));
    return record!.id as number;
  }

  private saveProgress(id: number, items: NonNullable<Entry['progress']>) {
    this.db.prepare('INSERT OR REPLACE INTO message_progress VALUES(?,?)').run(id, JSON.stringify(items));
  }

  saveChanges(messageId: number, files: NonNullable<Entry['fileChanges']>) {
    this.db.prepare('INSERT OR REPLACE INTO message_changes VALUES(?,?)').run(messageId, JSON.stringify(files));
  }

  saveQuestions(messageId: number, questions: Question[], nativeTurn?: string) {
    this.questionCache = undefined;
    this.db.prepare(`INSERT INTO message_questions(messageId,data,nativeTurn) VALUES(?,?,?) ON CONFLICT(messageId)
      DO UPDATE SET data=excluded.data,nativeTurn=COALESCE(excluded.nativeTurn,nativeTurn)`).run(messageId, JSON.stringify(questions), nativeTurn || null);
  }

  dismissQuestion(sessionId: string, questionKey: string) {
    return this.transaction(() => {
      const row = this.db.prepare(`UPDATE message_questions SET dismissed=1 WHERE dismissed=0 AND messageId=(
        SELECT id FROM messages WHERE sessionId=? AND msgKey=?) RETURNING messageId`).get(sessionId, questionKey);
      if (!row) return false;
      this.db.prepare('UPDATE messages SET revision=? WHERE id=?').run(++this.revision, row.messageId);
      this.questionCache = undefined;
      return true;
    });
  }

  restoreQuestions(id: string, items: QuestionHistory[]) {
    return this.transaction(() => {
      let changed = false;
      const messages = this.db.prepare(`SELECT m.id,m.msgKey,q.data FROM messages m LEFT JOIN message_questions q ON q.messageId=m.id
        WHERE m.sessionId=? AND m.kind='assistant' AND q.nativeTurn IS NULL AND ${currentContext}`).all(id) as {id: number; msgKey: string; data: string | null}[];
      const questions = new Map(items.map(item => [item.itemId, item]));
      for (const row of messages) {
        const key = row.msgKey.match(/(?:^|\/)ai:([^/]+)$/)?.[1];
        const item = key ? questions.get(key) : undefined;
        if (!item?.questions.length || (row.data && !item.nativeTurn)) continue;
        this.saveQuestions(row.id, item.questions, item.nativeTurn);
        this.db.prepare('UPDATE messages SET revision=? WHERE id=?').run(++this.revision, row.id);
        changed = true;
      }
      return changed;
    });
  }

  history(id: string, after = 0, scope: 'all' | 'current' | 'reports' = 'all') {
    this.session(id);
    const reports = scope === 'reports' ? " AND (c.changes IS NOT NULL OR (m.kind='tool' AND m.label LIKE '修改文件%'))" : '';
    const context = scope === 'all' ? '' : ' AND ' + currentContext;
    return { messages: this.readMessages(id, 'revision>?' + context + reports, after), revision: this.revision };
  }

  historyPage(id: string, action: PageAction, current?: MessageWindow) {
    this.session(id);
    const ids = messageRange(this.db, id, action, current);
    const first = ids[0] ?? 0, last = ids.at(-1) ?? 0;
    const window = {
      first, last, revision: this.revision,
      hasOlder: !!this.db.prepare('SELECT 1 FROM messages WHERE sessionId=? AND id<? LIMIT 1').get(id, first),
      hasNewer: !!this.db.prepare('SELECT 1 FROM messages WHERE sessionId=? AND id>? LIMIT 1').get(id, last),
    };
    const messages = this.readMessages(id, 'm.id BETWEEN ? AND ? AND (m.id<? OR m.id>? OR revision>?)',
      first, last, current?.first ?? 0, current?.last ?? 0, current?.revision ?? 0);
    const questions = this.questionState();
    const answers = ids.filter(key => questions.answers.has(key)).map(key => [key, questions.answers.get(key)!] as const);
    const pending = questions.inbox.filter(item => item.sessionId === id);
    const question = pending.at(-1)?.anchor;
    const earlierQuestions = pending.filter(item => item.hasFollowUp).map(item => item.anchor);
    const timeline = timelineChanges(this.db, id, current?.revision);
    return { window, messages, timeline, answers, question, earlierQuestions, missingChoices: questions.missingChoices.has(id) };
  }

  setMessageBookmark(id: string, messageId: number, enabled: boolean) {
    this.transaction(() => {
      const updated = this.db.prepare("UPDATE messages SET revision=? WHERE sessionId=? AND id=? AND kind='user'")
        .run(++this.revision, id, messageId);
      if (!updated.changes) throw new Error('找不到这条消息。');
      if (enabled) this.db.prepare('INSERT OR IGNORE INTO message_bookmarks VALUES(?)').run(messageId);
      else this.db.prepare('DELETE FROM message_bookmarks WHERE messageId=?').run(messageId);
    });
  }

  searchHistory(id: string, options: SearchOptions) {
    this.session(id);
    return searchMessages(this.db, id, options);
  }

  promptBefore(id: string, before = Number.MAX_SAFE_INTEGER) {
    const rows = this.db.prepare("SELECT id,body FROM messages WHERE sessionId=? AND kind='user' AND id<? ORDER BY id DESC");
    for (const row of rows.iterate(id, before)) {
      const body = String(row.body);
      if (body.trim() && !readAnswers(body).length) return { id: Number(row.id), body };
    }
  }

  quoteSources(id: string, ids: number[], source = id) {
    if (source !== id && !this.db.prepare(`SELECT 1 FROM sessions a JOIN sessions b ON a.projectId=b.projectId
      WHERE a.id=? AND b.id=? AND a.agent<>b.agent`).get(id, source)) return [];
    const query = this.db.prepare(`SELECT id,time,kind,substr(body,1,100) AS body FROM messages
      WHERE sessionId=? AND id=? AND kind IN ('assistant','tool','error')`);
    return ids.map(key => query.get(source, key)).filter(Boolean) as unknown as Pick<Message, 'id' | 'time' | 'kind' | 'body'>[];
  }

  private readMessages(id: string, condition: string, ...values: number[]) {
    const rows = this.db.prepare(`SELECT id,msgKey,kind,label,body,time,q.data,q.nativeTurn,
      CASE WHEN q.data IS NOT NULL THEN q.dismissed OR NOT (${currentContext}) END AS dismissed,c.changes,p.progress FROM messages m LEFT JOIN message_progress p ON p.messageId=m.id LEFT JOIN message_changes c ON c.messageId=m.id
      LEFT JOIN message_questions q ON q.messageId=m.id WHERE sessionId=? AND ${condition} ORDER BY id`).all(id, ...values) as unknown as MessageRow[];
    const images = this.db.prepare('SELECT id,name,mime FROM images WHERE messageId=? ORDER BY rowid');
    return rows.map(({msgKey, data, nativeTurn, dismissed, changes, progress, ...fields}): Message => {
      const m: Message = { ...fields, images: images.all(fields.id) as unknown as SavedImage[] };
      if (progress) m.progress = JSON.parse(progress);
      if (changes) m.fileChanges = JSON.parse(changes);
      else if (m.kind === 'tool' && m.label.startsWith('修改文件')) {
        const files = patchFiles(m.body);
        if (files.length) m.fileChanges = files;
        else {
          const chunks = m.body.split(/\n(?=[^+ @\-\n][^\n]*\n@@ )/u);
          m.fileChanges = chunks.flatMap(chunk => {
            const firstLine = chunk.indexOf('\n');
            if (firstLine < 1 || !chunk.slice(firstLine+1).startsWith('@@ ')) return [];
            return [{path:chunk.slice(0,firstLine),diff:chunk.slice(firstLine+1)}];
          });
        }
      }
      const parts = msgKey.split('/');
      if (parts[0] === 'remote' && parts.length > 2) m.originTurn = parts[1] === 'history' ? parts[2] : parts[1];
      if (parts[0] === 'remote' && m.fileChanges && parts[1] !== 'history') {
        const native = /^(?:turn-diff|native-turn):(.+)$/u.exec(parts[2] || '');
        if (native) m.originNativeTurn = native[1];
      }
      if (m.fileChanges) m.itemId = msgKey.match(/\/tool:([^/]+)$/u)?.[1];
      if (m.kind === 'assistant') m.itemId = msgKey.match(/(?:^|\/)ai:([^/]+)$/)?.[1];
      if (data) {
        m.questions = JSON.parse(data);
        m.questionKey = msgKey;
        m.questionsClosed = !!dismissed;
        const imported = /^remote\/history\/([^/]+)\/ai:/.exec(msgKey);
        m.originNativeTurn = nativeTurn || imported?.[1];
      }
      return m;
    });
  }

  image(id: string) {
    const row = this.db.prepare('SELECT mime,bytes FROM images WHERE id=?').get(id);
    if (!row) throw new Error('图片不存在。');
    return `data:${row.mime};base64,${Buffer.from(row.bytes as Uint8Array).toString('base64')}`;
  }

  close() { this.db.close(); }
}
