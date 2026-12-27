import { childActivities, planEntry } from './taskProgress.ts';
import { realpath } from 'node:fs/promises';
import { CodexGoalRun, checkpointGoalThread, fastCommand, goalControl, goalResult } from './codexCommands.ts';
import { patchFiles } from './diffs.ts';
import type { AgentContext, CodexItem, CodexTurn, Notification, RateLimits, Skill, ThreadResponse, TokenUsage } from './protocol.ts';
import type { NotificationHandler, RequestHandler, Rpc } from './rpc.ts';
import type { CodexStatus, ImageData } from './types.ts';
import { unsupported } from './rpc.ts';
import { readGitBranch } from './ssh.ts';
import { codexModels } from './models.ts';
import { chooseInvocation, chooseItem, chooseModel, liveSessionCommand, runsCodexGoal, sessionCommand, skillCommand } from './commands.ts';

const choices = [{ id: 'no', label: '拒绝' }, { id: 'yes', label: '允许本次' }];

export function codexItemKey(kind: 'ai' | 'tool', id: string, goalTurn?: string) {
  return (goalTurn ? 'native-turn:' + goalTurn + '/' : '') + kind + ':' + id;
}

export function activity(item: CodexItem): [string, string] | null {
  switch (item.type) {
    case 'contextCompaction': return ['压缩上下文', ''];
    case 'commandExecution':
      return ['执行命令', [item.command, item.aggregatedOutput].filter(Boolean).join('\n')];
    case 'fileChange':
      return ['修改文件', (item.changes || []).map(c => [c.path, c.diff].filter(Boolean).join('\n')).join('\n')];
    case 'mcpToolCall': return ['调用工具', [item.server, item.tool].filter(Boolean).join(' / ')];
    case 'dynamicToolCall': return ['调用工具', item.tool || ''];
    case 'webSearch': return ['搜索', item.query || ''];
    default: return null;
  }
}

export function threadStatus(response: ThreadResponse, version?: string): CodexStatus {
  const { thread } = response;
  return {
    model: response.model ?? thread.model,
    serviceTier: response.serviceTier === null ? 'default' : response.serviceTier,
    effort: Object.hasOwn(response, 'reasoningEffort') ? response.reasoningEffort : thread.reasoningEffort,
    cwd: response.cwd ?? thread.cwd,
    branch: thread.gitInfo?.branch,
    version,
  };
}

function weeklyLimit(snapshot?: RateLimits) {
  if (!snapshot || (snapshot.limitId && snapshot.limitId !== 'codex')) return;
  const window = [snapshot.primary, snapshot.secondary].find(w => w?.windowDurationMins === 7 * 24 * 60);
  if (window && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100)
    return { remaining: 100 - window.usedPercent, resetsAt: window.resetsAt };
}

export async function readWeeklyLimit(rpc: Rpc, timeout: number) {
  const result = await rpc.request('account/rateLimits/read', {}, timeout);
  return weeklyLimit(result.rateLimitsByLimitId?.codex ?? result.rateLimits);
}

type CodexInput =
  | { type: 'text'; text: string; text_elements: never[] }
  | { type: 'image'; url: string }
  | { type: 'skill'; name: string; path: string };

function userInput(text: string | undefined, images: ImageData[], skills: Skill[] = []) {
  const input: CodexInput[] = images.map(img => ({ type: 'image' as const, url: `data:${img.mime};base64,${img.data}` }));
  if (text) input.unshift({ type: 'text', text, text_elements: [] });
  for (const { name, path } of skills) input.push({ type: 'skill', name, path });
  return input;
}

export async function codexSkills(rpc: Pick<Rpc, 'request'>, cwd: string) {
  const { data } = await rpc.request('skills/list', { cwds: [cwd] });
  return data.filter(group => data.length === 1 || group.cwd === cwd).flatMap(group => group.skills)
    .filter(s => s.enabled && s.path);
}

