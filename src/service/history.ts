import { childActivities, planEntry } from '../core/taskProgress.ts';
import { agyChanges } from '../core/diffs.ts';
import type { NotificationHandler } from '../core/rpc.ts';
import type { AgyTool, CodexItem, Job, RpcResults } from '../core/protocol.ts';
import type { Agent, AgentProject, Entry, HistoryPage } from '../core/types.ts';
import { posix } from 'node:path';
import { goalControl } from '../core/codexCommands.ts';
import { runsCodexGoal } from '../core/commands.ts';
import { activity, codexItemKey, codexSkills, readWeeklyLimit, threadStatus } from '../core/codex.ts';
import { agyCommandUpdates, initializeAgy, openAgySession, toolBody } from '../core/agy.ts';
import { agyModels, codexModels } from '../core/models.ts';
import { type Rpc, unsupported } from '../core/rpc.ts';
import { agyHistoryScope, listAgyModels, readAgyQuota, readGitBranch } from '../core/ssh.ts';
import { agySessionStatus } from '../core/agyStatus.ts';
import { connectAgent } from './agent.ts';

function sameDirectory(a: string, b: string) {
  return typeof a === 'string' && posix.isAbsolute(a) && posix.resolve(a) === posix.resolve(b);
}

async function listPage(rpc: Rpc, agent: Agent, project: AgentProject, cursor?: string | null): Promise<HistoryPage> {
  const { cwd } = project;
  const codex = agent === 'codex';
  const page = codex
    ? await rpc.request('thread/list', {
        cwd,
        cursor,
        limit: 50,
        sortKey: 'updated_at',
        sourceKinds: ['cli', 'exec', 'appServer', 'vscode'],
        modelProviders: [],
        currentAccountOnly: true,
      }).then(result => ({
        rows: result.data.map(s => ({ ...s, nativeId: s.id, updatedAt: s.updatedAt * 1000 })),
        cursor: result.nextCursor,
      }))
    : await rpc.request('session/list', { cwd, cursor }).then(result => ({
        rows: result.sessions.map(s => ({ ...s, nativeId: s.sessionId, updatedAt: Date.parse(s.updatedAt) || null })),
        cursor: result.nextCursor,
      }));
  let rows = page.rows.filter((s) => sameDirectory(s.cwd, cwd));
  if (!codex && rows.length) {
    const scope = await agyHistoryScope(project, rows.map((row) => row.nativeId));
    rows = rows.filter((row) => scope[row.nativeId] !== false);
  }
  return {
    sessions: rows.map((s) => ({
      nativeId: s.nativeId,
      title: (s.name || s.title || s.preview || '终端会话').slice(0, 120),
      updatedAt: s.updatedAt,
      agent,
    })),
    cursor: page.cursor || null,
  };
}

async function* projectPages(rpc: Rpc, job: Job) {
  let cursor = job.cursor;
  const seen = new Set([cursor]);
  do {
    const page = await listPage(rpc, job.agent, job.project, cursor);
    cursor = page.cursor;
    if (cursor && seen.has(cursor)) throw new Error('远端返回了重复的历史分页游标。');
    seen.add(cursor);
    if (page.sessions.length) yield page;
  } while (cursor);
}

function codexItem(item: CodexItem, goalTurn?: string, legacyKeys = false): Entry | undefined {
  if (item.type === 'userMessage') {
    const body = [],
      images = [];
    for (const block of item.content || []) {
      if (block.type === 'text') body.push(block.text);
      else if (block.type === 'image' && block.url?.startsWith('data:image/')) {
        const [header, data] = block.url.split(',');
        images.push({ mime: header.slice(5).split(';')[0], data, name: '终端图片' });
      } else if (block.path || block.url) body.push(block.path || block.url);
    }
    return { key: 'user:' + item.id, kind: 'user', body: body.join('\n'), images };
  }
  if (['agentMessage', 'plan'].includes(item.type))
    return { key: codexItemKey('ai', item.id, legacyKeys ? undefined : goalTurn), kind: 'assistant', body: item.text, questions: item.questions || undefined };
  const desc = activity(item);
  if (desc) return { key: codexItemKey('tool', item.id, legacyKeys && item.type !== 'fileChange' ? undefined : goalTurn), kind: 'tool', label: desc[0], fileChanges: item.type === 'fileChange' && item.status !== 'failed' ? item.changes : undefined, body: desc[1] };
}

