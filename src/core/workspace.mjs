import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { agentName, directoryPath, messageInput, projectInput, sshTarget } from './input.mjs';
import { connectService, readRemoteDirectory } from './transport.mjs';
import { sessionCommand } from './commands.mjs';

function deletionBlock(state, pending) {
  if (pending) return '正在核对操作回执，请稍后再删除。';
  if (['connecting', 'running', 'waiting', 'stopping', 'recovering'].includes(state)) return '请先结束当前轮次，再删除会话。';
  return '';
}

export class Workspace extends EventEmitter {
  constructor(store, connect = connectService) {
    super();
    this.store = store;
    this.connect = connect;
    this.connections = new Map();
    this.modelReads = new Map();
    this.commandReads = new Map();
    this.offline = new Map();
    this.updates = new Map();
    this.sending = new Set();
    this.nextSync = new Map();
    this.timer = setInterval(() => this.refresh(), 500);
    this.timer.unref();
    this.refresh();
  }

  change(sessionId) {
    this.emit('change', { index: true, sessionId });
  }

  index() {
    return {
      projects: this.store.projects(),
      deletedDrafts: this.store.db.prepare('SELECT id FROM deleted_session_drafts ORDER BY id').all().map(row => row.id),
      sessions: this.store.sessions().map((s) => {
        const replica = this.store.replica(s.id);
        const meta = JSON.parse(replica?.meta || '{}');
        const pending = !!this.store.db.prepare('SELECT 1 FROM outbox WHERE sessionId=?').get(s.id);
        return {
          ...s,
          state: 'idle',
          requests: [],
          imported: !!s.nativeId && !replica?.cursor,
          ...meta,
          ...this.store.modelPreference(s.id),
          offline: this.offline.get(s.id) || '',
          pending,
          deletionBlock: deletionBlock(meta.state, pending),
        };
      }),
    };
  }

  addProject(input) {
    const id = this.store.addProject(input);
    this.change();
    return id;
  }

  editProject({ id, ...input }) {
    const old = this.store.project(id),
      p = projectInput(input);
    if (
      (p.target !== old.target || p.cwd !== old.cwd) &&
      this.store.sessions().some((s) => s.projectId === id)
    ) {
      throw new Error('已有会话使用此地址和目录。请为新位置添加项目。');
    }
    this.store.db
      .prepare('UPDATE projects SET name=?,target=?,cwd=?,codexBin=?,agyBin=? WHERE id=?')
      .run(p.name, p.target, p.cwd, p.codexBin, p.agyBin, id);
    this.change();
    return id;
  }

  async remote(project, expected) {
    if (this.closed) throw new Error('工作区已关闭。');
    let channel = this.connections.get(project.target);
    if (!channel || channel.rpc.error) {
      const rpc = this.connect(project);
      channel = { rpc, hello: rpc.request('hello', {}, 15000) };
      this.connections.set(project.target, channel);
    }
    const identity = await channel.hello;
    if (expected && identity !== expected)
      throw new Error('服务数据卷或 SSH 账号已改变。请恢复原连接，或添加项目并新建会话。');
    return { rpc: channel.rpc, identity };
  }

  async listDirectories({ target, path = '' }) {
    const host = sshTarget(target);
    const directory = path === '' ? '' : directoryPath(path);
    await this.remote({ target: host });
    return readRemoteDirectory(host, directory);
  }

  async probe(input) {
    const project = projectInput(input);
    let remote;
    try {
      remote = await this.remote(project);
    } catch (err) {
      throw new Error('无法通过 SSH 连接 Maestro 服务。' + err.message);
    }
    return remote.rpc.request('probe', { project });
  }

  createSession({ projectId, agent, title }) {
    const id = this.store.createSession(projectId, agent, title);
    this.change();
    return id;
  }

  renameSession({ id, title }) {
    this.store.session(id);
    if (!title?.trim()) throw new Error('请输入会话名称。');
    this.store.db.prepare('UPDATE sessions SET title=? WHERE id=?').run(title.trim().slice(0, 100), id);
    this.change();
  }