async function codexInput(ctx: AgentContext, rpc: Rpc): Promise<{note?: string; compact?: boolean; text?: string; skills?: Skill[]}> {
  const { text } = ctx.message;
  if (ctx.literalPrompt) return { text };
  const command = sessionCommand(text);
  if (command?.name === 'help')
    return { note: '/model  选择模型\n/goal [目标|status|pause|resume|clear]  查看或管理目标\n/goal edit [新目标]  修改目标，省略文字可编辑原文\n/fast [on|off|status]  切换或查看快速模式\n/compact  压缩当前上下文\n/clear  重置上下文，保留聊天记录\n/skills  选择当前项目的技能\n$技能名 任务  调用指定技能' };
  if (command?.name === 'compact') {
    if (command.args) throw new Error('/compact 请单独发送。');
    return ctx.session.nativeId ? { compact: true } : { note: '当前会话还没有可压缩的上下文。' };
  }
  if (command?.name === 'model') {
    const models = await codexModels(rpc);
    const model = await chooseModel(ctx, models, command.args, ctx.session.model || ctx.previousStatus?.model);
    if (model == null) return { note: '已停止。' };
    ctx.setModel(model);
    return { note: '下轮使用模型 ' + model };
  }
  return skillInput(ctx, rpc, text, false);
}

