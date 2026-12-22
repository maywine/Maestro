import type { Agent, DirectorySession } from './types.ts';
import type { Store } from './store.ts';
import type { Connection } from './rpc.ts';

type HostConnection = { identity: string; rpc: Connection };
type Publication = { localId: string; entry: DirectorySession };

export class SessionDirectory {
  readonly blockedFixes = new Map<string, {id:string;cwd:string;issue:string;service:string}[]>();
  private readonly reads = new Map<string, Promise<void>>();
  private readonly next = new Map<string, number>();
  private readonly cursors = new Map<string, { identity: string; revision: number }>();
  private readonly unsupported = new Map<string, Connection>();
  private closed = false;
  private store: Store;
  private connect: (host: { target: string }) => Promise<HostConnection>;
  private changed: (removed?: string[]) => void;
  private openLegacy: (input: { projectId: string; agent: Agent; nativeId: string; title: string; treeId?: string }, localId: string) => Promise<unknown>;
  private legacyRetries = new Map<string, number>();

  constructor(store: Store, connect: (host: { target: string }) => Promise<HostConnection>, changed: (removed?: string[]) => void, openLegacy: SessionDirectory['openLegacy']) {
    this.store = store;
    this.connect = connect;
    this.changed = changed;
    this.openLegacy = openLegacy;
  }

  resume(target: string) {
    if (!this.reads.has(target)) this.next.delete(target);
  }

  refresh(retries?: ReadonlyMap<string, {retryAt: number}>) {
    for (const target of this.store.hosts()) {
      const due = retries?.get(target)?.retryAt ?? this.next.get(target) ?? 0;
      if (this.closed || this.reads.has(target) || Date.now() < due) continue;
      this.next.set(target, Date.now() + 3500);
      const work = this.sync(target).catch(() => {
        this.next.set(target, Date.now() + 5000);
      }).finally(() => this.reads.delete(target));
      this.reads.set(target, work);
    }
  }

  async refreshNow(target: string) {
    await this.reads.get(target);
    this.invalidate(target);
    this.refresh();
    await this.reads.get(target);
  }