  deleteSession(id) {
    if (!this.store.hasSession(id)) return;
    const meta = JSON.parse(this.store.replica(id)?.meta || '{}');
    const pending = this.sending.has(id) || this.store.db.prepare('SELECT 1 FROM outbox WHERE sessionId=?').get(id);
    const blocked = deletionBlock(meta.state, pending);
    if (blocked) throw new Error(blocked);
    this.store.deleteSession(id);
    this.nextSync.delete(id);
    this.offline.delete(id);
    for (const key of this.modelReads.keys()) {
      if (JSON.parse(key)[0] === id) this.modelReads.delete(key);
    }
    this.change();
  }

  clearedDrafts(ids) {
    this.store.transaction(() => {
      const remove = this.store.db.prepare('DELETE FROM deleted_session_drafts WHERE id=?');
      for (const id of ids) remove.run(id);
    });
    this.change();
  }

  async listHistory({ projectId, agent, cursor }) {
    const project = this.store.project(projectId);
    const { rpc } = await this.remote(project);
    return rpc.request('list', { project, agent: agentName(agent), cursor }, 100000);
  }

  async readCodexStatus(id) {
    const session = this.store.session(id), replica = this.store.replica(id);
    if (session.agent !== 'codex' || !session.nativeId || !replica) return;
    const { rpc } = await this.remote(this.store.project(session.projectId), replica.service);
    await rpc.request('readCodexStatus', { id: replica.remoteId }, 100000);
    if (!this.closed && this.store.replica(id)) await this.update(id);
  }

  async readQuestionChoices(id) {
    const s = this.store.session(id), replica = this.store.replica(id);
    if (s.agent !== 'codex' || !s.nativeId || !replica) return;
    const project = this.store.project(s.projectId);
    const { rpc } = await this.remote(project, replica.service);
    const items = await rpc.request('questionHistory', { project, nativeId: s.nativeId, agent: s.agent }, 100000);
    if (!this.closed && this.store.restoreQuestions(id, items)) this.change(id);
  }

  agentSource(id) {
    const { agent, projectId } = this.store.session(id);
    const project = this.store.project(projectId);
    return { agent, project, scope: JSON.stringify([projectId, project.target, project.cwd, agent, project[agent + 'Bin']]) };
  }

  cachedModels(id) {
    const { scope } = this.agentSource(id);
    const row = this.store.db.prepare('SELECT models FROM model_catalogs WHERE scope=?').get(scope);
    return row ? JSON.parse(row.models) : [];
  }

  refreshModels(id) {
    const { agent, project, scope } = this.agentSource(id);
    const key = JSON.stringify([id, scope]);
    if (this.modelReads.has(key)) return this.modelReads.get(key);
    const work = this.remote(project, this.store.replica(id)?.service).then(async ({ rpc }) => {
      const models = await rpc.request('models', { agent, project }, 100000);
      if (!models?.length) throw new Error('当前 Agent 未返回可用模型。');
      if (!this.closed) this.store.db.prepare('INSERT OR REPLACE INTO model_catalogs VALUES(?,?)').run(scope, JSON.stringify(models));
      return models;
    }).catch(error => { this.modelReads.delete(key); throw error; });
    this.modelReads.set(key, work);
    return work;
  }

  commandSource(id) {
    const { agent, project, scope } = this.agentSource(id);
    return { agent, project, scope: agent === 'agy' ? JSON.stringify([scope, id]) : scope };
  }

  cachedCommands(id) {
    const { scope } = this.commandSource(id);
    const row = this.store.db.prepare('SELECT commands FROM command_catalogs WHERE scope=?').get(scope);
    return row ? JSON.parse(row.commands) : [];
  }

  refreshCommands(id) {
    const { agent, project, scope } = this.commandSource(id);
    if (this.commandReads.has(scope)) return this.commandReads.get(scope);
    const replica = this.store.replica(id), remoteId = replica?.remoteId || id;
    const nativeId = this.store.session(id).nativeId || '';
    const work = this.remote(project, replica?.service).then(async ({ rpc, identity }) => {
      const result = await rpc.request('commands', { id: remoteId, project, agent, nativeId }, 100000);
      if (agent === 'agy' && (this.closed || !this.store.hasSession(id))) return [];
      if (agent === 'agy' && result.nativeId) {
        this.store.bind(id, remoteId, identity);
        await this.update(id);
      }
      if (result.error) throw new Error(result.error);
      if (!Array.isArray(result.commands)) throw new Error('远端没有提供命令列表。');
      if (!this.closed && (agent !== 'agy' || this.store.hasSession(id))) this.store.db.prepare('INSERT OR REPLACE INTO command_catalogs VALUES(?,?)')
        .run(scope, JSON.stringify(result.commands));
      return result.commands;
    }).finally(() => this.commandReads.delete(scope));
    this.commandReads.set(scope, work);
    return work;
  }

