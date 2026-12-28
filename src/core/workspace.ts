import type { Agent, Command, Model, ModelPreference, Probe, ProjectInput, ProjectProbe, SendInput, SyncPage, TurnState, WorkspaceIndex, FixInput, ReplayCase, ReplayPlan, RoutineInput, TreeInspection, MessageInput } from './types.ts';
import type {ShipPolicy} from './automation.ts';
import {normalizeCause,scannableLessons,searchKeywords} from './causes.ts';
import type { BatchAction, FixBatchPlan } from './fixBatches.ts';
import type { LessonDraft, LessonRef } from './causes.ts';
import { lessonLibrary, lessonOptions, manageLessons, saveLesson, selectedGuidance } from './lessonStore.ts';
import { localMac, usesDefaultMacCodex } from './types.ts';
import { projectAction, pullRequest, jenkinsBuild, type ReviewQuery, type ProjectAction } from './projectTools.ts';
import { createTree, reviewDiff, reviewFiles } from './git.ts';
import { maintenanceStatus, serviceUpdates, type Release } from './maintenance.ts';
import {readProjectConfig,parseProjectConfig,type ProjectConfig} from './projectConfig.ts';
import { SessionDirectory } from './sessionDirectory.ts';
import { uploadFile } from './upload.ts';
import { basename } from 'node:path';
import type { Store } from './store.ts';
import { optionalHostRequest, type Connection } from './rpc.ts';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { agentName, directoryPath, messageInput, projectInput, sshTarget } from './input.ts';
import { connectService, createRemoteDirectory, readRemoteDirectory, hostExec, listDistributions } from './transport.ts';
import { canQueueMessage, liveSessionCommand, sessionCommand, skillCommand } from './commands.ts';
import { agyVariant } from './models.ts';

type Mutation = 'answerQuestion' | 'agyGoal' | 'codexCommand' | 'switchModel' | 'send' | 'clear' | 'steer' | 'stop' | 'answer' | 'enqueue' | 'withdraw' | 'editQueued' | 'promoteQueued' | 'resumeQueue' | 'acknowledge';
interface MutationFields {
  expectedNativeTurn?: string;
  turn?: string;
  message?: MessageInput;
  confirmed?: boolean;
  preference?: ModelPreference;
  key?: string;
  answer?: string;
  previousText?: string;
}

function syncCursor(page: SyncPage, after: number) {
  const cursor = page.events.at(-1)?.seq ?? after;
  if (cursor <= after && after < page.session.seq) throw new Error('远端会话记录不完整。请检查服务数据卷。');
  return cursor;
}

function deletionBlock(state: string | undefined, pending: boolean, queued = 0) {
  if (queued) return '请先等待队列完成或撤回消息。';
  if (pending) return '正在核对操作回执，请稍后再删除。';
  if (['connecting', 'running', 'waiting', 'stopping', 'recovering'].includes(state || '')) return '请先结束当前轮次。';
  return '';
}