  async flushWrites() {
    const targets = this.store.db.prepare(`SELECT DISTINCT p.target FROM sessions s JOIN projects p ON p.id=s.projectId
      LEFT JOIN replicas r ON r.sessionId=s.id LEFT JOIN directory_sync d ON d.sessionId=s.id
      WHERE (r.service IS NOT NULL OR s.nativeId IS NULL) AND (COALESCE(d.registered,0)=0 OR d.rename<>'')`).all();
    if (!targets.length) return;
    let timer: NodeJS.Timeout | undefined;
    const writes = targets.map(async row => {
      const target = String(row.target);
      await this.reads.get(target);
      if (this.closed) return;
      this.next.delete(target);
      this.refresh();
      await this.reads.get(target);
    });
    try {
      await Promise.race([Promise.allSettled(writes), new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
    } finally { clearTimeout(timer); }
  }

  async shutdown() {
    this.closed = true;
    await Promise.allSettled(this.reads.values());
  }

  invalidate(target: string) {
    this.cursors.delete(target);
    this.next.delete(target);
  }

  private publications(target: string, identity: string): Publication[] {
    const locals = this.store.db.prepare(`SELECT s.id,s.agent,s.title,s.projectId,r.remoteId,r.cursor,r.meta,d.rename
      FROM sessions s JOIN projects p ON s.projectId=p.id LEFT JOIN replicas r ON s.id=r.sessionId
      LEFT JOIN directory_sync d ON s.id=d.sessionId WHERE p.target=? AND (r.service=? OR (r.service IS NULL AND s.nativeId IS NULL))
      AND (COALESCE(d.registered,0)=0 OR d.rename<>'')`).all(target, identity);
    return locals.map(row => {
      const localId = String(row.id);
      const { name,cwd,codexBin,agyBin } = this.store.project(String(row.projectId));
      const tree = this.store.tree(localId);
      return { localId, entry: {
        id: String(row.remoteId || localId), owner: !row.remoteId || row.remoteId === localId, agent: row.agent as Agent, title: String(row.title),
        project: { name,cwd,codexBin,agyBin }, rename: String(row.rename || ''),
        cursor: Number(row.cursor || 0), existingOnly: !!row.cursor || (!!row.meta && row.meta !== '{}'),
        tree: tree && { id:tree.id, cwd:tree.cwd, branch:tree.branch, base:tree.base, status:tree.status },
      }};
    });
  }

  private async sync(target: string) {
    const { rpc, identity } = await this.connect({ target });
    if (this.closed || this.unsupported.get(target) === rpc) return;
    const cursor = this.cursors.get(target);
    const publications = this.publications(target, identity);
    const response = await rpc.request('sessionDirectory', {
      after: cursor?.identity === identity ? cursor.revision : 0,
      directory: publications.map(p => p.entry),
    }, 15000, 'reject').catch(error => {
      if (error?.remote && (error.code === -32601 || (error.code === -32000 && error.message === '未知的服务请求'))) {
        this.unsupported.set(target, rpc);
        return;
      }
      throw error;
    });
    if (!response || this.closed) return;
    const blocked=(response.blockedFixes??[]).map(f=>({...f,service:identity}));
    if(JSON.stringify(blocked)!==JSON.stringify(this.blockedFixes.get(target)??[])){
      this.blockedFixes.set(target,blocked);
      this.changed();
    }
    if (response.deleted?.length) {
      const removed = this.store.applyDeletedSessions(target, identity, response.deleted);
      if (removed.length) this.changed(removed);
    }
    const legacy = this.store.db.prepare(`SELECT s.id,s.projectId,s.agent,s.nativeId,s.title,t.tree FROM sessions s
      JOIN projects p ON p.id=s.projectId LEFT JOIN session_trees t ON t.sessionId=s.id
      WHERE p.target=? AND s.nativeId IS NOT NULL AND NOT EXISTS(SELECT 1 FROM replicas r WHERE r.sessionId=s.id)`).all(target);
    for (const row of legacy) {
      if (this.closed) return;
      const id = String(row.id);
      if (!this.store.hasSession(id) || Date.now() < (this.legacyRetries.get(id) || 0)) continue;
      this.legacyRetries.set(id, Date.now() + 60000);
      try {
        await this.openLegacy({ projectId: String(row.projectId), agent: row.agent as Agent, nativeId: String(row.nativeId),
          title: String(row.title), treeId: row.tree ? String(row.tree) : undefined }, id);
        this.legacyRetries.delete(id);
      } catch (error) {
        if (this.closed) return;
        if (error instanceof Error && 'remote' in error && error.remote && error.message === '此 Maestro 会话已从开发机删除' &&
            this.store.hasSession(id) && !this.store.replica(id) && this.store.session(id).nativeId === row.nativeId) {
          this.store.deleteSession(id);
          this.legacyRetries.delete(id);
          this.changed([id]);
        }
      }
    }
    if (this.closed) return;
    const sent = new Map(publications.map(p => [p.entry.id, p]));
    let changed = false;
    this.store.transaction(() => {
      for (const entry of response.sessions || []) {
        if (this.apply(target, identity, entry, response.revision, sent.get(entry.id))) changed = true;
      }
    });
    if (cursor === this.cursors.get(target)) this.cursors.set(target, { identity, revision: response.revision });
    if (changed) this.changed();
  }

  private apply(target: string, identity: string, entry: DirectorySession, revision: number, publication?: Publication) {
    const db = this.store.db;
    const replica = db.prepare('SELECT sessionId FROM replicas WHERE service=? AND remoteId=?').get(identity, entry.id);
    let local = String(replica?.sessionId || publication?.localId || '');
    let changed = false;
    if (local && !this.store.hasSession(local)) return false;
    const tree = entry.tree;
    const attachTree = tree && local && !this.store.tree(local);
    if (!local || attachTree) {
      if (!local && (db.prepare('SELECT 1 FROM hidden_sessions WHERE target=? AND remoteId=?').get(target, entry.id) ||
          db.prepare('SELECT 1 FROM hidden_projects WHERE target=? AND cwd=?').get(target, entry.project.cwd))) return false;
      const projects = this.store.projects().filter(project => project.target === target);
      const root = projects.find(project => project.cwd === entry.project.cwd);
      const knownTree = this.store.worktrees().find(t => (tree ? t.id === tree.id : !entry.claimed && t.cwd === entry.project.cwd) &&
        projects.some(project => project.id === t.projectId));
      const projectId = knownTree?.projectId || root?.id || this.store.addProject({ ...entry.project, target });
      if (!local) local = this.store.createSession(projectId, entry.agent, entry.title);
      else db.prepare('UPDATE sessions SET projectId=? WHERE id=?').run(projectId,local);
      if (tree) {
        db.prepare('INSERT OR IGNORE INTO worktrees VALUES(?,?,?,?)').run(tree.id, projectId, tree.cwd, tree.branch);
        if (this.store.projectAt(projectId, tree.id).cwd !== tree.cwd) throw new Error('共享工作树目录与本机记录不同。');
        db.prepare('INSERT OR IGNORE INTO tree_lifecycle(tree,base,status) VALUES(?,?,?)').run(tree.id,tree.base || '',tree.status || 'open');
      }
      const treeId = tree?.id || knownTree?.id;
      if (treeId) db.prepare('INSERT INTO session_trees VALUES(?,?)').run(local, treeId);
      changed = true;
    }
    if (tree?.status === 'cleaned') {
      const cleaned = db.prepare("UPDATE tree_lifecycle SET status='cleaned' WHERE tree=? AND status<>'cleaned'").run(tree.id);
      changed ||= !!cleaned.changes;
    }
    this.store.bind(local, entry.id, identity);
    if (changed || publication)
      db.prepare('INSERT OR IGNORE INTO directory_sync(sessionId,registered) VALUES(?,1)').run(local);
    if (publication) db.prepare("UPDATE directory_sync SET registered=1,rename='' WHERE sessionId=? AND rename=?")
      .run(local, publication.entry.rename || '');
    return this.store.applyDirectoryTitle(local, entry.title, revision) || changed;
  }
}