async function skillInput(ctx: AgentContext, rpc: Pick<Rpc, 'request'>, text: string, live: boolean) {
  const command = sessionCommand(text);
  const invocation = skillCommand(command);
  if (command && !invocation) throw new Error('此 Codex 命令尚未接入。输入 / 查看可用命令。');
  if (live && invocation && !invocation.name) throw new Error('请先选择要追加的技能。');
  const mentions = invocation ? [invocation.name] :
    Array.from(text.matchAll(/(?:^|[\s(（，,。；：、\p{Script=Han}])\$([\p{L}\p{N}_:-]+(?:\.[\p{L}\p{N}_:-]+)*)/gu), m => m[1]);
  if (!mentions.length) return { text };
  const skills = await codexSkills(rpc, ctx.project.cwd);
  if (invocation && !live) {
    const { name, task } = invocation;
    const selection = await chooseInvocation(ctx, skills, name, task, '$', '选择 Codex 技能');
    return selection ? { text: selection.text, skills: [selection.picked] } : { note: '已停止。' };
  }
  const selected = [];
  for (const name of new Set(mentions)) {
    const matches = skills.filter(s => s.name === name);
    if (!matches.length && !invocation) continue;
    if (live && matches.length > 1) throw new Error('有多个名为 ' + name + ' 的技能。请使用「下一轮发送」选择具体技能。');
    const skill = matches.length === 1 ? matches[0] : await chooseItem(ctx, matches, name, '$', '选择同名技能');
    if (!skill) return { note: '已停止。' };
    selected.push(skill);
  }
  if (invocation) text = '$' + invocation.name + (invocation.task ? ' ' + invocation.task : '');
  return { text, skills: selected };
}

export async function runCodex(ctx: AgentContext) {
  let threadId: string, turnId: string, accepting = false;
  const command = sessionCommand(ctx.message.text);
  const goalRun = runsCodexGoal(ctx.message.text) ? new CodexGoalRun() : undefined;
  let status: CodexStatus, weeklyRevision = 0;
  const earlyTurnEvents: Notification[] = [];
  function updateStatus(patch: Partial<CodexStatus>) {
    const next = { ...status, ...patch };
    if (JSON.stringify(next) !== JSON.stringify(status)) ctx.codexStatus(next);
    status = next;
  }
  function updateUsage(usage: TokenUsage) {
    const total = usage?.total?.totalTokens;
    if (ctx.measureUsage && typeof total === 'number' && Number.isSafeInteger(total) && total >= 0)
      updateStatus({totalTokens:total});
    const tokens = usage?.last?.totalTokens, window = usage?.modelContextWindow;
    if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0)
      updateStatus({ context: { tokens, window: typeof window === 'number' && Number.isSafeInteger(window) && window > 0 ? window : undefined } });
  }
  let completed!: (turn: CodexTurn) => void, compactStarted: ((id: string) => void) | null;
  const completion = new Promise<CodexTurn>(resolve => { completed = resolve; });
  const earlyCompletions = new Map<string, CodexTurn>();
  const commands = new Map<string, string>();
  let children = childActivities();
  let childTurn: string | undefined;
  const detailsByItem = new Map<string, string>();
  let startupEvents: Notification[] | undefined = goalRun ? [] : undefined;
  const listening = Promise.withResolvers<void>();
  const handleNotification: NotificationHandler = (...[method, p]) => {
    if (method === 'account/rateLimits/updated' && accepting) {
      const weekly = weeklyLimit(p.rateLimits);
      if (weekly) { weeklyRevision++; updateStatus({ weekly }); }
      return;
    }
    if (!accepting || p.threadId !== threadId) return;
    if (goalRun) {
      if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') { goalRun.goalChanged(); return; }
      if (method === 'turn/started') {
        turnId = p.turn.id;
        ctx.started(turnId);
        return;
      }
      if (method === 'turn/completed' && p.turn.id === turnId) {
        turnId = '';
        ctx.started('');
        goalRun.completed(p.turn);
        return;
      }
    }
    const goalTurn = goalRun ? p.turnId || turnId : undefined;
    if (turnId && p.turnId && p.turnId !== turnId) return;
    if (method === 'turn/started' && compactStarted) {
      compactStarted(p.turn.id);
    } else if (method === 'thread/tokenUsage/updated') {
      if (turnId) updateUsage(p.tokenUsage);
    } else if (method === 'thread/settings/updated') {
      const { model, effort, cwd, serviceTier } = p.threadSettings;
      updateStatus({ model, effort, cwd, ...(serviceTier !== undefined && { serviceTier: serviceTier ?? 'default' }), branch: cwd === status.cwd ? status.branch : undefined,
        context: model === status.model ? status.context : undefined });
    } else if (method === 'model/rerouted') {
      updateStatus({ model: p.toModel, context: undefined });
    } else if (method === 'turn/plan/updated') {
      ctx.entry(planEntry(codexItemKey('tool', 'execution-plan', goalTurn),
        p.plan.map(step => ({content: step.step, status: step.status}))));
    } else if (method === 'turn/diff/updated') {
      ctx.entry({key:goalRun && p.turnId ? 'turn-diff:' + p.turnId : 'turn-diff',kind:'tool',label:'本轮累计变更',body:p.diff,fileChanges:patchFiles(p.diff)});
    } else if (method === 'turn/completed') {
      if (!turnId) earlyCompletions.set(p.turn.id, p.turn);
      else if (p.turn.id === turnId) completed(p.turn);
    } else if (method === 'error' && p.willRetry) {
      ctx.entry({ key: 'retry', kind: 'notice', body: 'Codex 正在重试。' + (p.error?.message || '') });
    } else if (method === 'item/agentMessage/delta' || method === 'item/plan/delta') {
      ctx.entry({ key: codexItemKey('ai', p.itemId, goalTurn), kind: 'assistant', body: p.delta, append: true });
    } else if (method === 'item/commandExecution/outputDelta') {
      const key = codexItemKey('tool', p.itemId, goalTurn);
      commands.set(key, (commands.get(key) || '') + p.delta);
      ctx.entry({ key, kind: 'tool', label: '执行命令 · 运行中', body: p.delta, append: true });
    } else if (method === 'item/started' || method === 'item/completed') {
      const item = p.item;
      const done = method === 'item/completed';
      if (item.type === 'agentMessage' || item.type === 'plan') {
        if (done && (item.text || item.questions?.length)) ctx.entry({ key: codexItemKey('ai', item.id, goalTurn), kind: 'assistant', body: item.text || '', questions: item.questions || undefined, nativeTurn: item.questions?.length ? p.turnId || turnId : undefined });
        return;
      }
      if (childTurn !== goalTurn) {
        childTurn = goalTurn;
        children = childActivities();
      }
      const progress = children(item, codexItemKey('tool', 'children', goalTurn));
      if (progress) { ctx.entry(progress); return; }
      const desc = activity(item);
      if (!desc) return;
      const key = codexItemKey('tool', item.id, goalTurn);
      const failed = item.status === 'failed' || item.status === 'declined';
      const status = done ? (failed ? '未完成' : '已结束') : '运行中';
      const output = item.type === 'commandExecution' && !item.aggregatedOutput ? commands.get(key) : '';
      const result = item.aggregatedOutput || output;
      const execution = done && item.type === 'commandExecution' && result && (item.status === 'completed' || item.status === 'failed')
        ? {outputBytes: Buffer.byteLength(result), failed: failed || (item.exitCode != null && item.exitCode !== 0)} : undefined;
      ctx.entry({ key, kind: 'tool', execution, fileChanges: item.type === 'fileChange' && done && !failed ? item.changes : undefined, label: desc[0] + ' · ' + status, body: [desc[1], output].filter(Boolean).join('\n') });
      if (done) { commands.delete(key); detailsByItem.delete(item.id); }
      else detailsByItem.set(item.id, desc[1]);
    }
  };

  const notify: NotificationHandler = (...event) => {
    const [method, p] = event;
    if ((method === 'turn/started' || method === 'turn/completed') && p.threadId === (threadId || ctx.session.nativeId))
      goalRun?.trackTurn(p.turn.id, method === 'turn/started');
    if (startupEvents) startupEvents.push(event);
    else if (accepting && !goalRun && !turnId && p.threadId === threadId && p.turnId && method !== 'turn/started')
      earlyTurnEvents.push(event);
    else handleNotification(...event);
  };
  const request: RequestHandler = async (...[method, p, id]) => {
    if (goalRun && !accepting) await Promise.race([listening.promise, rpc.closed]);
    if (!accepting || p.threadId !== threadId) throw unsupported(method);
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' || method === 'item/permissions/requestApproval') {
      const grant = method === 'item/permissions/requestApproval';
      const details = [p.command || detailsByItem.get(p.itemId), p.cwd, p.grantRoot, p.reason, grant && JSON.stringify(p.permissions, null, 2)].filter(Boolean).join('\n');
      const answer = await ctx.ask(id, { title: 'Codex 请求操作权限', details, options: choices });
      if (grant) return { permissions: answer === 'yes' ? p.permissions : {}, scope: 'turn' };
      return { decision: answer === 'yes' ? 'accept' : 'decline' };
    }
    if (method === 'item/tool/requestUserInput') {
      const answers: Record<string, {answers: string[]}> = {};
      for (const question of p.questions) {
        const answer = await ctx.ask(id, { title: question.header || 'Codex 提问', details: question.question,
          options: (question.options || []).map(o => ({ id: o.label, label: o.label, description: o.description })),
          freeText: question.isOther || !question.options?.length });
        answers[question.id] = { answers: answer == null ? [] : [answer] };
      }
      return { answers };
    }
    throw unsupported(method);
  };

  const { rpc, version } = await ctx.connect(notify, request);
  if (command?.name === 'fast' || command?.name === 'goal') {
    if (ctx.message.images.length) throw new Error('请先移除图片，再使用会话命令。');
    if (command.name === 'fast') return fastCommand(ctx, rpc, command.args);
    if (!goalRun) return ctx.session.nativeId ? goalControl(rpc, ctx.session.nativeId, command.args) : goalResult(null);
  }
  const goalPlan = goalRun && command ? await goalRun.prepare(ctx, rpc, command.args) : undefined;
  if (goalPlan && 'goalStatus' in goalPlan) return goalPlan;
  const invocation = goalRun ? {} : await codexInput(ctx, rpc);
  if (invocation.note) return invocation.note;
  const turnSettings = { model: ctx.session.model || undefined, effort: ctx.session.effort || undefined };
  const settings = { cwd: ctx.project.cwd, model: turnSettings.model, serviceTier: ctx.session.serviceTier,
    config: turnSettings.effort ? { model_reasoning_effort: turnSettings.effort } : undefined };
  let thread: ThreadResponse;
  const busy = '原终端仍在执行任务。请在终端结束本轮后继续。';
  if (ctx.session.nativeId) {
    if (!goalPlan && ctx.session.goalNeedsResume) throw new Error('请先使用 /goal resume 恢复目标，或使用 /goal pause 暂停目标后继续会话。');
    if (rpc.shared && goalPlan?.action !== 'attach') {
      const current = await rpc.request('thread/read', { threadId: ctx.session.nativeId, includeTurns: false });
      if (current.thread.status?.type === 'active') throw new Error(busy);
    }
    if (ctx.session.goalCheckpoint && (!goalPlan || goalPlan.action === 'create')) await ctx.syncBeforeNewTurn();
    if (goalPlan && !ctx.session.goalCheckpoint) await checkpointGoalThread(ctx, rpc, ctx.session.nativeId);
    const attached = goalPlan && goalPlan.action !== 'create' ? Promise.withResolvers<void>() : undefined;
    if (attached) goalRun?.enableStop(ctx, rpc, ctx.session.nativeId, attached.promise);
    try {
      thread = await rpc.request('thread/resume', { threadId: ctx.session.nativeId, ...settings, excludeTurns: true });
    } catch (error) {
      throw new Error('无法恢复 Codex 会话。' + (error instanceof Error ? error.message : String(error)) + '。请检查开发机账号和历史，或新建会话。');
    } finally { attached?.resolve(); }
  } else {
    thread = await rpc.request('thread/start', { ...settings, ephemeral: false });
  }
  threadId = thread.thread.id;
  if (!threadId || (ctx.session.nativeId && threadId !== ctx.session.nativeId)) throw new Error('远端返回了不同的原生会话 ID。');
  if (rpc.shared) {
    const cwd = thread.cwd ?? thread.thread.cwd;
    if (cwd !== settings.cwd && await realpath(cwd) !== await realpath(settings.cwd))
      throw new Error('Codex 守护进程中的会话目录与当前项目不一致。');
    if (thread.thread.status?.type === 'active' && goalPlan?.action !== 'attach') throw new Error(busy);
    const { model, serviceTier, effort } = ctx.session;
    if (ctx.session.nativeId && goalPlan?.action !== 'attach' && (
      model && model !== thread.model || effort && effort !== thread.reasoningEffort ||
      serviceTier && serviceTier !== (thread.serviceTier || 'default')
    )) {
      await rpc.request('thread/settings/update', { threadId, model: model || undefined, effort: effort || undefined, serviceTier });
      if (model) thread.model = model;
      if (effort) thread.reasoningEffort = effort;
      if (serviceTier) thread.serviceTier = serviceTier;
    }
  }
  if (ctx.session.serviceTier && (thread.serviceTier || 'default') !== ctx.session.serviceTier)
    throw new Error('Codex 未确认快速档位，请使用 /fast off 或切换到支持的模型。');
  if (goalPlan && !ctx.session.nativeId) await ctx.checkpoint({ nativeId: threadId, turnId: '', after: true });
  if (!goalRun) await ctx.ready(threadId);
  const initial = threadStatus(thread, version);
  updateStatus({ ...initial, context: initial.model && initial.model === ctx.previousStatus?.model ? ctx.previousStatus.context : undefined });
  function listen() {
    accepting = true;
    for (const event of startupEvents ?? []) handleNotification(...event);
    startupEvents = undefined;
    listening.resolve();
  }
  if (!goalRun) listen();
  const startsImplicitTurn = invocation.compact || goalPlan?.action === 'create' || goalPlan?.action === 'resume';
  const settingsDiffer = (turnSettings.model && turnSettings.model !== initial.model) ||
    (turnSettings.effort && turnSettings.effort !== initial.effort);
  if (startsImplicitTurn && settingsDiffer) {
    await rpc.request('thread/settings/update', { threadId, ...turnSettings });
  }
  if (!initial.branch && initial.cwd === ctx.project.cwd) {
    readGitBranch(ctx.project).then(branch => {
      if (accepting && branch && status.cwd === initial.cwd) updateStatus({ branch });
    }).catch(() => {});
  }
  const revision = weeklyRevision;
  readWeeklyLimit(rpc, 0).then(weekly => {
    if (weekly && weeklyRevision === revision) updateStatus({ weekly });
  }).catch(() => {});
  const liveRpc: Pick<Rpc, 'request'> = { request: (method, params) => rpc.request(method, params, 15000, 'reject') };
  if (!invocation.compact) ctx.setSteer(async (expectedTurnId, operation, message) => {
    if (!accepting || expectedTurnId !== turnId) throw new Error('轮次已变化。');
    const prompt = await skillInput(ctx, liveRpc, message.text, true);
    if (!accepting || expectedTurnId !== turnId) throw new Error('轮次已变化。');
    const input = userInput(prompt.text, message.images, prompt.skills);
    let timer;
    try {
      const result = await Promise.race([
        rpc.request('turn/steer', { threadId, expectedTurnId, clientUserMessageId: operation, input }, 0),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('请核对原会话中的追加消息。')), 15000); }),
      ]);
      if (result.turnId !== expectedTurnId) throw new Error('回执轮次不匹配。');
    } finally { clearTimeout(timer); }
  });
  ctx.setCommand(async message => {
    if (startupEvents) await Promise.race([listening.promise, rpc.closed]);
    if (!accepting) throw new Error('当前轮次已结束。');
    if ('preference' in message) {
      const {nativeTurn: expectedTurn, preference} = message;
      if (!expectedTurn || expectedTurn !== turnId) throw new Error('原生轮次已变化。');
      const { model, effort } = preference;
      const settings = { threadId, model, effort: effort || undefined };
      let result;
      try {
        result = await liveRpc.request('turn/settings/update', { ...settings, turnId: expectedTurn });
      } catch (err) {
        if (err instanceof Error && /step_model_switching/.test(err.message))
          throw new Error('Codex 未开启实验功能 step_model_switching。可在运行 Codex 的设备上执行 codex features enable step_model_switching。');
        if (err instanceof Error && 'code' in err && err.code === -32601)
          throw new Error('当前 Codex 版本不支持本轮切换模型。');
        throw err;
      }
      if (result?.status !== 'applied' || !accepting || turnId !== expectedTurn)
        throw new Error('Codex 未确认本轮切换，或本轮已结束。');
      updateStatus({ model, effort: effort || status.effort, context: model === status.model ? status.context : undefined });
      const note = '本轮后续步骤将使用 ' + [model, effort].filter(Boolean).join(' · ') + '。';
      try {
        await liveRpc.request('thread/settings/update', settings);
      } catch {
        return note + 'Codex 未确认会话默认设置，Maestro 将在下一轮重新指定模型。';
      }
      return note;
    }
    if (!liveSessionCommand(message.text) || message.images.length) throw new Error('请在本轮结束后使用此命令。');
    const live = sessionCommand(message.text)!;
    if (live.name === 'fast') return fastCommand(ctx, liveRpc, live.args, {
      id: threadId, model: status.model, tier: status.serviceTier, updated: serviceTier => updateStatus({ serviceTier }),
    });
    return (await goalControl(liveRpc, threadId, live.args)).note;
  });
  if (goalRun && goalPlan) {
    if (goalPlan.action === 'create') goalRun.enableStop(ctx, rpc, threadId);
    const restore = async () => {
      if (!ctx.session.goalCheckpoint) return;
      await ctx.restoreGoalHistory(() => {
        for (const [method, p] of startupEvents ?? []) {
          if (method === 'turn/started' && p.threadId === threadId) return p.turn.id;
        }
      });
    };
    try { return await goalRun.run(ctx, rpc, threadId, goalPlan, restore, listen); }
    finally { accepting = false; }
  }
  if (invocation.compact) {
    const started = new Promise<string>(resolve => { compactStarted = resolve; });
    let timer;
    try {
      await rpc.request('thread/compact/start', { threadId });
      turnId = await Promise.race([started, rpc.closed.then(err => { throw err; }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Codex 尚未确认压缩轮次，请检查原生会话。')), 45000); })]);
    } finally { clearTimeout(timer); compactStarted = null; }
  } else {
    const input = userInput(invocation.text, ctx.message.images, invocation.skills);
    const response = await rpc.request('turn/start', { threadId, input, ...turnSettings });
    turnId = response.turn.id;
  }
  for (const event of earlyTurnEvents) handleNotification(...event);
  earlyTurnEvents.length = 0;
  ctx.started(turnId);
  ctx.setInterrupt(() => rpc.request('turn/interrupt', { threadId, turnId }, 5000));
  const turn = earlyCompletions.get(turnId) || await Promise.race([
    completion, rpc.closed.then(err => { throw err; }),
  ]);
  accepting = false;
  if (turn.status === 'failed') {
    const reason = turn.error?.message || 'Codex 执行失败。';
    if (/workspace routing discovery failed/i.test(reason)) {
      throw new Error('Codex 工作区路由查询失败。请检查开发机访问模型服务的网络和代理。' + reason);
    }
    throw new Error(reason);
  }
  if (turn.status === 'interrupted') return '已停止。';
  if (ctx.literalPrompt && turn.status !== 'completed')
    throw new Error('Codex 未正常完成自动任务。轮次状态是 ' + (turn.status || '未知') + '。');
  if (invocation.compact) return '上下文压缩完成。';
}