  selectModel({ id, model, effort = '' }) {
    const option = this.cachedModels(id).find(m => m.id === model);
    if (!option || (effort && !option.efforts.includes(effort))) throw new Error('请选择列表中的模型和推理等级。');
    this.store.db.prepare('INSERT OR REPLACE INTO model_preferences(sessionId,model,effort) VALUES(?,?,?)').run(id, model, effort);
    this.change(id);
  }

  async openHistory({ projectId, agent, nativeId, title }) {
    const project = this.store.project(projectId);
    agentName(agent);
    const { rpc, identity } = await this.remote(project);
    const remoteId = await rpc.request('open', { project, agent, nativeId }, 100000);
    const existing = this.store.db
      .prepare('SELECT sessionId FROM replicas WHERE service=? AND remoteId=?')
      .get(identity, remoteId);
    let id = existing?.sessionId;
    if (!id) {
      const legacy = this.store
        .sessions()
        .find(
          (s) =>
            s.projectId === projectId &&
            s.agent === agent &&
            s.nativeId === nativeId &&
            !this.store.replica(s.id),
        );
      const pages = [];
      if (legacy) {
        let after = 0;
        do {
          const page = await rpc.request('sync', { id: remoteId, after });
          pages.push(page);
          after = page.events.at(-1)?.seq || after;
          if (after >= page.session.seq) break;
        } while (true);
      }
      id = this.store.transaction(() => {
        const duplicate = this.store.db
          .prepare('SELECT sessionId FROM replicas WHERE service=? AND remoteId=?')
          .get(identity, remoteId);
        if (duplicate) return duplicate.sessionId;
        const local = legacy?.id || this.store.createSession(projectId, agent, title);
        this.store.bind(local, remoteId, identity);
        this.store.saveNativeId(local, nativeId);
        if (legacy) this.store.mergeHistory(local, pages);
        return local;
      });
    }
    await this.update(id);
    this.change(id);
    return { id, projectId: this.store.session(id).projectId };
  }

  async queue(method, id, fields) {
    if (this.sending.has(id) || this.store.db.prepare('SELECT 1 FROM outbox WHERE sessionId=?').get(id))
      throw new Error('请等待上一次操作的回执。');
    this.sending.add(id);
    try {
      if (this.updates.has(id)) await this.updates.get(id);
      const s = this.store.session(id),
        project = this.store.project(s.projectId);
      const replica = this.store.replica(id);
      const { identity } = await this.remote(project, replica?.service);
      const meta = JSON.parse(replica?.meta || '{}');
      const payload = {
        id: replica?.remoteId || id,
        project,
        agent: s.agent,
        nativeId: s.nativeId || '',
        turn: meta.turn || '',
        operation: randomUUID(),
        ...fields,
      };
      this.store.transaction(() => {
        this.store.bind(id, payload.id, identity);
        if (payload.preference) this.store.db.prepare('UPDATE model_preferences SET operation=? WHERE sessionId=? AND model=? AND effort=?')
          .run(payload.operation, id, payload.preference.model, payload.preference.effort);
        this.store.db.prepare('INSERT INTO outbox VALUES(?,?,?)').run(id, method, JSON.stringify(payload));
      });
      this.change(id);
      await this.update(id, true);
      if ((Object.hasOwn(fields, 'turn')) && this.store.db.prepare('SELECT 1 FROM outbox WHERE sessionId=?').get(id))
        throw new Error('正在核对发送回执，请在重连后查看本轮记录。');
    } finally {
      this.sending.delete(id);
    }
  }