async function readHostService(rpc: Connection, project: ProjectInput) {
  const [version, diagnostics] = await Promise.allSettled([
    optionalHostRequest(rpc.request('version', {})),
    optionalHostRequest(rpc.request('agentDiagnostics', { project }, 45000)),
  ]);
  const basicDiagnostics = diagnostics.status === 'fulfilled' && diagnostics.value === undefined;
  const errors = [version, diagnostics].flatMap(result => result.status === 'rejected'
    ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []);
  let probe: Probe | undefined;
  if (basicDiagnostics) {
    try {
      probe = await optionalHostRequest(rpc.request('probe', { project }, 45000));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return {
    version: version.status === 'fulfilled' ? version.value ?? (basicDiagnostics ? '旧版服务' : '版本未提供') : '版本读取失败',
    agent: diagnostics.status === 'fulfilled' ? diagnostics.value : undefined,
    basicDiagnostics,
    probe,
    diagnosticError: [...new Set(errors)].join(' · '),
  };
}

const retrySeconds = [1, 2, 4, 8, 16, 30, 60];

export class Workspace extends EventEmitter {
  readonly store: Store;
  private connect: (project: {target: string}) => Connection;
  connections = new Map<string, { rpc: Connection; hello: Promise<string> }>();
  private retries = new Map<string, {failures: number; retryAt: number; error: Error}>();
  private modelReads = new Map<string, Promise<Model[]>>();
  private commandReads = new Map<string, Promise<Command[]>>();
  offline = new Map<string, string>();
  private updates = new Map<string, Promise<void>>();
  private sending = new Set<string>();
  private uploading = new Set<string>();
  private creatingTrees = new Set<{projectId: string}>();
  private cleaningTrees = new Set<string>();
  nextSync = new Map<string, number>();
  private timer: NodeJS.Timeout;
  closed = false;
  shuttingDown = false;

  private directory: SessionDirectory;
  private release?: Release;
  private serviceUpdates?: ReturnType<typeof serviceUpdates>;
  constructor(store: Store, connect: (project: {target: string}) => Connection = connectService, release?: Release) {
    super();
    this.release = release;
    if (release) this.serviceUpdates = serviceUpdates(store, release);
    this.store = store;
    this.connect = connect;
    this.directory = new SessionDirectory(store, project => this.remote(project), removed => {
      if (removed) this.forgetSessions(removed);
      this.change();
    }, (input, id) => this.openHistory(input, id));
    this.timer = setInterval(() => this.refresh(), 500);
    this.timer.unref();
    this.refresh();
  }

  change(sessionId?: string) {
    this.emit('change', { index: true, sessionId });
  }

  index(): WorkspaceIndex {
    const handoffs = new Map(this.store.db.prepare('SELECT sessionId,sourceId FROM session_handoffs').all()
      .map(row => [String(row.sessionId), {sourceId: row.sourceId as string | null}]));
    const sessions = this.store.sessions().map(s => {
      const replica = this.store.replica(s.id);
      const meta: Partial<TurnState> = JSON.parse(replica?.meta || '{}');
      const pending = !!this.store.db.prepare('SELECT 1 FROM outbox WHERE sessionId=?').get(s.id);
      const preference = this.store.modelPreference(s.id);
      return {...s, state: 'idle' as const, requests: [], imported: !!s.nativeId && !replica?.cursor, ...meta, ...preference,
        modelPending: !!preference, offline: this.offline.get(s.id) || '', pending, handoff:handoffs.get(s.id),
        worktree: this.store.tree(s.id), deletionBlock: meta.fixPhase && !['closed','passed'].includes(meta.fixPhase)
          ? '请先结束缺陷修复任务。' : deletionBlock(meta.state,pending,meta.queue?.length)};
    });
    const projects=this.store.sidebarProjects();
    const decisions:WorkspaceIndex['inbox'] = sessions.filter(s => s.fixMain && s.fixPhase === 'blocked').map(s => ({
      sessionId:s.id, anchor:'fix-'+s.fixId, title:'缺陷修复等待决策'
    }));
    const seen=new Set<string>();
    for(const project of projects){
      for(const fix of this.directory.blockedFixes.get(project.target)??[]){
        const key=JSON.stringify([fix.service,fix.id]);
        if(fix.cwd!==project.cwd || seen.has(key))continue;
        seen.add(key);
        if(sessions.some(s=>s.fixMain && s.fixId===fix.id && this.store.replica(s.id)?.service===fix.service))continue;
        decisions.push({projectId:project.id,sessionId:'',anchor:'fix-'+fix.id,title:'缺陷修复等待决策 · '+fix.issue});
      }
    }
    const alerts = sessions.filter(s => s.state === 'unknown' || s.outcome === 'failed').map(s => ({
      sessionId:s.id, anchor:'outcome-'+s.turn, title:s.state === 'unknown' ? '检查远端轮次状态' : '查看本轮失败原因'
    }));
    return {
      hosts: this.store.hosts(), worktrees: this.store.worktrees(),
      reconnects: Array.from(this.retries, ([target, {retryAt}]) => ({target, retryAt})),
      inbox: sessions.flatMap(s => s.requests.map(q => ({sessionId:s.id,anchor:'request-'+q.key,title:q.title}))).concat(this.store.inbox(),decisions,alerts),
      projects,
      deletedDrafts: this.store.db.prepare('SELECT id FROM deleted_session_drafts ORDER BY id').all().map(row => row.id as string),
      sessions: sessions.toSorted((a, b) => a.sidebarPosition - b.sidebarPosition),
    };
  }

  distributions() { return listDistributions(); }
  async addHost(target: string) {
    const host = sshTarget(target);
    await hostExec(host, 'id -un');
    this.store.db.prepare('INSERT OR IGNORE INTO hosts VALUES(?)').run(host);
    this.change();
    return host;
  }
  async hostStatus(target: string, reconnect = false) {
    const host = sshTarget(target);
    const project = projectInput({ name: '开发机', target: host, cwd: '/' });
    const [login, maintenance, service] = await Promise.allSettled([
      hostExec(host,'id -un'), maintenanceStatus(host,this.release),
      this.remote(project, undefined, reconnect).then(({rpc}) => readHostService(rpc, project))
    ]);
    const sessions = maintenance.status === 'fulfilled' ? maintenance.value.sessions.map(item => {
      const local = this.store.sessions().find(s => this.store.project(s.projectId).target === host && this.store.replica(s.id)?.remoteId === item.id);
      return {...item, localId: local?.id, title: local?.title};
    }) : [];
    const update = this.serviceUpdates?.status(host, maintenance.status === 'fulfilled' ? maintenance.value.update : undefined);
    const checks = update?.phase === 'installing' ? [login, maintenance] : [login, maintenance, service];
    return {login: login.status === 'fulfilled' ? login.value.trim() : '', desktop:this.release?.version || 'dev',
      error:checks.flatMap(r => r.status === 'rejected' ? [String(r.reason)] : []).join(' · '),
      service:service.status === 'fulfilled' ? service.value : undefined, sessions, update};
  }
  async viewHostSession(target: string, remoteId: string) {
    const host = sshTarget(target);
    const {rpc,identity} = await this.remote({target:host});
    const page = await rpc.request('sync',{id:remoteId,after:0});
    if (page.missing || !page.session.project) throw new Error('服务没有返回此会话。');
    if (page.session.fixId || page.session.deliveryId) await this.directory.refreshNow(host);
    const project = projectInput({...page.session.project,target:host});
    const agent = agentName(page.session.agent);
    const id = this.store.transaction(()=>{
      const existing = this.store.db.prepare('SELECT sessionId FROM replicas WHERE service=? AND remoteId=?').get(identity,remoteId);
      if (existing) return String(existing.sessionId);
      const projects = this.store.projects().filter(p=>p.target===host);
      const tree = this.store.worktrees().find(w=>w.cwd===project.cwd && projects.some(p=>p.id===w.projectId));
      const projectId = tree?.projectId || projects.find(p=>p.cwd===project.cwd)?.id || this.store.addProject(project);
      const local = this.store.createSession(projectId,agent);
      if(tree) this.store.db.prepare('INSERT INTO session_trees VALUES(?,?)').run(local,tree.id);
      this.store.bind(local,remoteId,identity);
      this.store.applyPage(local,page);
      return local;
    });
    await this.update(id);
    this.change(id);
    return {id,projectId:this.store.session(id).projectId};
  }

  async startHost(target: string) {
    const host = sshTarget(target);
    if (host === localMac) throw new Error('本机服务随客户端自动启动。');
    await hostExec(host, 'set -eu; name=maestro-$(id -u)-sessions-1; docker start "$name" >/dev/null', '', 45000);
  }

  async installHost(target: string) {
    const host = sshTarget(target);
    if (!this.serviceUpdates) throw new Error('桌面端缺少服务安装包。');
    await this.serviceUpdates.install(host);
  }

  addProject(input: ProjectInput) {
    const id = this.store.addProject(input);
    const project = this.store.project(id);
    this.store.db.prepare('DELETE FROM hidden_projects WHERE target=? AND cwd=?').run(project.target,project.cwd);
    this.directory.invalidate(project.target);
    this.change();
    return id;
  }

  moveProject(id: string, targetId: string, placement: 'before' | 'after') {
    this.store.moveProject(id, targetId, placement);
    this.change();
  }

  editProject({ id, ...input }: ProjectInput & {id: string}) {
    const old = this.store.project(id),
      p = projectInput(input);
    if (
      (p.target !== old.target || p.cwd !== old.cwd) &&
      (this.store.sessions().some((s) => s.projectId === id) || this.store.worktrees().some(w=>w.projectId===id))
    ) {
      throw new Error('已有会话使用此地址和目录。请为新位置添加项目。');
    }
    this.store.db.prepare('INSERT OR IGNORE INTO hosts VALUES(?)').run(p.target);
    this.store.db
      .prepare('UPDATE projects SET name=?,target=?,cwd=?,codexBin=?,agyBin=? WHERE id=?')
      .run(p.name, p.target, p.cwd, p.codexBin, p.agyBin, id);
    this.change();
    return id;
  }

  private hostReplicas(target: string) {
    return this.store.db.prepare(`SELECT r.sessionId FROM replicas r JOIN sessions s ON r.sessionId=s.id
      JOIN projects p ON p.id=s.projectId WHERE p.target=?`).all(target).map(row => String(row.sessionId));
  }

  private disconnected(target: string, cause: unknown, wasConnected = false) {
    if (this.closed) return;
    this.connections.delete(target);
    const failures = this.retries.get(target)?.failures ?? 0;
    const base = retrySeconds[Math.min(failures, retrySeconds.length - 1)] * 1000;
    const minimum = base * 0.8;
    const maximum = Math.min(60000, base * 1.2);
    const delay = Math.round(minimum + Math.random() * (maximum - minimum));
    const error = cause instanceof Error ? cause : new Error(String(cause));
    this.retries.set(target, {failures: wasConnected ? 0 : failures + 1, retryAt: Date.now() + delay, error});
    for (const id of this.hostReplicas(target)) this.offline.set(id, error.message);
    this.change();
  }

  private openChannel(project: {target: string}, reconnect: boolean) {
    const {target} = project;
    const retry = this.retries.get(target);
    if (retry && retry.failures > 0 && !reconnect && Date.now() < retry.retryAt) throw retry.error;
    let rpc: Connection | undefined;
    try {
      rpc = this.connect(project);
      const channel = {rpc, hello: rpc.request('hello', {}, 15000)};
      this.connections.set(target, channel);
      if (retry && retry.retryAt > Date.now()) {
        retry.retryAt = 0;
        this.change();
      }
      return channel;
    } catch (cause) {
      this.disconnected(target, cause);
      rpc?.close();
      throw cause;
    }
  }

  async remote(project: {target: string}, expected?: string, reconnect = false) {
    if (this.closed) throw new Error('工作区已关闭。');
    const {target} = project;
    const existing = this.connections.get(target);
    const channel = existing ?? this.openChannel(project, reconnect);
    let identity: string;
    try {
      identity = await channel.hello;
      if (channel.rpc.error) throw channel.rpc.error;
    } catch (cause) {
      if (this.connections.get(target) === channel) {
        this.disconnected(target, cause);
        channel.rpc.close();
      }
      throw cause;
    }
    if (!existing) {
      channel.rpc.closed?.then(error => {
        if (this.connections.get(target) === channel) this.disconnected(target, error, true);
      });
      if (this.retries.delete(target)) {
        this.directory.resume(target);
        for (const id of this.hostReplicas(target)) this.nextSync.delete(id);
        this.change();
      }
    }
    if (expected && identity !== expected)
      throw new Error('服务数据卷或 SSH 账号已改变。请恢复原连接，或添加项目并新建会话。');
    this.serviceUpdates?.connected(project.target, identity, channel.rpc);
    return { rpc: channel.rpc, identity };
  }

  async listDirectories({ target, path = '' }: {target: string; path?: string}) {
    const host = sshTarget(target);
    const directory = path === '' ? '' : directoryPath(path);
    return readRemoteDirectory(host, directory);
  }

  createDirectory({ target, parent, name }: {target: string; parent: string; name: string}) {
    return createRemoteDirectory(target, parent, name);
  }

  async probe(input: ProjectInput): Promise<ProjectProbe> {
    const project = projectInput(input);
    let remote;
    try {
      remote = await this.remote(project);
    } catch (err) {
      throw new Error((project.target === localMac ? '无法连接本机 Maestro 服务。' : '无法通过 SSH 连接 Maestro 服务。') + (err instanceof Error ? err.message : String(err)));
    }
    const diagnostics = await optionalHostRequest(remote.rpc.request('agentDiagnostics', { project }, 45000));
    if (!diagnostics) return remote.rpc.request('probe', { project });
    const { codex, agy } = diagnostics;
    return { codex: Boolean(codex), agy: Boolean(agy), details: { codex, agy } };
  }

  createSession({ projectId, agent, title }: {projectId: string; agent: Agent; title?: string}) {
    const id = this.store.createSession(projectId, agent, title);
    this.directory.invalidate(this.store.project(projectId).target);
    this.change();
    return id;
  }

  async createTreeSession({projectId, agent, title, operation}: {projectId: string; agent: Agent; title?: string; operation: string}) {
    agentName(agent);
    const project = this.store.project(projectId);
    const previous = this.store.worktrees().find(tree => tree.id === operation);
    if (previous && previous.status !== 'open') throw new Error('此工作树已归档。');
    const creation = {projectId};
    this.creatingTrees.add(creation);
    let tree;
    try {
      tree = await createTree(project,operation);
    } finally {
      this.creatingTrees.delete(creation);
    }
    const id = this.store.transaction(() => {
      const current = this.store.project(projectId);
      if (current.target !== project.target || current.cwd !== project.cwd) throw new Error('创建期间项目位置已改变。工作树保留在 '+tree.cwd);
      this.store.db.prepare('INSERT OR IGNORE INTO worktrees VALUES(?,?,?,?)').run(tree.id,projectId,tree.cwd,tree.branch);
      this.store.db.prepare('INSERT OR IGNORE INTO tree_lifecycle(tree,base) VALUES(?,?)').run(tree.id,tree.base);
      const saved = this.store.projectAt(projectId,tree.id);
      if (saved.cwd !== tree.cwd) throw new Error('工作树目录已改变。');
      const existing = this.store.db.prepare('SELECT sessionId FROM session_trees WHERE tree=? ORDER BY rowid LIMIT 1').get(tree.id);
      if (existing) return String(existing.sessionId);
      const local = this.store.createSession(projectId,agent,title);
      this.store.db.prepare('INSERT INTO session_trees VALUES(?,?)').run(local,tree.id);
      return local;
    });
    this.change();
    return id;
  }
  reviewFiles(id: string, base = '') { return reviewFiles(this.store.effectiveProject(id),base); }
  reviewDiff(id: string, base: string, path: string) { return reviewDiff(this.store.effectiveProject(id),base,path); }

  jenkinsBuild(id: string, url: string) {
    return jenkinsBuild(this.store.effectiveProject(id),url);
  }

  async pullRequest(id: string, query?: ReviewQuery) {
    const pr = await pullRequest(this.store.effectiveProject(id),query);
    if (!pr) return null;
    const reviews = this.store.db.prepare('SELECT reviewer,base,head,result FROM commit_reviews WHERE source=? AND url=? ORDER BY rowid DESC')
      .all(id,pr.url) as {reviewer: string; base: string; head: string; result: string | null}[];
    return {...pr, reviews};
  }

  async createCommitReview(id: string, url: string, base: string, head: string, query?: ReviewQuery) {
    const pr = await pullRequest(this.store.effectiveProject(id),query);
    if (!pr || pr.url !== url || pr.base !== base || pr.head !== head ||
        ![base,head].every(sha => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha)))
      throw new Error('待审提交已改变，请刷新后重新选择。');
    const label = (pr.provider === 'gitlab' ? 'MR !' : 'PR #') + pr.number;
    const files: string[] = [];
    let length = 0;
    for (const path of pr.paths) {
      const file = JSON.stringify(path);
      length += file.length + 1;
      if (length > 80000) break;
      files.push(file);
    }
    const text = [
      '请审阅 ' + label + ' ' + url,
      '基准提交 ' + base, '待审提交 ' + head,
      '仅检查 git diff ' + base + '...' + head + ' 对应的改动。请核对提交对象，无法读取时说明原因。',
      '请保持工作区原样。逐项给出文件、行号、问题和影响。如果没有发现问题，请说明已检查的范围。',
      '改动文件（已列 ' + files.length + ' / ' + pr.changedFiles + '）', ...files,
    ].join('\n');
    const reviewer = this.store.transaction(() => {
      const existing = this.store.db.prepare('SELECT reviewer FROM commit_reviews WHERE source=? AND url=? AND base=? AND head=?').get(id,url,base,head);
      if (existing) return String(existing.reviewer);
      const target = this.insertHandoff(id,messageInput({text}).text,'审阅 ' + label + ' · ' + head.slice(0,8));
      this.store.db.prepare('INSERT INTO commit_reviews(source,reviewer,url,base,head) VALUES(?,?,?,?,?)').run(id,target,url,base,head);
      return target;
    });
    this.change(reviewer);
    return reviewer;
  }

  async replayCommits(projectId: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('replayCommits',{project});
  }

  async replayResolve(projectId: string, fixed: string, before: string, tests: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('replayResolve',{project,replayCase:{fixed,before,tests}});
  }

  async replaySave(projectId: string, replayCase: ReplayCase, actionId: string) {
    this.checkAcceptanceCommand(projectId, actionId, replayCase.command);
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('replaySave',{project,replayCase});
  }

  async replayArchive(projectId: string, id: string, archived: boolean) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('replayArchive',{project,id,archived});
  }

  async replayCatalog(projectId: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('replayCatalog',{project});
  }

  async replayStart(projectId: string, id: string, replayPlan: ReplayPlan) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request(replayPlan.variants.some(v=>v.solo||v.attempts)?'replayCompare':'replayStart',{project,id,replayPlan,confirmed:true});
  }

  async replayResults(projectId: string, id: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('replayResults',{project,id});
  }

  async replayCancel(projectId: string, id: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('replayCancel',{project,id,confirmed:true});
  }

  async replayModels(projectId: string, agent: Agent) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('models',{project,agent:agentName(agent)},100000);
  }

  private checkAcceptanceCommand(projectId: string, actionId: string, command: string) {
    const action = this.projectActions(projectId).find(item => item.id === actionId);
    if (!action || action.command !== command) throw new Error('验收命令已变更，请重新选择。');
  }

  private checkFixAcceptance(projectId: string, actionId: string, input: Pick<FixInput,'aiAcceptance'|'command'>) {
    if (!input.aiAcceptance) return this.checkAcceptanceCommand(projectId, actionId, input.command);
    if (actionId || input.command !== '') throw new Error('AI 自主验收不能同时指定项目命令。');
  }

  async shipList(projectId:string) {
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('shipList',{project});
  }
  async shipPreview(projectId:string,id:string,delivery:boolean) {
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('shipPreview',{project,id,key:delivery?'delivery':'fix'},120000);
  }
  async shipStart(projectId:string,id:string,delivery:boolean,fingerprint:string,policy:ShipPolicy) {
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('shipStart',{project,id,key:delivery?'delivery':'fix',answer:fingerprint,policy,confirmed:true},120000);
  }
  async shipControl(projectId:string,id:string,after:number,key:'stop'|'refresh'|'continue'|'abandon') {
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('shipControl',{project,id,after,key,confirmed:true});
  }
  async efficiency(projectId:string) {
    const project=this.store.project(projectId),{rpc,identity}=await this.remote(project);
    return (await rpc.request('efficiency',{project})).map(row=>({...row,service:identity}));
  }
  async effortSave(projectId:string,id:string,minutes:number) {
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('effortSave',{project,id,revision:minutes,confirmed:true});
  }
  async evaluationList(projectId:string) {
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('evaluationList',{project});
  }
  async evaluationSave(projectId:string,batch:string,hours:number) {
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('evaluationSave',{project,evaluation:{batch,hours},confirmed:true});
  }
  async preventionScan(projectId:string,ref:LessonRef) {
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    const item=this.lessonOptions(projectId).find(o=>o.id===ref.id && o.revision===ref.revision);
    if(!item) throw new Error('建议已更新或已取消共享。');
    const checkIds=searchKeywords(item.keywords);
    if (!checkIds.length) return [];
    return rpc.request('preventionScan',{project,checkIds,confirmed:true},120000);
  }
  private watchAt=0;
  private watchResults=new Map<string,{time:number;error:string;matches:{id:string;revision:number;paths:string[]}[]}>();
  private scanning=new Set<string>();
  preventionWatch(projectId:string,enabled?:boolean) {
    this.store.project(projectId);
    if(enabled!==undefined){
      this.store.db.prepare(enabled?'INSERT OR IGNORE INTO prevention_watch VALUES(?)':'DELETE FROM prevention_watch WHERE projectId=?').run(projectId);
      this.watchResults.delete(projectId);
      this.watchAt=0;
    }
    const watching=!!this.store.db.prepare('SELECT 1 FROM prevention_watch WHERE projectId=?').get(projectId);
    const current=watching?this.watchResults.get(projectId):undefined;
    const options=this.lessonOptions(projectId);
    return {watching,time:current?.time,error:current?.error,matches:current?.matches.flatMap(hit=>{
      const option=options.find(o=>o.id===hit.id&&o.revision===hit.revision);
      return option?[{option,paths:hit.paths}]:[];
    })??[]};
  }
  private async inspectPrevention(projectId:string) {
    if(this.scanning.has(projectId))return;
    this.scanning.add(projectId);
    const matches:{id:string;revision:number;paths:string[]}[]=[];
    try{
      const {valid,warning}=scannableLessons(this.lessonOptions(projectId));
      for(const option of valid){
        if(this.closed||!this.preventionWatch(projectId).watching)return;
        const rows=await this.preventionScan(projectId,option);
        if (rows.length)matches.push({id:option.id,revision:option.revision,paths:[...new Set(rows.map(r=>r.path))]});
      }
      if(!this.closed&&this.preventionWatch(projectId).watching)
        this.watchResults.set(projectId,{time:Date.now(),matches,error:warning});
    }catch(e){
      this.watchResults.set(projectId,{time:Date.now(),matches,error:e instanceof Error?e.message:String(e)});
    }finally{this.scanning.delete(projectId);}
  }
  private collectAt=0;
  private collecting=new Set<string>();
  collectionSetting(projectId:string,enabled?:boolean) {
    this.store.project(projectId);
    if(enabled!==undefined){
      this.store.db.prepare(enabled?'INSERT OR IGNORE INTO lesson_collection VALUES(?)':'DELETE FROM lesson_collection WHERE projectId=?').run(projectId);
      this.collectAt=0;
    }
    return !!this.store.db.prepare('SELECT 1 FROM lesson_collection WHERE projectId=?').get(projectId);
  }
  async collectLessons(projectId:string,background=false) {
    const project=this.store.project(projectId);
    const history=await this.causeHistory(projectId,false);
    if(this.closed || background&&!this.collectionSetting(projectId))return 0;
    const current=this.store.project(projectId);
    if(current.target!==project.target || current.cwd!==project.cwd)return 0;
    const known=new Set(this.lessonLibrary(projectId).lessons.map(l=>normalizeCause(l.cause)));
    let count=0;
    const seen=this.store.db.prepare('SELECT 1 FROM lesson_sources WHERE projectId=? AND source=?');
    const remember=this.store.db.prepare('INSERT OR IGNORE INTO lesson_sources VALUES(?,?)');
    for (const {id,finding} of history.evidence) {
      if(seen.get(projectId,id))continue;
      const key=normalizeCause(finding.cause);
      if (!key||!finding.prevention.trim()||!searchKeywords(finding.keywords).length) continue;
      if(known.has(key)){remember.run(projectId,id);continue;}
      this.saveLesson(projectId,{...finding,shared:false,applied:false},[]);
      remember.run(projectId,id);count++; known.add(key);
    }
    return count;
  }
  async jointList(projectId:string){
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('jointList',{project});
  }

  async jointFix(projectId:string,id:string,input:import('./types.ts').JointInput){
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    const members=input.members.map(m=>{
      const peer=this.store.project(m.projectId);
      if(peer.target!==project.target)throw new Error('请选择同一开发机上的项目。');
      return {project:peer,alias:m.alias};
    });
    return rpc.request('jointFix',{id,project,joint:{...input,members},confirmed:true});
  }

  async jointPreview(projectId:string,input:import('./types.ts').JointInput){
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    const members=[];
    for(const item of input.members){
      const peer=this.store.project(item.projectId);
      if(peer.target!==project.target)throw new Error('请选择同一开发机上的项目。');
      const refs=[];
      for(const reference of item.references.map(r=>r.trim()).filter(Boolean)){
        if(!/^!?[1-9]\d*$/u.test(reference)&&!/^https?:\/\/[^\s?#@]+\/-\/merge_requests\/[1-9]\d*\/?$/u.test(reference))
          throw new Error('请仅填写 MR 编号或不含凭据和查询参数的链接。');
        const mr=await pullRequest(peer,{provider:'gitlab',reference});
        if(!mr||mr.state!=='OPEN')throw new Error('请核对 '+peer.name+' 的开放 MR。');
        refs.push({url:mr.url,base:mr.base,head:mr.head});
      }
      members.push({project:peer,alias:item.alias,fixId:item.fixId,refs});
    }
    return rpc.request('jointPreview',{project,joint:{name:input.name,command:input.command,environment:input.environment,members}},300000);
  }

  async jointStart(projectId:string,id:string,joint:import('./types.ts').JointPlan){
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    for(const m of joint.members){
      if(!this.index().projects.some(p=>p.target===project.target&&p.cwd===m.project.cwd&&p.name===m.project.name))
        throw new Error('参与项目已变化，请重新预览。');
    }
    return rpc.request('jointStart',{id,project,joint,confirmed:true});
  }

  async manageLabs(projectId:string,lab:import('./types.ts').LabOperation){
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('manageLabs',{project,lab,confirmed:lab.action!=='list'});
  }
  async projectCapabilities(projectId:string,refresh=false){
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('projectCapabilities',{project,key:refresh?'refresh':'read'},100000);
  }
  async fixBatchBase(projectId: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixBatchBase',{project},100000);
  }

  async fixBatchStart(projectId: string, id: string, fixBatch: FixBatchPlan, actionId: string) {
    if (fixBatch.aiAcceptance && fixBatch.automatic) throw new Error('请选择一种验收方式。');
    if (!fixBatch.automatic || fixBatch.command) this.checkFixAcceptance(projectId,actionId,fixBatch);
    if (fixBatch.aiAcceptance && (fixBatch.autoCheck || fixBatch.autoDeliver)) throw new Error('集成验收需要固定的项目命令。');
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    const method = fixBatch.compare ? 'solutionStart' : fixBatch.aiAcceptance ? 'fixBatchStartAI' : fixBatch.automatic ? 'fixBatchPlanStart' : fixBatch.autoDeliver ? 'fixBatchDeliveryStart' : fixBatch.autoCheck ? 'fixBatchAutoStart' : 'fixBatchStart';
    return rpc.request(method,{project,id,fixBatch,confirmed:true},100000);
  }

  async fixBatchDeliver(projectId: string, id: string, operation: string, fingerprint: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixBatchDeliver',{project,id,operation,key:fingerprint,confirmed:true});
  }

  async fixDeliveryVerify(projectId: string, id: string, operation: string, fingerprint: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixDeliveryVerify',{project,id,operation,key:fingerprint},100000);
  }

  async fixBatchCheck(projectId: string, id: string, operation: string, checkIds: string[], command: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixBatchCheck',{project,id,operation,checkIds,message:{text:command},confirmed:true});
  }

  async fixBatchSkipCheck(projectId: string, id: string, operation: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixBatchSkipCheck',{project,id,operation,confirmed:true});
  }

  async fixBatches(projectId: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixBatches',{project});
  }

  async fixBatchReport(projectId: string, id: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixBatchReport',{project,id});
  }

  async fixBatchChange(projectId: string, id: string, revision: number, key: BatchAction) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixBatchChange',{project,id,revision,key,confirmed:true});
  }

  async causeHistory(projectId: string, includeGit: boolean) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('causeHistory', {project,includeGit},100000);
  }

  async causeAnalyze(projectId: string, id: string, causeIds: string[], agent: Agent) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('causeAnalyze',{project,id,causeIds,agent:agentName(agent),confirmed:true},100000);
  }

  lessonLibrary(projectId: string) {
    return lessonLibrary(this.store,projectId);
  }

  saveLesson(projectId: string, draft: LessonDraft, keys: string[]) {
    return saveLesson(this.store,projectId,draft,keys);
  }

  manageLessons(projectId: string, keys: string[], operation: 'assign'|'restore'|'ignore'|'remove', ref?: LessonRef) {
    manageLessons(this.store,projectId,keys,operation,ref);
  }

  lessonOptions(projectId: string) {
    return lessonOptions(this.store,projectId);
  }

  async fixStart(projectId: string, id: string, fix: FixInput, actionId = '', lessons: LessonRef[] = [], extraId = '') {
    const project = this.store.project(projectId);
    if (fix.aiAcceptance && (fix.planning || fix.extra || extraId || fix.retryInfra || fix.regression)) throw new Error('请核对 AI 自主验收设置。');
    if (!fix.planning || fix.command) this.checkFixAcceptance(projectId,actionId,fix);
    if ((fix.planning || fix.aiAcceptance) && !fix.gitlab && (/^!\d+$/u.test(fix.issue) || /^https?:\/\/\S+\/-\/merge_requests\/\d+/u.test(fix.issue))) {
      if (fix.issue.startsWith('http')) {
        const link = new URL(fix.issue);
        if (link.username || link.password || link.search || link.hash || !/\/-\/merge_requests\/\d+\/?$/u.test(link.pathname))
          throw new Error('请只填写 MR 链接，不包含凭据、查询参数或附加说明。');
      }
      const mr = await pullRequest(project,{provider:'gitlab',reference:fix.issue});
      if (!mr || mr.state !== 'OPEN') throw new Error('未找到本项目的开放 MR，请核对链接。');
      fix = {...fix,gitlab:{url:mr.url,base:mr.base,head:mr.head}};
    }
    const {rpc} = await this.remote(project);
    if (fix.extra) this.checkAcceptanceCommand(projectId,extraId,fix.extra);
    const guidance = selectedGuidance(this.store,projectId,lessons);
    const method = fix.aiAcceptance ? 'fixStartAI' : fix.planning ? 'fixPlanStart' : fix.extra || fix.retryInfra || fix.regression ? 'fixStartAdvanced' : guidance ? 'fixStartWithGuidance' : fix.gitlab ? 'fixStartFromMR' : 'fixStart';
    return rpc.request(method, {project, id, fix:{...fix,guidance}, confirmed:true});
  }
  async fixList(projectId: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixList', {project});
  }
  async fixReport(projectId: string, id: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('fixReport', {project, id});
  }
  async fixDecision(projectId: string, id: string, revision: number, key: 'resume' | 'close' | 'pause' | 'approve' | 'lab' | 'replan' | 'planLab' | 'executeLab' | 'approveDelivery', answer = '', plan?: import('./types.ts').VerificationPlan, actionId = '', command = '', permit?:import('./types.ts').LabPermit, policy?:import('./automation.ts').ShipPolicy) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    if (key === 'lab') this.checkAcceptanceCommand(projectId,actionId,command);
    return rpc.request('fixDecision', {project, id, revision, key, answer, plan, permit, policy, message:{text:command}, confirmed:true});
  }

  async workflows(projectId:string){
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('control.v1.workflows',{project});
  }
  async startWorkflow(projectId:string,operation:string,workflow:import('./workflows.ts').WorkflowInput){
    const project=this.store.project(projectId),{rpc}=await this.remote(project);
    return rpc.request('control.v1.run',{project,workflow,operation,confirmed:true});
  }
  async routineList(projectId: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('routineList',{project});
  }
  async routineSave(projectId: string, routine: RoutineInput) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('routineSave',{project,routine});
  }
  async routineDelete(projectId: string, id: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('routineDelete',{project,id});
  }
  async routineRun(projectId: string, id: string, operation: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('routineRun',{project,id,operation});
  }
  async routineHistory(projectId: string, id: string) {
    const project = this.store.project(projectId), {rpc} = await this.remote(project);
    return rpc.request('routineHistory',{project,id});
  }

  private managedTree(id: string) {
    const tree = this.store.worktrees().find(item => item.id === id);
    if (!tree) throw new Error('工作树记录不存在。');
    return tree;
  }
  archiveTree(id: string, archived: boolean) {
    const tree = this.managedTree(id);
    if (this.cleaningTrees.has(id)) throw new Error('正在清理此工作树。');
    if (tree.status === 'cleaned') throw new Error('工作树已清理。');
    this.store.db.prepare(`INSERT INTO tree_lifecycle(tree,status) VALUES(?,?)
      ON CONFLICT(tree) DO UPDATE SET status=excluded.status`).run(id,archived ? 'archived' : 'open');
    this.change();
  }
  async inspectTree(id: string) {
    const tree = this.managedTree(id), project = this.store.project(tree.projectId);
    const {rpc} = await this.remote(project);
    return rpc.request('treeInspect',{project,id,tree:{base:tree.base || ''}},100000);
  }
  async cleanTree(id: string, snapshot: TreeInspection) {
    const tree = this.managedTree(id), project = this.store.project(tree.projectId);
    if (tree.status !== 'archived') throw new Error('请先归档工作树。');
    if (this.cleaningTrees.has(id)) throw new Error('正在清理此工作树。');
    this.cleaningTrees.add(id);
    try {
      const {rpc} = await this.remote(project);
      if (this.index().sessions.some(s => s.worktree?.id === id && (s.pending || this.sending.has(s.id) || this.uploading.has(s.id))))
        throw new Error('工作树中仍有操作等待回执。');
      const checked = {base: tree.base || snapshot.base, head:snapshot.head, baseHead:snapshot.baseHead};
      const result = await rpc.request('treeClean',{project,id,tree:checked,confirmed:true},100000);
      if (!result.missing) throw new Error('开发机尚未确认清理完成。');
      this.store.db.prepare("UPDATE tree_lifecycle SET status='cleaned' WHERE tree=?").run(id);
      this.change();
    } finally {
      this.cleaningTrees.delete(id);
    }
  }
  projectConfig(id:string){return readProjectConfig(this.store.project(id));}
  importCommands(id:string,preview:ProjectConfig){
    const config=parseProjectConfig(JSON.stringify(preview));
    return this.store.transaction(()=>{
      const actions=this.projectActions(id);
      for(const item of config.commands){
        const existing=actions.filter(a=>a.name===item.name);
        if(existing.some(a=>a.command!==item.command))throw new Error('本机已有不同内容的同名命令，请先重命名：'+item.name);
        if(!existing.length)this.saveAction(id,{...item,id:''});
      }
      return this.projectActions(id);
    });
  }
  projectActions(projectId: string) {
    return this.store.db.prepare('SELECT id,name,command FROM project_actions WHERE projectId=? ORDER BY rowid').all(projectId) as unknown as ProjectAction[];
  }
  saveAction(projectId: string, action: ProjectAction) {
    this.store.project(projectId);
    const name = action.name.trim(), command = action.command.trim();
    if (!name || name.length > 80 || !command || command.length > 16000 || command.includes('\0')) throw new Error('请输入有效的命令名称和内容。');
    if (action.id) {
      const result = this.store.db.prepare('UPDATE project_actions SET name=?, command=? WHERE projectId=? AND id=?').run(name,command,projectId,action.id);
      if (!result.changes) throw new Error('此命令已删除。');
    } else this.store.db.prepare('INSERT INTO project_actions VALUES(?,?,?,?)').run(randomUUID(),projectId,name,command);
    return this.projectActions(projectId);
  }
  deleteAction(projectId: string, actionId: string) {
    this.store.db.prepare('DELETE FROM project_actions WHERE projectId=? AND id=?').run(projectId,actionId);
    return this.projectActions(projectId);
  }
  private checkWorkingDirectory(id: string) {
    const tree = this.store.tree(id);
    if (tree?.status === 'cleaned' || (tree && this.cleaningTrees.has(tree.id)))
      throw new Error('工作树已清理或正在清理。');
  }
  async uploadFiles(id: string, localPaths: string[]) {
    const paths: string[] = [], errors: string[] = [];
    const project = this.store.effectiveProject(id);
    this.checkWorkingDirectory(id);
    if (this.uploading.has(id)) throw new Error('此会话正在上传文件。');
    this.uploading.add(id);
    try {
      await this.remote(project, this.store.replica(id)?.service);
      for (const localPath of localPaths) {
        try {
          this.store.session(id);
          paths.push(await uploadFile(project, localPath));
        } catch (error) {
          errors.push(basename(localPath) + '：' + (error instanceof Error ? error.message : String(error)));
        }
      }
      return { paths, errors };
    } finally {
      this.uploading.delete(id);
    }
  }
  runAction(id: string, actionId: string) {
    this.checkWorkingDirectory(id);
    const project = this.store.effectiveProject(id);
    const action = this.projectActions(project.id).find(item => item.id === actionId);
    if (!action) throw new Error('此项目命令不存在。');
    return projectAction(project,id,action);
  }
  actionResult(id: string) { return projectAction(this.store.effectiveProject(id),id); }

  createHandoff(id: string, text: string) {
    const draft = messageInput({text}).text;
    const next = this.store.transaction(() => this.insertHandoff(id,draft,'接续 · ' + this.store.session(id).title));
    this.change(next);
    return next;
  }
  private insertHandoff(id: string, draft: string, title: string) {
    const source = this.store.session(id);
    const tree = this.store.tree(id);
    if (tree?.status === 'cleaned') throw new Error('此工作树已清理。');
    const target = this.store.createSession(source.projectId, source.agent === 'codex' ? 'agy' : 'codex', title);
    if (tree) this.store.db.prepare('INSERT INTO session_trees VALUES(?,?)').run(target,tree.id);
    this.store.db.prepare('INSERT INTO session_handoffs VALUES(?,?,?)').run(target,id,draft);
    return target;
  }
  handoffDraft(id: string) {
    return String(this.store.db.prepare('SELECT draft FROM session_handoffs WHERE sessionId=?').get(id)?.draft || '');
  }

  renameSession({ id, title }: {id: string; title: string}) {
    this.store.session(id);
    if (!title?.trim()) throw new Error('请输入会话名称。');
    this.store.transaction(() => {
      this.store.db.prepare('UPDATE sessions SET title=? WHERE id=?').run(title.trim().slice(0, 100), id);
      this.store.db.prepare(`INSERT INTO directory_sync(sessionId,rename) VALUES(?,?)
        ON CONFLICT(sessionId) DO UPDATE SET rename=excluded.rename`).run(id,randomUUID());
    });
    this.directory.invalidate(this.store.effectiveProject(id).target);
    this.change();
  }

  moveSession(id: string, targetId: string, placement: 'before' | 'after') {
    this.store.moveSession(id, targetId, placement);
    this.change();
  }

  private checkSessionDeletion(id: string, title?: string) {
    if (this.uploading.has(id)) throw new Error('请等待会话文件上传完成。');
    const meta: Partial<TurnState> = JSON.parse(this.store.replica(id)?.meta || '{}');
    const pending = this.sending.has(id) || this.store.db.prepare('SELECT 1 FROM outbox WHERE sessionId=?').get(id);
    const blocked = meta.fixPhase && !['closed','passed'].includes(meta.fixPhase)
      ? '请先结束缺陷修复任务。' : deletionBlock(meta.state, !!pending, meta.queue?.length);
    if (blocked) throw new Error(title ? '请先处理会话「' + title + '」。' + blocked : blocked);
  }

  private forgetSessions(ids: string[]) {
    const removed = new Set(ids);
    for (const id of removed) {
      this.nextSync.delete(id);
      this.offline.delete(id);
    }
    for (const key of this.modelReads.keys()) {
      if (removed.has(JSON.parse(key)[0])) this.modelReads.delete(key);
    }
  }

  async deleteSession(id: string) {
    if (!this.store.hasSession(id)) return;
    this.checkSessionDeletion(id);
    const session = this.store.session(id);
    const project = this.store.effectiveProject(id);
    const replica = this.store.replica(id);
    const { rpc } = await this.remote(project, replica?.service);
    const result = await optionalHostRequest(rpc.request('deleteSession', {
      id: replica?.remoteId || id, project, agent: session.agent, nativeId: replica ? undefined : session.nativeId,
    }, 15000, 'reject'));
    if (result !== true) throw new Error('请更新开发机上的 Maestro 服务后再删除会话。');
    if (!this.closed && this.store.hasSession(id)) {
      this.store.deleteSession(id);
      this.forgetSessions([id]);
      this.directory.invalidate(project.target);
      this.change();
    }
  }

  deleteProject(id: string) {
    if ([...this.creatingTrees].some(creation => creation.projectId === id))
      throw new Error('请等待工作树创建完成后再删除项目。');
    if (this.store.worktrees().some(tree => tree.projectId === id && this.cleaningTrees.has(tree.id)))
      throw new Error('请等待工作树清理完成后再删除项目。');
    const ids = this.store.deleteProject(id, (sessionId, title) => this.checkSessionDeletion(sessionId, title));
    this.forgetSessions(ids);
    this.change();
  }

  clearedDrafts(ids: string[]) {
    this.store.transaction(() => {
      const remove = this.store.db.prepare('DELETE FROM deleted_session_drafts WHERE id=?');
      for (const id of ids) remove.run(id);
    });
    this.change();
  }

  async listHistory({ projectId, agent, cursor, treeId }: {projectId: string; agent: Agent; cursor?: string | null; treeId?: string}) {
    const project = this.store.projectAt(projectId,treeId);
    const { rpc } = await this.remote(project);
    return rpc.request('list', { project, agent: agentName(agent), cursor }, 100000);
  }

  async readCodexStatus(id: string) {
    return this.readStatus(id, 'codex');
  }

  async readAgyStatus(id: string) {
    return this.readStatus(id, 'agy');
  }

  private async readStatus(id: string, agent: Agent) {
    const session = this.store.session(id), replica = this.store.replica(id);
    if (session.agent !== agent || !session.nativeId || !replica) return;
    const { rpc } = await this.remote(this.store.effectiveProject(id), replica.service);
    await optionalHostRequest(rpc.request(agent === 'agy' ? 'readAgyStatus' : 'readCodexStatus', { id: replica.remoteId, agent }, 100000));
    if (!this.closed && this.store.replica(id)) await this.update(id);
  }

  async agyQuota(id: string) {
    if (this.store.session(id).agent !== 'agy') throw new Error('请选择 Antigravity 会话。');
    const project = this.store.effectiveProject(id);
    const { rpc } = await this.remote(project, this.store.replica(id)?.service);
    const buckets = await optionalHostRequest(rpc.request('agyQuota', {project, agent: 'agy'}, 30000));
    if (!buckets) throw new Error('请升级开发机上的 Maestro 服务后查询额度。');
    return buckets;
  }

  dismissQuestion(id: string, questionKey: string) {
    if (this.store.dismissQuestion(id, questionKey)) this.change(id);
  }

  setMessageBookmark(id: string, messageId: number, enabled: boolean) {
    this.store.setMessageBookmark(id, messageId, enabled);
    this.change(id);
  }

  async readQuestionChoices(id: string) {
    const s = this.store.session(id), replica = this.store.replica(id);
    if (s.agent !== 'codex' || !s.nativeId || !replica) return;
    const project = this.store.effectiveProject(id);
    const { rpc } = await this.remote(project, replica.service);
    const items = await rpc.request('questionHistory', { project, nativeId: s.nativeId, agent: s.agent }, 100000);
    if (this.closed || !this.store.hasSession(id) || this.store.session(id).nativeId !== s.nativeId) return;
    if (this.store.restoreQuestions(id, items)) this.change(id);
  }

  agentSource(id: string) {
    const { agent, projectId } = this.store.session(id);
    const project = this.store.effectiveProject(id);
    return { agent, project, scope: JSON.stringify([projectId, project.target, project.cwd, agent, project[`${agent}Bin`]]) };
  }

  cachedModels(id: string): Model[] {
    const { scope } = this.agentSource(id);
    const row = this.store.db.prepare('SELECT models FROM model_catalogs WHERE scope=?').get(scope);
    return row ? JSON.parse(row.models as string) : [];
  }

  refreshModels(id: string) {
    const { agent, project, scope } = this.agentSource(id);
    const key = JSON.stringify([id, scope]);
    if (this.modelReads.has(key)) return this.modelReads.get(key)!;
    const work = this.remote(project, this.store.replica(id)?.service).then(async ({ rpc }) => {
      const models = await rpc.request('models', { agent, project }, 100000);
      if (!models?.length) throw new Error('当前 Agent 未返回可用模型。');
      if (!this.closed) this.store.db.prepare('INSERT OR REPLACE INTO model_catalogs SELECT ?,? FROM projects WHERE id=?')
        .run(scope, JSON.stringify(models), project.id);
      if (usesDefaultMacCodex(project, agent)) this.modelReads.delete(key);
      return models;
    }).catch(error => { this.modelReads.delete(key); throw error; });
    this.modelReads.set(key, work);
    return work;
  }

  commandSource(id: string) {
    const { agent, project, scope } = this.agentSource(id);
    return { agent, project, scope: agent === 'agy' ? JSON.stringify([scope, id]) : scope };
  }

  cachedCommands(id: string): Command[] {
    const { scope } = this.commandSource(id);
    const row = this.store.db.prepare('SELECT commands FROM command_catalogs WHERE scope=?').get(scope);
    return row ? JSON.parse(row.commands as string) : [];
  }

  refreshCommands(id: string) {
    const { agent, project, scope } = this.commandSource(id);
    if (this.commandReads.has(scope)) return this.commandReads.get(scope)!;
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
      if (!this.closed && (agent !== 'agy' || this.store.hasSession(id))) this.store.db.prepare('INSERT OR REPLACE INTO command_catalogs SELECT ?,? FROM projects WHERE id=?')
        .run(scope, JSON.stringify(result.commands), project.id);
      return result.commands;
    }).finally(() => this.commandReads.delete(scope));
    this.commandReads.set(scope, work);
    return work;
  }

  selectModel({ id, model, effort = '', turn, nativeTurn }: {id: string; model: string; effort?: string; turn?: string; nativeTurn?: string}) {
    const models = this.cachedModels(id);
    let option = models.find(m => m.id === model);
    if (!option && this.store.session(id).agent === 'agy') {
      const variant = agyVariant(model);
      if (variant && (!effort || effort === variant.effort)) {
        ({ model, effort } = variant);
        option = models.find(m => m.id === model);
      }
    }
    if (!option || (effort && !option.efforts.includes(effort))) throw new Error('请选择列表中的模型和推理等级。');
    const live = turn && nativeTurn && this.store.session(id).agent === 'codex';
    if (live && !effort && option.defaultEffort && option.efforts.includes(option.defaultEffort)) effort = option.defaultEffort;
    this.store.db.prepare('INSERT OR REPLACE INTO model_preferences(sessionId,model,effort) VALUES(?,?,?)').run(id, model, effort);
    this.change(id);
    const preference = { model, effort };
    if (!live) return preference;
    return this.queue('switchModel', id, { turn, expectedNativeTurn: nativeTurn, preference }).then(() => preference);
  }

  async openHistory({ projectId, agent, nativeId, title, treeId }: {projectId: string; agent: Agent; nativeId: string; title?: string; treeId?: string}, expectedLocal?: string) {
    const project = this.store.projectAt(projectId,treeId);
    agentName(agent);
    const { rpc, identity } = await this.remote(project);
    const remoteId = await rpc.request('open', { project, agent, nativeId, id: expectedLocal }, 100000);
    if (this.closed || (expectedLocal && !this.store.hasSession(expectedLocal))) throw new Error('本机会话已关闭');
    const existing = this.store.db
      .prepare('SELECT sessionId FROM replicas WHERE service=? AND remoteId=?')
      .get(identity, remoteId) as {sessionId: string} | undefined;
    let id = existing?.sessionId;
    if (!id) {
      const legacy = this.store
        .sessions()
        .find(
          (s) =>
            s.projectId === projectId &&
            this.store.tree(s.id)?.id === treeId &&
            s.agent === agent &&
            s.nativeId === nativeId &&
            !this.store.replica(s.id),
        );
      const pages: SyncPage[] = [];
      if (legacy) {
        let after = 0;
        do {
          const page = await rpc.request('sync', { id: remoteId, after });
          if (page.missing) throw new Error('远端会话记录缺失。请检查服务数据卷。');
          pages.push(page);
          after = syncCursor(page, after);
          if (after >= page.session.seq) break;
        } while (true);
      }
      id = this.store.transaction(() => {
        const duplicate = this.store.db
          .prepare('SELECT sessionId FROM replicas WHERE service=? AND remoteId=?')
          .get(identity, remoteId) as {sessionId: string} | undefined;
        if (duplicate) return duplicate.sessionId;
        const local = legacy?.id || this.store.createSession(projectId, agent, title);
        if (treeId) this.store.db.prepare('INSERT OR IGNORE INTO session_trees VALUES(?,?)').run(local,treeId);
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

  async queue(method: Mutation, id: string, fields: MutationFields) {
    this.checkWorkingDirectory(id);
    if (this.sending.has(id) || this.store.db.prepare('SELECT 1 FROM outbox WHERE sessionId=?').get(id))
      throw new Error('请等待上一次操作的回执。');
    this.sending.add(id);
    try {
      if (this.updates.has(id)) await this.updates.get(id);
      else if (this.store.replica(id)?.meta === '{}') await this.update(id, true);
      const s = this.store.session(id),
        project = this.store.effectiveProject(id);
      const replica = this.store.replica(id);
      const { identity } = await this.remote(project, replica?.service);
      const meta: Partial<TurnState> = JSON.parse(replica?.meta || '{}');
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
      if ((Object.hasOwn(fields, 'turn') || method === 'clear' || method === 'editQueued') && this.store.db.prepare('SELECT 1 FROM outbox WHERE sessionId=?').get(id))
        throw new Error('正在核对发送回执，请在重连后查看本轮记录。');
    } finally {
      this.sending.delete(id);
    }
  }

  send({ id, text, images, confirmed, steerTurn, expectedTurn, expectedNativeTurn }: SendInput) {
    const message = messageInput({ text, images });
    this.checkWorkingDirectory(id);
    const command = sessionCommand(message.text);
    const agent = this.store.session(id).agent;
    if (command?.name === 'goal' || (agent === 'codex' && command?.name === 'fast')) {
      if (message.images.length) throw new Error('请先移除图片，再使用会话命令。');
      if (agent === 'agy') {
        const turn = steerTurn ?? expectedTurn;
        return this.queue('agyGoal', id, {message, confirmed: !!confirmed, preference: this.store.modelPreference(id),
          ...(turn !== undefined ? {turn} : {})});
      }
      if (steerTurn && liveSessionCommand(message.text)) return this.queue('codexCommand', id, { turn: steerTurn, message });
    }
    if (!command && !steerTurn) {
      const review = this.store.db.prepare('SELECT url,base,head FROM commit_reviews WHERE reviewer=? AND result IS NULL').get(id);
      if (review) {
        const range = 'git diff ' + review.base + '...' + review.head;
        if (!message.text.includes(range)) {
          message.text = messageInput({text: ['请审阅 ' + review.url, range, message.text].join('\n')}).text;
        }
      }
    }
    if (command?.args && command.name === 'compact' && this.store.session(id).agent === 'codex') {
      throw new Error('/' + command.name + ' 请单独发送。');
    }
    if (command?.name === 'clear') {
      if (message.images.length) throw new Error('请先移除图片，再重置上下文。');
      return this.queue('clear', id, { confirmed: !!confirmed, message: { text: command.args.trim().slice(0, 100) },
        ...(expectedTurn !== undefined ? { turn: expectedTurn } : {}) });
    }
    if (steerTurn) {
      if (command && (agent !== 'codex' || !skillCommand(command)?.name))
        throw new Error('请在本轮结束后使用此命令。运行期间可追加文字、图片或使用 /skill 技能名 任务。');
      if (expectedNativeTurn !== undefined) return this.queue('answerQuestion', id, { turn: steerTurn, expectedNativeTurn, message });
      return this.queue('steer', id, { turn: steerTurn, message });
    }
    return this.queue('send', id, { message, confirmed: !!confirmed, preference: this.store.modelPreference(id),
      ...(expectedTurn !== undefined ? { turn: expectedTurn } : {}) });
  }
  enqueue({id,text,images,expectedTurn}: SendInput) {
    const message = messageInput({text,images});
    if (!canQueueMessage(message.text)) throw new Error('请单独使用会话命令。');
    return this.queue('enqueue',id,{turn:expectedTurn,message,preference:this.store.modelPreference(id)});
  }
  async queuedText(id: string, key: string) {
    const replica = this.store.replica(id);
    if (!replica) throw new Error('远端会话不存在。');
    const {rpc} = await this.remote(this.store.effectiveProject(id),replica.service);
    const text = await optionalHostRequest(rpc.request('queuedText', { id: replica.remoteId, key }));
    if (text === undefined) throw new Error('请更新开发机上的 Maestro 服务后再编辑排队消息。');
    return text;
  }
  editQueued(id: string, key: string, previousText: string, text: string) {
    if (typeof text !== 'string' || text.length > 200000 || !canQueueMessage(text)) throw new Error('请输入 20 万字符以内的消息，命令请单独发送。');
    return this.queue('editQueued',id,{key,previousText,message:{text:text.trim()}});
  }
  promoteQueued(id: string, key: string, turn: string) { return this.queue('promoteQueued',id,{turn,key}); }
  acknowledge(id: string, turn: string) {return this.queue('acknowledge',id,{confirmed:true,turn});}
  withdraw(id: string, key: string) { return this.queue('withdraw',id,{key}); }
  resumeQueue(id: string, confirmed: boolean) { return this.queue('resumeQueue',id,{confirmed}); }
  endChoice(id: string, turn: string, key: string) { return this.queue('stop',id,{turn,key}); }
  stop(id: string, expectedTurn?: string) {
    return this.queue('stop', id, expectedTurn === undefined ? {} : { turn: expectedTurn });
  }
  answer({ id, key, answer }: {id: string; key: string; answer: string}) {
    return this.queue('answer', id, { key, answer });
  }

  refresh() {
    if (this.closed) return;
    this.directory.refresh(this.retries);
    if(this.watchAt<=Date.now()){
      this.watchAt=Date.now()+30*60000;
      for(const row of this.store.db.prepare('SELECT projectId FROM prevention_watch').all())void this.inspectPrevention(String(row.projectId));
    }
    if(this.collectAt<=Date.now()){
      this.collectAt=Date.now()+60000;
      for(const row of this.store.db.prepare('SELECT projectId FROM lesson_collection').all()){
        const id=String(row.projectId);
        if(this.collecting.has(id)) continue;
        this.collecting.add(id);
        this.collectLessons(id,true).catch(()=>{}).finally(()=>this.collecting.delete(id));
      }
    }
    const capacity = 8 - this.updates.size;
    if (capacity <= 0) return;
    const now = Date.now();
    const due = this.store.db.prepare(`SELECT r.sessionId,p.target FROM replicas r JOIN sessions s ON r.sessionId=s.id
      JOIN projects p ON p.id=s.projectId`).all()
      .filter(row => !this.retries.has(String(row.target)))
      .map(row => String(row.sessionId))
      .filter(id => !this.sending.has(id) && !this.updates.has(id) && (this.nextSync.get(id) || 0) <= now)
      .sort((a,b) => (this.nextSync.get(a) || 0) - (this.nextSync.get(b) || 0));
    for (const id of due.slice(0, capacity)) this.update(id);
  }

  update(id: string, report = false): Promise<void> {
    if (this.updates.has(id)) return this.updates.get(id)!;
    const work = this.pull(id, report).finally(() => this.updates.delete(id));
    this.updates.set(id, work);
    return work;
  }

  async pull(id: string, report: boolean) {
    const replica = this.store.replica(id);
    const project = this.store.effectiveProject(id);
    if (!replica) return;
    let idle = false;
    try {
      const { rpc } = await this.remote(project, replica.service);
      const op = this.store.db.prepare('SELECT * FROM outbox WHERE sessionId=?').get(id) as {method: Mutation; payload: string} | undefined;
      if (op) {
        const p: MutationFields & {id: string; operation: string} = JSON.parse(op.payload);
        const receipt = await rpc.request('operation', { operation: p.operation });
        if (receipt.id && (receipt.id !== p.id || receipt.method !== op.method)) throw new Error('远端操作回执不匹配。');
        let rejected: Error | undefined;
        if (!receipt.id || receipt.error) {
          try {
            if (receipt.error) throw Object.assign(new Error(receipt.error), { remote: true });
            if (op.method === 'answerQuestion') {
              const result = await optionalHostRequest(rpc.request('answerQuestion', p));
              if (result === undefined) throw Object.assign(new Error('请更新开发机上的 Maestro 服务后再向当前轮次提交回答。'), {remote:true});
            } else if (op.method === 'agyGoal') {
              const result = await optionalHostRequest(rpc.request('agyGoal', p));
              if (result === undefined) throw Object.assign(new Error('请更新开发机上的 Maestro 服务后再使用 Antigravity 目标。'), {remote:true});
            } else if (op.method === 'switchModel') {
              const result = await optionalHostRequest(rpc.request('switchModel', p));
              if (result !== true) throw Object.assign(new Error('请更新开发机上的 Maestro 服务后再切换本轮模型。'), {remote:true});
            } else if (op.method === 'codexCommand') {
              const result = await optionalHostRequest(rpc.request(op.method, p));
              if (result === undefined) throw Object.assign(new Error('请更新开发机上的 Maestro 服务后再使用运行中的会话命令。'), {remote:true});
            } else if (op.method === 'clear') {
              const result = await optionalHostRequest(rpc.request('clear', p));
              if (result === undefined) throw Object.assign(new Error('请更新开发机上的 Maestro 服务后再重置上下文。'), {remote:true});
            } else if (op.method === 'editQueued' || op.method === 'promoteQueued') {
              const result = await optionalHostRequest(rpc.request(op.method, p));
              if (result === undefined) throw Object.assign(new Error('请更新开发机上的 Maestro 服务后再操作排队消息。'), {remote:true});
            } else if (op.method === 'send') {
              await rpc.request('send', p, 45000, 'reject');
            } else await rpc.request(op.method, p);
          } catch (err) {
            if (!(err instanceof Error && 'remote' in err && err.remote)) throw err;
            if (/SQLITE_BUSY|database (?:table )?is locked/iu.test(err.message)) {
              throw new Error('服务正在切换或写入，将重新核对操作回执。');
            }
            rejected = err;
          }
        }
        this.store.transaction(() => {
          this.store.db.prepare('DELETE FROM outbox WHERE sessionId=?').run(id);
          if (op.method === 'switchModel') {
            if (rejected) this.store.entry(id, { kind: 'notice', body: '未确认本轮切换，已保留下一轮模型设置。' + rejected.message });
            else this.store.db.prepare('DELETE FROM model_preferences WHERE sessionId=? AND operation=?').run(id, p.operation);
          } else if (rejected) this.store.entry(id, { kind: 'error', body: rejected.message });
        });
        this.change(id);
        if (rejected && report && op.method !== 'switchModel') throw rejected;
      }
      let after = replica.cursor;
      while (!this.closed) {
        const page = await rpc.request('sync', { id: replica.remoteId, after });
        if (this.closed || !this.store.replica(id)) return;
        if (page.missing) {
          if (page.deleted) {
            this.store.deleteSession(id);
            this.forgetSessions([id]);
            this.change();
            return;
          }
          if (replica.cursor || replica.meta !== '{}')
            throw new Error('远端会话记录缺失。请检查服务数据卷。');
          break;
        }
        idle = ['idle', 'unknown'].includes(page.session.state);
        after = syncCursor(page, after);
        if (this.store.apply(id, page)) this.change(id);
        if (after >= page.session.seq) break;
      }
      this.nextSync.set(id, Date.now() + (idle ? 3500 : 0));
      if (this.offline.delete(id)) this.change(id);
    } catch (cause) {
      const err = cause instanceof Error ? cause : new Error(String(cause));
      if (this.closed || !this.store.replica(id)) return;
      this.nextSync.set(id, Date.now() + 3000);
      if (report && 'remote' in err && err.remote) throw err;
      if (this.offline.get(id) !== err.message) {
        this.offline.set(id, err.message);
        this.change(id);
      }
    }
  }

  async shutdown() {
    clearInterval(this.timer);
    this.serviceUpdates?.close();
    await this.directory.flushWrites();
    this.closed = true;
    for (const { rpc } of this.connections.values()) rpc.close();
    await Promise.allSettled([...this.updates.values(), this.directory.shutdown()]);
  }
}