export class MissingGoalAnchor extends Error {
  readonly cleared: boolean;
  constructor(cleared: boolean) {
    super('无法定位上次同步的 Codex 原生轮次，请核对远端历史。');
    this.cleared = cleared;
  }
}

function isThreadError(cause: unknown, message: string) {
  return cause instanceof Error && 'remote' in cause && cause.remote === true && 'code' in cause &&
    cause.code === -32600 && cause.message === message;
}

async function codexHistory(rpc: Rpc, job: Job, version?: string, beforeLiveTurn?: () => string | undefined) {
  const threadId = job.nativeId;
  let metadata;
  try { metadata = await rpc.request('thread/read', { threadId, includeTurns: false }); }
  catch (cause) {
    if ((job.mode === 'recover' || job.mode === 'goalStatus') && threadId &&
        (isThreadError(cause, 'thread not loaded: ' + threadId) || isThreadError(cause, 'thread not found: ' + threadId))) {
      try { await rpc.request('thread/goal/get', { threadId }); }
      catch (goalError) {
        if (isThreadError(goalError, 'thread not found: ' + threadId))
          return { missingThread: threadId, note: 'Codex 未找到此原生会话。请核对后解除关联。' };
        throw goalError;
      }
    }
    throw cause;
  }
  let { thread } = metadata;
  if (thread.id !== threadId || !sameDirectory(thread.cwd, job.project.cwd))
    throw new Error('原生会话不属于此项目。');
  if (job.mode === 'goalStatus') return goalControl(rpc, thread.id, 'status');
  const codexStatus = threadStatus(metadata, version);
  if (job.mode === 'codexStatus') {
    codexStatus.weekly = await readWeeklyLimit(rpc, 3000).catch(() => undefined);
    return { codexStatus };
  }
  const recoveringGoal = job.mode === 'recover' && (job.goalAction === 'start' || job.goalAction === 'resume' || (job.goalAction === 'clear' && !!job.goalCheckpoint) || (!job.goalAction && runsCodexGoal(job.message.text)));
  const recoveringControl = job.mode === 'recover' && !!job.goalAction && !recoveringGoal;
  let goalStatus: string | undefined, goalError: string | undefined;
  if (recoveringGoal || recoveringControl) {
    try { goalStatus = (await rpc.request('thread/goal/get', { threadId })).goal?.status ?? 'cleared'; }
    catch (cause) { goalStatus = 'unknown'; goalError = String(cause); }
  }
  if (recoveringControl) return { goalStatus, active: thread.status?.type === 'active', error: goalError };
  const anchor = job.goalCheckpoint?.turnId ?? job.nativeTurn;
  let turns;
  if (thread.historyMode === 'paginated') {
    turns = [];
    let cursor;
    const seen = new Set<string>();
    do {
      const page: RpcResults['thread/turns/list'] = await rpc.request('thread/turns/list', {
        threadId,
        cursor,
        sortDirection: recoveringGoal ? 'desc' : 'asc',
        itemsView: 'full',
      });
      turns.push(...page.data);
      if (recoveringGoal && anchor && page.data.some(turn => turn.id === anchor)) break;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('远端返回了重复的轮次分页游标。');
      if (cursor) seen.add(cursor);
    } while (cursor);
    if (recoveringGoal) turns.reverse();
  } else {
    ({ thread } = await rpc.request('thread/read', { threadId, includeTurns: true }));
    turns = thread.turns;
  }
  if (job.mode === 'questionHistory') return turns.flatMap(t => t.items
    .filter(item => item.type === 'agentMessage' && item.questions?.length)
    .map(item => ({ itemId: item.id, nativeTurn: t.id, questions: item.questions })));
  const active = thread.status?.type === 'active' || turns.at(-1)?.status === 'inProgress';
  let matching = turns;
  if (job.mode === 'recover') {
    const checkpoint = job.goalCheckpoint;
    if (recoveringGoal) {
      const index = turns.findIndex(t => t.id === anchor);
      if (index >= 0) matching = turns.slice(index + (checkpoint?.after ? 1 : 0));
      else if (!(checkpoint?.after && anchor === '')) {
        throw new MissingGoalAnchor(goalStatus === 'cleared' && !active);
      }
    } else matching = turns.filter(t => t.id === anchor);
  }
  if (beforeLiveTurn) {
    const first = beforeLiveTurn();
    const boundary = matching.findIndex(t => t.id === first || t.status === 'inProgress');
    if (boundary >= 0) matching = matching.slice(0, boundary);
  }
  const entries = matching.flatMap((turn) => {
    const children = childActivities();
    return turn.items.flatMap((item) => {
      const legacy = !job.goalCheckpoint || (job.goalCheckpoint.legacyKeys && turn.id === job.goalCheckpoint.turnId);
      const native = recoveringGoal ? turn.id : undefined;
      const entry = children(item, codexItemKey('tool', 'children', native)) ?? codexItem(item, native, recoveringGoal && legacy);
      if (!entry || (job.mode === 'recover' && entry.kind === 'user')) return [];
      return [
        {
          ...entry,
          key: job.mode === 'recover' ? entry.key : turn.id + '/' + entry.key,
          nativeTurn: entry.questions?.length ? turn.id : undefined,
          time: item.startedAtMs,
        },
      ];
    });
  });
  const last = matching.at(-1);
  const status = last?.status === 'interrupted' && last.completedAt == null ? 'unknown' : last?.status;
  if (job.mode === 'read') codexStatus.weekly = await readWeeklyLimit(rpc, 3000).catch(() => undefined);
  const error = goalError || last?.error?.message;
  return { entries, active, status, error, goalStatus, codexStatus, lastTurn: status === 'unknown' || status === 'inProgress' ? undefined : last?.id };
}

