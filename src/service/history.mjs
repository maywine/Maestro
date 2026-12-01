import { posix } from 'node:path';
import { activity, codexSkills, initializeCodex, readWeeklyLimit, threadStatus } from '../core/codex.mjs';
import { agyCommandUpdates, initializeAgy, openAgySession, toolBody } from '../core/agy.mjs';
import { agyModels, codexModels } from '../core/models.mjs';
import { Rpc, unsupported } from '../core/rpc.mjs';
import { agyHistoryScope, listAgyModels, openAgent } from '../core/ssh.mjs';

function sameDirectory(a, b) {
  return typeof a === 'string' && posix.isAbsolute(a) && posix.resolve(a) === posix.resolve(b);
}

async function listPage(rpc, agent, project, cursor) {
  const { cwd } = project;
  const codex = agent === 'codex';
  const result = codex
    ? await rpc.request('thread/list', {
        cwd,
        cursor,
        limit: 50,
        sortKey: 'updated_at',
        sourceKinds: ['cli', 'exec', 'appServer', 'vscode'],
        modelProviders: [],
        currentAccountOnly: true,
      })
    : await rpc.request('session/list', { cwd, cursor });
  let rows = (codex ? result.data : result.sessions).filter((s) => sameDirectory(s.cwd, cwd));
  if (!codex && rows.length) {
    const scope = await agyHistoryScope(project, rows.map((row) => row.sessionId));
    rows = rows.filter((row) => scope[row.sessionId] !== false);
  }
  return {
    sessions: rows.map((s) => ({
      nativeId: codex ? s.id : s.sessionId,
      title: (s.name || s.title || s.preview || '终端会话').slice(0, 120),
      updatedAt: codex ? s.updatedAt * 1000 : Date.parse(s.updatedAt) || null,
      agent,
    })),
    cursor: result.nextCursor || null,
  };
}

