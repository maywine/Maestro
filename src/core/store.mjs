import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { agentName, projectInput } from './input.mjs';

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, target TEXT NOT NULL, cwd TEXT NOT NULL,
        codexBin TEXT NOT NULL, agyBin TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), agent TEXT NOT NULL,
        title TEXT NOT NULL, nativeId TEXT, updatedAt INTEGER NOT NULL, busy INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id),
        msgKey TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, body TEXT NOT NULL,
        time INTEGER NOT NULL, revision INTEGER NOT NULL, UNIQUE(sessionId, msgKey)
      );
      CREATE INDEX IF NOT EXISTS messages_revision ON messages(sessionId, revision);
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
      CREATE TABLE IF NOT EXISTS deleted_session_drafts (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS model_catalogs (scope TEXT PRIMARY KEY, models TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS command_catalogs (scope TEXT PRIMARY KEY, commands TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS message_questions (messageId INTEGER PRIMARY KEY REFERENCES messages(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_preferences (
        sessionId TEXT PRIMARY KEY REFERENCES sessions(id), model TEXT NOT NULL, effort TEXT NOT NULL, operation TEXT
      );
    `);
    this.revision = this.db.prepare('SELECT COALESCE(MAX(revision), 0) AS rev FROM messages').get().rev;
    this.transaction(() => {
      for (const { id } of this.db.prepare('SELECT id FROM sessions WHERE busy=1').all()) {
        this.entry(id, { kind: 'notice', body: '上次连接已中断。请在继续前确认远端任务的执行情况。' });
        this.db.prepare('UPDATE sessions SET busy=0 WHERE id=?').run(id);
      }
    });
  }

  transaction(fn) {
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

  projects() { return this.db.prepare('SELECT * FROM projects ORDER BY rowid').all(); }
  sessions() { return this.db.prepare('SELECT * FROM sessions ORDER BY updatedAt DESC, rowid DESC').all(); }

  project(id) {
    const p = this.db.prepare('SELECT * FROM projects WHERE id=?').get(id);
    if (!p) throw new Error('项目不存在。');
    return p;
  }

  session(id) {
    const s = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
    if (!s) throw new Error('会话不存在。');
    return s;
  }

  addProject(input) {
    const p = projectInput(input);
    const id = randomUUID();
    this.db.prepare('INSERT INTO projects VALUES (?,?,?,?,?,?)').run(id, p.name, p.target, p.cwd, p.codexBin, p.agyBin);
    return id;
  }

  createSession(projectId, provider, name) {
    this.project(projectId);
    const agent = agentName(provider);
    const id = randomUUID();
    const title = String(name || '').trim().slice(0, 100) || '新会话';
    this.db.prepare('INSERT INTO sessions (id,projectId,agent,title,updatedAt) VALUES (?,?,?,?,?)')
      .run(id, projectId, agent, title, Date.now());
    return id;
  }

  hasSession(id) {
    return !!this.db.prepare('SELECT 1 FROM sessions WHERE id=?').get(id);
  }

  deleteSession(id) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM images WHERE messageId IN (SELECT id FROM messages WHERE sessionId=?)').run(id);
      this.db.prepare('DELETE FROM message_questions WHERE messageId IN (SELECT id FROM messages WHERE sessionId=?)').run(id);
      this.db.prepare('DELETE FROM messages WHERE sessionId=?').run(id);
      this.db.prepare('DELETE FROM model_preferences WHERE sessionId=?').run(id);
      this.db.prepare('DELETE FROM replicas WHERE sessionId=?').run(id);
      this.db.prepare("DELETE FROM command_catalogs WHERE json_array_length(scope)=2 AND json_extract(scope,'$[1]')=?").run(id);
      this.db.prepare('DELETE FROM sessions WHERE id=?').run(id);
      this.db.prepare('INSERT OR IGNORE INTO deleted_session_drafts VALUES(?)').run(id);
    });
  }

  saveNativeId(id, nativeId) {
    if (typeof nativeId !== 'string' || !nativeId) throw new Error('Agent 未返回原生会话 ID。');
    this.db.prepare('UPDATE sessions SET nativeId=? WHERE id=?').run(nativeId, id);
  }

  replica(id) {
    return this.db.prepare('SELECT * FROM replicas WHERE sessionId=?').get(id);
  }

  modelPreference(id) {
    return this.db.prepare('SELECT model,effort FROM model_preferences WHERE sessionId=?').get(id);
  }

  bind(id, remoteId, service) {
    const current = this.replica(id);
    if (current && (current.service !== service || current.remoteId !== remoteId)) throw new Error('远端服务或账号已改变。请检查项目设置。');
    this.db.prepare('INSERT OR IGNORE INTO replicas(sessionId,remoteId,service) VALUES (?,?,?)').run(id, remoteId, service);
    if (!this.replica(id)) throw new Error('该原生会话已在工作区中打开。');
  }

  mergeHistory(id, pages) {
    const merged = new Map();
    for (const page of pages) {
      for (const { entry } of page.events) {
        const previous = merged.get(entry.key);
        merged.set(entry.key, { ...entry, body: (entry.append ? previous?.body || '' : '') + entry.body });
      }
    }
    const old = this.history(id).messages;
    const matches = new Set();
    let offset = 0;
    for (const entry of merged.values()) {
      const found = old.findIndex((m, i) => i >= offset && m.kind === entry.kind && m.body === entry.body);
      if (found < 0) continue;
      matches.add(entry.key);
      this.db.prepare('UPDATE messages SET msgKey=? WHERE id=?').run('remote/' + entry.key, old[found].id);
      if (entry.questions?.length) this.saveQuestions(old[found].id, entry.questions);
      offset = found + 1;
    }
    for (const page of pages) this.applyPage(id, page, matches);
  }

  apply(id, page) {
    return this.transaction(() => this.applyPage(id, page));
  }

  applyPage(id, page, existing) {
    const replica = this.replica(id);
    let cursor = replica.cursor;
    for (const { seq, entry } of page.events) {
      if (seq <= cursor) continue;
      if (seq !== cursor + 1) throw new Error('事件序号不连续。');
      if (entry.kind === 'state' || existing?.has(entry.key)) { cursor = seq; continue; }
      const messageId = this.entry(id, { ...entry, key: 'remote/' + entry.key });
      if (entry.questions?.length) this.saveQuestions(messageId, entry.questions);
      for (const img of entry.images || []) {
        this.db.prepare('INSERT INTO images VALUES (?,?,?,?,?)')
          .run(randomUUID(), messageId, img.name, img.mime, Buffer.from(img.data, 'base64'));
      }
      if (entry.kind === 'user') {
        const title = entry.body.replace(/\s+/g, ' ').trim().slice(0,48) || '图片会话';
        this.db.prepare("UPDATE sessions SET title=? WHERE id=? AND title='新会话'").run(title, id);
      }
      this.db.prepare('UPDATE sessions SET updatedAt=? WHERE id=?').run(entry.time, id);
      cursor = seq;
    }
    const s = page.session;
    const meta = JSON.stringify({ state: s.state, outcome: s.outcome, turn: s.turn, nativeTurn: s.nativeTurn, compacting: s.compacting, requests: s.requests || [], imported: s.imported, codexStatus: s.codexStatus, model: s.model, effort: s.effort });
    if (s.model) this.db.prepare('DELETE FROM model_preferences WHERE sessionId=? AND operation=? AND model=? AND effort=?').run(id, s.turn, s.model, s.effort || '');
    if (s.nativeId && this.session(id).nativeId !== s.nativeId) this.saveNativeId(id, s.nativeId);
    const changed = cursor !== replica.cursor || meta !== replica.meta;
    if (changed) this.db.prepare('UPDATE replicas SET cursor=?,meta=? WHERE sessionId=?').run(cursor, meta, id);
    return changed;
  }

  entry(sessionId, { key = randomUUID(), kind, label = '', body = '', append = false, time = Date.now() }) {
    const record = this.db.prepare(`
      INSERT INTO messages(sessionId,msgKey,kind,label,body,time,revision) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(sessionId,msgKey) DO UPDATE SET label=excluded.label,
        body=CASE WHEN ? THEN messages.body || excluded.body ELSE excluded.body END, revision=excluded.revision
      RETURNING id
    `).get(sessionId, key, kind, label, body, time, ++this.revision, Number(append));
    return record.id;
  }

  saveQuestions(messageId, questions) {
    this.db.prepare('INSERT OR REPLACE INTO message_questions VALUES(?,?)').run(messageId, JSON.stringify(questions));
  }

  restoreQuestions(id, items) {
    return this.transaction(() => {
      let changed = false;
      const messages = this.db.prepare(`SELECT id,msgKey FROM messages WHERE sessionId=? AND kind='assistant'
        AND NOT EXISTS (SELECT 1 FROM message_questions WHERE messageId=messages.id)`).all(id);
      const questions = new Map(items.map(item => [item.itemId, item.questions]));
      for (const row of messages) {
        const list = questions.get(row.msgKey.match(/(?:^|\/)ai:([^/]+)$/)?.[1]);
        if (!list?.length) continue;
        this.saveQuestions(row.id, list);
        this.db.prepare('UPDATE messages SET revision=? WHERE id=?').run(++this.revision, row.id);
        changed = true;
      }
      return changed;
    });
  }

  history(id, after = 0) {
    this.session(id);
    const messages = this.db.prepare(`SELECT id,msgKey,kind,label,body,time,q.data FROM messages m
      LEFT JOIN message_questions q ON q.messageId=m.id WHERE sessionId=? AND revision>? ORDER BY id`).all(id, after);
    const images = this.db.prepare('SELECT id,name,mime FROM images WHERE messageId=? ORDER BY rowid');
    for (const m of messages) {
      if (m.kind === 'assistant') m.itemId = m.msgKey.match(/(?:^|\/)ai:([^/]+)$/)?.[1];
      if (m.data) {
        m.questions = JSON.parse(m.data);
        const live = /^remote\/([^/]+)\/ai:/.exec(m.msgKey);
        const imported = /^remote\/history\/([^/]+)\/ai:/.exec(m.msgKey);
        if (live) m.originTurn = live[1];
        if (imported) m.originNativeTurn = imported[1];
      }
      delete m.msgKey;
      delete m.data;
      m.images = images.all(m.id);
    }
    return { messages, revision: this.revision };
  }

  image(id) {
    const row = this.db.prepare('SELECT mime,bytes FROM images WHERE id=?').get(id);
    if (!row) throw new Error('图片不存在。');
    return `data:${row.mime};base64,${Buffer.from(row.bytes).toString('base64')}`;
  }

  close() { this.db.close(); }
}