export async function replayGoalHistory(rpc: Rpc, job: Job, expectedStatus?: string, beforeLiveTurn?: () => string | undefined) {
  const snapshot = await codexHistory(rpc, { ...job, mode: 'recover', goalAction: 'resume' }, undefined, beforeLiveTurn);
  if (!('lastTurn' in snapshot) || snapshot.goalStatus === 'unknown')
    throw new Error('无法核对目标的原生历史。');
  if (expectedStatus && (snapshot.active || snapshot.goalStatus !== expectedStatus))
    throw new Error('回放历史时原生目标或执行轮次已变化。');
  return snapshot;
}

export async function history(job: Job) {
  const { agent, project, nativeId } = job;
  if (job.mode === 'agyQuota') return readAgyQuota(project);
  if (job.mode === 'commands') {
    const available = agyCommandUpdates();
    const { rpc } = await connectAgent(job, available.notify, (...[method]) => { throw unsupported(method); });
    try {
      if (agent === 'codex') {
        const skills = await codexSkills(rpc, project.cwd);
        return { commands: skills.map(s => ({ name: s.name, description: s.shortDescription || s.description })) };
      }
      const { caps } = await initializeAgy(rpc);
      if (!caps.sessionCapabilities?.resume && !caps.loadSession) throw new Error('agy 未声明会话恢复能力。');
      const opened = await openAgySession(rpc, caps, project.cwd, nativeId);
      const id = nativeId || opened.sessionId;
      try {
        const list = await available.read(id, rpc);
        if (!list) throw new Error('agy 尚未提供命令列表。');
        return { nativeId: id, commands: list.map(c => ({ name: c.name, description: c.description })) };
      } catch (err) { return { nativeId: id, error: (err instanceof Error ? err.message : String(err)) }; }
    } finally { rpc.close(); }
  }
  const entries: Entry[] = [];
  const tools = new Map<string, AgyTool>();
  const agyStatus = agySessionStatus();
  let group = 0, turn = 0, previous: string | null, userId: string | undefined;
  const notify: NotificationHandler = (...event) => {
    const [method, params] = event;
    if (method !== 'session/update' || params.sessionId !== nativeId || !params.update) return;
    agyStatus.notify(...event);
    if (job.mode === 'agyStatus') return;
    const u = params.update;
    if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'user_message_chunk') {
      const kind = u.sessionUpdate.startsWith('user') ? 'user' : 'assistant';
      if (kind === 'user' && (previous !== kind || (u.messageId && userId !== u.messageId))) { turn++; userId = u.messageId; }
      if (previous !== kind) group++;
      previous = kind;
      const key = kind + '/' + (u.messageId || group);
      if (u.content.type === 'text') entries.push({ kind, key, body: u.content.text, append: true });
      if (u.content.type === 'image')
        entries.push({
          kind,
          key,
          body: '',
          append: true,
          images: [{ mime: u.content.mimeType, data: u.content.data, name: '终端图片' }],
        });
    } else if (u.sessionUpdate === 'plan') {
      previous = null;
      entries.push(planEntry('turn-' + turn + '/plan', u.entries || []));
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      previous = null;
      const tool = { ...tools.get(u.toolCallId), ...u };
      tools.set(u.toolCallId, tool);
      entries.push({
        key: 'turn-' + turn + '/tool:' + u.toolCallId,
        kind: 'tool',
        label: tool.title || '工具调用',
        fileChanges: tool.status === 'failed' ? undefined : agyChanges(tool), body: toolBody(tool),
      });
    }
  };
  if (job.mode === 'models' && agent === 'agy') return agyModels(await listAgyModels(project));
  let connection: Rpc | undefined;
  const statusTimeout = job.mode === 'goalStatus' ? new Error('查询目标状态超时，请稍后重试。') : undefined;
  const statusTimer = statusTimeout && setTimeout(() => connection?.close(statusTimeout), 10000);
  try {
    const { rpc, version } = await connectAgent(job, notify, (...[method]) => { throw unsupported(method); }, rpc => { connection = rpc; });
    let agyVersion: string | undefined;
    if (agent === 'codex') {
      if (job.mode === 'models') return await codexModels(rpc);
      if (job.mode !== 'list') return await codexHistory(rpc, job, version);
    }
    else {
      const { caps, version } = await initializeAgy(rpc);
      agyVersion = version;
      if (job.mode === 'agyStatus' && nativeId) {
        const opened = await openAgySession(rpc, caps, project.cwd, nativeId);
        const branch = await readGitBranch(project).catch(() => undefined);
        return { agyStatus: agyStatus.open(nativeId, opened, {cwd: project.cwd, version, branch}) };
      }
      if (!caps.sessionCapabilities?.list) throw new Error('agy 未声明历史查询能力。');
      if (job.mode !== 'list' && job.mode !== 'inspect' && !caps.loadSession) throw new Error('agy 未声明历史加载能力。');
    }
    for await (const page of projectPages(rpc, job)) {
      if (job.mode === 'list') return page;
      if (page.sessions.some((s) => s.nativeId === nativeId)) {
        if (job.mode === 'inspect') return {};
        const opened = await rpc.request('session/load', { sessionId: nativeId, cwd: project.cwd, mcpServers: [] });
        if (job.mode !== 'read' || !nativeId) return { entries };
        const branch = await readGitBranch(project).catch(() => undefined);
        return { entries, agyStatus: agyStatus.open(nativeId, opened, {cwd: project.cwd, version: agyVersion, branch}) };
      }
    }
    if (job.mode === 'list') return { sessions: [], cursor: null };
    throw new Error('此账号和目录下找不到原生会话。请检查远端历史或新建会话。');
  } catch (err) {
    if (job.mode === 'recover' && job.goalAction === 'clear' && err instanceof MissingGoalAnchor && err.cleared)
      return { clearedWithMissingAnchor: true, error: err.message };
    if (statusTimeout && err === statusTimeout) return { note: statusTimeout.message };
    if (/authenticat|log.?in|sign.?in/i.test((err instanceof Error ? err.message : String(err))))
      throw new Error('请在开发机上登录 ' + agent + ' 后重试。' + (err instanceof Error ? err.message : String(err)));
    throw err;
  } finally {
    clearTimeout(statusTimer);
    connection?.close();
  }
}