async function* projectPages(rpc, job) {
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

function codexItem(item) {
  if (item.type === 'userMessage') {
    const body = [],
      images = [];
    for (const block of item.content) {
      if (block.type === 'text') body.push(block.text);
      else if (block.type === 'image' && block.url?.startsWith('data:image/')) {
        const [header, data] = block.url.split(',');
        images.push({ mime: header.slice(5).split(';')[0], data, name: '终端图片' });
      } else if (block.path || block.url) body.push(block.path || block.url);
    }
    return { key: 'user:' + item.id, kind: 'user', body: body.join('\n'), images };
  }
  if (['agentMessage', 'plan'].includes(item.type))
    return { key: 'ai:' + item.id, kind: 'assistant', body: item.text, questions: item.questions || undefined };
  const desc = activity(item);
  if (desc) return { key: 'tool:' + item.id, kind: 'tool', label: desc[0], body: desc[1] };
}

async function codexHistory(rpc, job, version) {
  const threadId = job.nativeId;
  let { thread } = await rpc.request('thread/read', { threadId, includeTurns: false });
  if (thread.id !== threadId || !sameDirectory(thread.cwd, job.project.cwd))
    throw new Error('原生会话不属于此项目。');
  const codexStatus = threadStatus({ thread }, version);
  if (job.mode === 'codexStatus') {
    codexStatus.weekly = await readWeeklyLimit(rpc, 3000).catch(() => undefined);
    return { codexStatus };
  }
  let turns;
  if (thread.historyMode === 'paginated') {
    turns = [];
    let cursor;
    do {
      const page = await rpc.request('thread/turns/list', {
        threadId,
        cursor,
        sortDirection: 'asc',
        itemsView: 'full',
      });
      turns.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
  } else {
    ({ thread } = await rpc.request('thread/read', { threadId, includeTurns: true }));
    turns = thread.turns;
  }
  if (job.mode === 'questionHistory') return turns.flatMap(t => t.items
    .filter(item => item.type === 'agentMessage' && item.questions?.length)
    .map(item => ({ itemId: item.id, questions: item.questions })));
  const active = thread.status?.type === 'active' || turns.at(-1)?.status === 'inProgress';
  const matching = job.mode === 'recover' ? turns.filter((t) => t.id === job.nativeTurn) : turns;
  const entries = matching.flatMap((turn) =>
    turn.items.flatMap((item) => {
      const entry = codexItem(item);
      if (!entry || (job.mode === 'recover' && entry.kind === 'user')) return [];
      return [
        {
          ...entry,
          key: job.mode === 'recover' ? entry.key : turn.id + '/' + entry.key,
          time: item.startedAtMs,
        },
      ];
    }),
  );
  const last = matching.at(-1);
  const status = last?.status === 'interrupted' && last.completedAt == null ? 'unknown' : last?.status;
  if (job.mode === 'read') codexStatus.weekly = await readWeeklyLimit(rpc, 3000).catch(() => undefined);
  return { entries, active, status, error: last?.error?.message, codexStatus };
}

export async function history(job) {
  const { agent, project, nativeId } = job;
  if (job.mode === 'commands') {
    const available = agyCommandUpdates();
    const rpc = new Rpc(openAgent(project, agent, nativeId), available.notify, method => { throw unsupported(method); });
    try {
      if (agent === 'codex') {
        await initializeCodex(rpc);
        const skills = await codexSkills(rpc, project.cwd);
        return { commands: skills.map(s => ({ name: s.name, description: s.shortDescription || s.description })) };
      }
      const caps = await initializeAgy(rpc);
      if (!caps.sessionCapabilities?.resume && !caps.loadSession) throw new Error('agy 未声明会话恢复能力。');
      const opened = await openAgySession(rpc, caps, project.cwd, nativeId);
      const id = nativeId || opened.sessionId;
      try {
        const list = await available.read(id, rpc);
        if (!list) throw new Error('agy 尚未提供命令列表。');
        return { nativeId: id, commands: list.map(c => ({ name: c.name, description: c.description })) };
      } catch (err) { return { nativeId: id, error: err.message }; }
    } finally { rpc.close(); }
  }
  const entries = [];
  const tools = new Map();
  let group = 0,
    previous;
  const notify = (method, { sessionId, update: u }) => {
    if (method !== 'session/update' || sessionId !== nativeId || !u) return;
    if (['agent_message_chunk', 'user_message_chunk'].includes(u.sessionUpdate)) {
      const kind = u.sessionUpdate.startsWith('user') ? 'user' : 'assistant';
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
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      previous = null;
      const tool = { ...tools.get(u.toolCallId), ...u };
      tools.set(u.toolCallId, tool);
      entries.push({
        key: 'tool:' + u.toolCallId,
        kind: 'tool',
        label: tool.title || '工具调用',
        body: toolBody(tool),
      });
    }
  };
  if (job.mode === 'models' && agent === 'agy') return agyModels(await listAgyModels(project));
  const rpc = new Rpc(openAgent(project, agent), notify, (method) => {
    throw unsupported(method);
  });
  try {
    if (agent === 'codex') {
      const version = await initializeCodex(rpc);
      if (job.mode === 'models') return await codexModels(rpc);
      if (job.mode !== 'list') return await codexHistory(rpc, job, version);
    }
    else {
      const caps = await initializeAgy(rpc);
      if (!caps.sessionCapabilities?.list) throw new Error('agy 未声明历史查询能力。');
      if (job.mode !== 'list' && job.mode !== 'inspect' && !caps.loadSession) throw new Error('agy 未声明历史加载能力。');
    }
    for await (const page of projectPages(rpc, job)) {
      if (job.mode === 'list') return page;
      if (page.sessions.some((s) => s.nativeId === nativeId)) {
        if (job.mode === 'inspect') return {};
        await rpc.request('session/load', { sessionId: nativeId, cwd: project.cwd, mcpServers: [] });
        return { entries };
      }
    }
    if (job.mode === 'list') return { sessions: [], cursor: null };
    throw new Error('此账号和目录下找不到原生会话。请检查远端历史或新建会话。');
  } catch (err) {
    if (/authenticat|log.?in|sign.?in/i.test(err.message))
      throw new Error('请在开发机上登录 ' + agent + ' 后重试。' + err.message);
    throw err;
  } finally {
    rpc.close();
  }
}