  send({ id, text, images, confirmed, steerTurn, expectedTurn }) {
    const message = messageInput({ text, images });
    const command = sessionCommand(message.text);
    if (command?.args && (command.name === 'clear' || (command.name === 'compact' && this.store.session(id).agent === 'codex'))) {
      throw new Error('/' + command.name + ' 请单独发送。');
    }
    if (command?.name === 'clear') {
      const session = this.store.session(id);
      const settings = this.store.modelPreference(id) || JSON.parse(this.store.replica(id)?.meta || '{}');
      const newSessionId = this.store.transaction(() => {
        const next = this.store.createSession(session.projectId, session.agent);
        if (settings.model) this.store.db.prepare('INSERT INTO model_preferences(sessionId,model,effort) VALUES(?,?,?)')
          .run(next, settings.model, settings.effort || '');
        return next;
      });
      this.change();
      return { newSessionId };
    }
    if (steerTurn) {
      if (command) throw new Error('请在本轮结束后使用此命令。运行期间可追加文字和图片。');
      return this.queue('steer', id, { turn: steerTurn, message });
    }
    return this.queue('send', id, { message, confirmed: !!confirmed, preference: this.store.modelPreference(id),
      ...(expectedTurn !== undefined ? { turn: expectedTurn } : {}) });
  }
  stop(id, expectedTurn) {
    return this.queue('stop', id, expectedTurn === undefined ? {} : { turn: expectedTurn });
  }
  answer({ id, key, answer }) {
    return this.queue('answer', id, { key, answer });
  }

  refresh() {
    for (const { sessionId } of this.store.db.prepare('SELECT sessionId FROM replicas').all()) {
      if (!this.sending.has(sessionId) && Date.now() >= (this.nextSync.get(sessionId) || 0))
        this.update(sessionId);
    }
  }

  update(id, report = false) {
    if (this.updates.has(id)) return this.updates.get(id);
    const work = this.pull(id, report).finally(() => this.updates.delete(id));
    this.updates.set(id, work);
    return work;
  }

  async pull(id, report) {
    const replica = this.store.replica(id);
    const project = this.store.project(this.store.session(id).projectId);
    let idle = false;
    try {
      const { rpc } = await this.remote(project, replica.service);
      const op = this.store.db.prepare('SELECT * FROM outbox WHERE sessionId=?').get(id);
      if (op) {
        const p = JSON.parse(op.payload);
        const receipt = await rpc.request('operation', { operation: p.operation });
        if (receipt.id && (receipt.id !== p.id || receipt.method !== op.method)) throw new Error('远端操作回执不匹配。');
        if (!receipt.id || receipt.error) {
          try {
            if (receipt.error) throw Object.assign(new Error(receipt.error), { remote: true });
            await rpc.request(op.method, p);
          } catch (err) {
            if (!err.remote) throw err;
            this.store.transaction(() => {
              this.store.db.prepare('DELETE FROM outbox WHERE sessionId=?').run(id);
              this.store.entry(id, { kind: 'error', body: err.message });
            });
            this.change(id);
            if (report) throw err;
          }
        }
        this.store.db.prepare('DELETE FROM outbox WHERE sessionId=?').run(id);
        this.change(id);
      }
      let after = replica.cursor;
      while (!this.closed) {
        const page = await rpc.request('sync', { id: replica.remoteId, after });
        if (this.closed || !this.store.replica(id)) return;
        if (page.missing) {
          if (replica.cursor || replica.meta !== '{}')
            throw new Error('远端会话记录缺失。请检查服务数据卷。');
          break;
        }
        idle = ['idle', 'unknown'].includes(page.session.state);
        if (this.store.apply(id, page)) this.change(id);
        after = page.events.at(-1)?.seq ?? after;
        if (after >= page.session.seq) break;
      }
      this.nextSync.set(id, Date.now() + (idle ? 3500 : 0));
      if (this.offline.delete(id)) this.change(id);
    } catch (err) {
      if (this.closed || !this.store.replica(id)) return;
      this.nextSync.set(id, Date.now() + 3000);
      if (report && err.remote) throw err;
      if (this.offline.get(id) !== err.message) {
        this.offline.set(id, err.message);
        this.change(id);
      }
    }
  }

  async shutdown() {
    this.closed = true;
    clearInterval(this.timer);
    for (const { rpc } of this.connections.values()) rpc.close();
    await Promise.allSettled(this.updates.values());
  }
}
