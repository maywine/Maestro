import { codexModelCatalog } from './models.ts';
import type { AgentContext, CodexTurn, GoalResult, ThreadGoal } from './protocol.ts';
import type { Connection, Rpc } from './rpc.ts';

function goalSummary(goal: ThreadGoal | null) {
  if (!goal) return '此会话没有目标。';
  const labels = { active: '执行中', paused: '已暂停', blocked: '受阻', complete: '已完成', usageLimited: '已达用量限制', budgetLimited: '已达目标预算' };
  const budget = goal.tokenBudget == null ? '' : ' / ' + goal.tokenBudget;
  return '目标' + (labels[goal.status] || goal.status) + ' · ' + goal.objective + '\n已用 ' + goal.tokensUsed + budget + ' tokens';
}

function goalNote(goal: ThreadGoal | null) {
  const summary = goalSummary(goal);
  if (!goal) return summary;
  if (goal.status === 'budgetLimited') return summary + '\n请先在 Codex 中提高此会话的原生目标预算，再发送 /goal resume。';
  if (goal.status === 'blocked') return summary + '\n解决阻塞问题后，发送 /goal resume 继续。要修改目标，请发送 /goal edit。';
  if (goal.status === 'paused') return summary + '\n发送 /goal resume 继续执行。';
  return summary;
}

export function goalResult(goal: ThreadGoal | null, note = goalNote(goal)): GoalResult {
  return { note, goalStatus: goal?.status ?? 'cleared' };
}

export async function goalControl(rpc: Pick<Connection, 'request'>, threadId: string, action: string) {
  const params = { threadId, origin: 'user' };
  if (action === 'clear') {
    const { cleared } = await rpc.request('thread/goal/clear', params);
    return goalResult(null, cleared ? '目标已清除。' : goalSummary(null));
  }
  const { goal } = action === 'pause'
    ? await rpc.request('thread/goal/set', { ...params, status: 'paused' })
    : await rpc.request('thread/goal/get', { threadId });
  return goalResult(goal);
}

export class UnconfirmedGoalError extends Error {
  constructor(cause: unknown) {
    super('尚未确认 Codex 目标状态。' + (cause instanceof Error ? cause.message : String(cause)), { cause });
  }
}

async function readRunningGoal(rpc: Rpc, threadId: string) {
  try { return await rpc.request('thread/goal/get', { threadId }, 15000, 'reject'); }
  catch (cause) { throw new UnconfirmedGoalError(cause); }
}

export async function checkpointGoalThread(ctx: AgentContext, rpc: Rpc, threadId: string) {
  const { thread } = await rpc.request('thread/read', { threadId, includeTurns: false });
  const last = thread.historyMode === 'paginated'
    ? (await rpc.request('thread/turns/list', { threadId, sortDirection: 'desc', limit: 1, itemsView: 'full' })).data[0]
    : (await rpc.request('thread/read', { threadId, includeTurns: true })).thread.turns.at(-1);
  await ctx.checkpoint({ nativeId: threadId, turnId: last?.id ?? '', after: true });
}

function canReopenGoal(goal: ThreadGoal) {
  return goal.status === 'blocked' || goal.status === 'complete';
}

function matchesDisplayedGoal(current: ThreadGoal | null, displayed: ThreadGoal) {
  return current !== null && current.createdAt === displayed.createdAt && current.objective === displayed.objective &&
    current.status === displayed.status && current.tokenBudget === displayed.tokenBudget;
}

async function editGoal(ctx: AgentContext, rpc: Rpc, threadId: string, displayed: ThreadGoal, objective: string) {
  if (!objective) {
    const answer = await ctx.ask(null, { title: '修改会话目标', details: displayed.objective, goalEdit: true,
      options: [{ id: '', label: '取消修改' }], freeText: true });
    if (!answer?.trim()) return goalResult(displayed, '已取消修改目标。');
    objective = answer.trim();
  }
  let checkpointSaved = !!ctx.session.goalCheckpoint;
  let draftRecorded = false;
  for (;;) {
    const { goal: current } = await readRunningGoal(rpc, threadId);
    if (!current) return goalResult(null, '原目标已清除。保留的修改文字：\n' + objective);
    if (!matchesDisplayedGoal(current, displayed)) {
      if (!draftRecorded) {
        ctx.entry({ kind: 'notice', body: '待确认的目标修改：\n' + objective });
        draftRecorded = true;
      }
      const choice = await ctx.ask(null, { title: '目标已变化，是否将修改应用到当前目标？',
        details: goalSummary(current) + '\n\n待应用的文字：\n' + objective,
        options: [{ id: 'cancel', label: '保留当前目标' }, { id: 'apply', label: '应用修改' }] });
      if (choice !== 'apply') {
        const { goal } = await readRunningGoal(rpc, threadId);
        return goalResult(goal, '已取消修改。输入的文字已保存在聊天记录中。');
      }
      displayed = current;
      continue;
    }
    if (current.objective === objective) return goalResult(current);
    const reopen = canReopenGoal(current);
    if (reopen && !checkpointSaved) {
      await checkpointGoalThread(ctx, rpc, threadId);
      checkpointSaved = true;
      continue;
    }
    const { goal } = await rpc.request('thread/goal/set', { threadId, origin: 'user', objective, ...(reopen && { status: 'paused' }) });
    if (goal.status === 'complete')
      return goalResult(goal, '原生目标仍为已完成。请使用 /goal clear 清除旧目标，再用 /goal 和新任务文字创建目标。');
    return goalResult(goal);
  }
}

type GoalPlan = { action: 'create'; objective: string } | { action: 'attach' } | { action: 'resume'; confirmedGoal?: ThreadGoal };

function changedGoalResult(goal: ThreadGoal | null) {
  return goalResult(goal, '目标已变化，未恢复执行。\n' + goalNote(goal));
}

async function confirmPausedGoal(ctx: AgentContext, rpc: Rpc, threadId: string, displayed: ThreadGoal): Promise<GoalPlan | GoalResult> {
  const choice = await ctx.ask(null, { title: '是否继续执行已暂停的目标？', details: goalSummary(displayed),
    options: [{ id: 'cancel', label: '保持暂停' }, { id: 'resume', label: '继续执行' }] });
  if (choice == null) return goalResult(displayed);
  const { goal } = await readRunningGoal(rpc, threadId);
  if (choice === 'resume' || goal?.status === 'complete') ctx.session.goalAction = 'resume';
  if (!matchesDisplayedGoal(goal, displayed)) return changedGoalResult(goal);
  if (choice !== 'resume') return goalResult(goal);
  return { action: 'resume', confirmedGoal: displayed };
}

export class CodexGoalRun {
  private readonly done = Promise.withResolvers<GoalResult | CodexTurn>();
  private revision = 0;
  private readGoal?: () => Promise<{ goal: ThreadGoal | null }>;
  private confirming?: number;
  private stopping = false;
  private readonly stopped = Promise.withResolvers<GoalResult>();
  private activeTurn?: { id: string; ended: PromiseWithResolvers<void> };
  private activation?: Promise<{ goal: ThreadGoal }>;

  trackTurn(id: string, started: boolean) {
    if (started) {
      if (this.activeTurn?.id !== id) this.activeTurn = { id, ended: Promise.withResolvers<void>() };
    } else if (this.activeTurn?.id === id) {
      this.activeTurn.ended.resolve();
      this.activeTurn = undefined;
    }
  }

  enableStop(ctx: AgentContext, rpc: Rpc, threadId: string, attached?: Promise<void>) {
    const interruptActive = async () => {
      const turn = this.activeTurn;
      if (!turn) return;
      try { await rpc.request('turn/interrupt', { threadId, turnId: turn.id }, 5000); }
      catch (error) { if (turn === this.activeTurn) throw error; }
      await Promise.race([turn.ended.promise, rpc.closed.then(error => { throw error; })]);
    };
    ctx.setInterrupt(async () => {
      this.stopping = true;
      let goal: ThreadGoal | null;
      try {
        if (this.activation) await this.activation;
        ({ goal } = await rpc.request('thread/goal/get', { threadId }, 5000));
        if (goal?.status === 'active') {
          ({ goal } = await rpc.request('thread/goal/set', { threadId, origin: 'user', status: 'paused' }, 5000));
          if (goal.status === 'active') throw new UnconfirmedGoalError('Codex 尚未暂停目标。');
        }
      } finally {
        await interruptActive();
        if (attached) {
          await attached;
          await interruptActive();
        }
      }
      this.stopped.resolve(goalResult(goal, '已停止。'));
    });
  }

  goalChanged() {
    this.revision++;
    this.finishIfIdle();
  }

  completed(turn: CodexTurn) {
    if (turn.status === 'failed' || turn.status === 'interrupted') this.done.resolve(turn);
    else this.goalChanged();
  }

  private finishIfIdle() {
    const revision = this.revision;
    if (!this.readGoal || this.activeTurn || this.confirming === revision) return;
    this.confirming = revision;
    this.readGoal().then(({ goal }) => {
      if (this.revision === revision && !this.activeTurn && goal?.status !== 'active') this.done.resolve(goalResult(goal));
    }, error => {
      if (this.revision === revision && !this.activeTurn) this.done.reject(error);
    });
  }

  async prepare(ctx: AgentContext, rpc: Rpc, args: string): Promise<GoalPlan | GoalResult> {
    const resume = args === 'resume';
    const id = ctx.session.nativeId;
    const existing = id ? (resume
      ? await readRunningGoal(rpc, id) : await rpc.request('thread/goal/get', { threadId: id })).goal : null;
    if (/^edit(?:\s|$)/u.test(args))
      return id && existing ? editGoal(ctx, rpc, id, existing, args.slice(4).trim()) : goalResult(null);
    if (resume) {
      if (!existing || existing.status === 'complete' || (ctx.session.goalNeedsResume && existing.status !== 'active')) return goalResult(existing);
      return { action: existing.status === 'active' ? 'attach' : 'resume' };
    }
    if (id && existing?.status === 'paused' && !ctx.session.goalNeedsResume && args === existing.objective)
      return confirmPausedGoal(ctx, rpc, id, existing);
    if (ctx.session.goalResumeOnly) {
      const note = '请先继续或撤回已排队的消息，再设置新目标。';
      if (existing?.status === 'paused') return goalResult(existing, note);
      throw new Error(note);
    }
    if (id && existing && !ctx.session.goalNeedsResume && (existing.status === 'paused' || canReopenGoal(existing))) {
      if (args === existing.objective) return goalResult(existing);
      const choice = await ctx.ask(null, { title: '是否替换当前目标并暂停？', goalEdit: true,
        details: goalSummary(existing) + '\n\n新目标 · ' + args,
        options: [{ id: 'cancel', label: '保留当前目标' }, { id: 'apply', label: '替换目标' }] });
      if (choice == null) return goalResult(existing, '已取消替换。');
      if (choice !== 'apply') {
        const { goal } = await readRunningGoal(rpc, id);
        return goalResult(goal, '已取消替换。\n' + goalNote(goal));
      }
      return editGoal(ctx, rpc, id, existing, args);
    }
    if (existing) throw new Error('此会话已有目标。发送 /goal edit 修改原文，或发送 /goal clear 清除目标。');
    return { action: 'create', objective: args };
  }

  async run(ctx: AgentContext, rpc: Rpc, threadId: string, plan: GoalPlan, restore: () => Promise<void>, listen: () => void) {
    const stopped = Promise.race([this.stopped.promise, rpc.closed.then(error => { throw error; })]);
    if (!this.stopping) {
      try {
        const result = await Promise.race([this.execute(ctx, rpc, threadId, plan, restore, listen), stopped]);
        if (!this.stopping) return result;
      } catch (error) {
        if (!this.stopping) throw error;
      }
    }
    return stopped;
  }

  private async execute(ctx: AgentContext, rpc: Rpc, threadId: string, plan: GoalPlan, restore: () => Promise<void>, listen: () => void) {
    await restore();
    const params = { threadId, origin: 'user', status: 'active' };
    if (!this.stopping && plan.action === 'create') {
      this.activation = rpc.request('thread/goal/set', { ...params, objective: plan.objective });
    } else if (!this.stopping && plan.action === 'resume') {
      const { goal } = await readRunningGoal(rpc, threadId);
      if (plan.confirmedGoal && !matchesDisplayedGoal(goal, plan.confirmedGoal)) return changedGoalResult(goal);
      if (!this.stopping && goal && goal.status !== 'active' && goal.status !== 'complete')
        this.activation = rpc.request('thread/goal/set', params);
    }
    const activated = (await this.activation)?.goal;
    if (this.stopping) return this.stopped.promise;
    await ctx.ready(threadId);
    if (activated?.status === 'active') ctx.entry({ kind: 'notice', body: goalSummary(activated) });
    listen();
    this.readGoal = () => readRunningGoal(rpc, threadId);
    this.finishIfIdle();
    const end = await Promise.race([this.done.promise, rpc.closed.then(error => { throw error; })]);
    if ('goalStatus' in end) return end;
    if (end.status === 'failed') throw new Error(end.error?.message || 'Codex 目标执行失败。');
    const current = await readRunningGoal(rpc, threadId);
    if (current.goal?.status === 'active') return goalResult(current.goal, '原生轮次已停止，目标待恢复。');
    return goalResult(current.goal);
  }
}

export async function fastCommand(ctx: AgentContext, rpc: Pick<Connection, 'request'>, args: string, thread?: { id: string; model?: string; tier?: string; updated: (tier: string) => void }) {
  if (!['', 'on', 'off', 'status'].includes(args)) throw new Error('用法为 /fast [on|off|status]。');
  if (args === 'off') return setTier('default');
  const { config } = await rpc.request('config/read', { cwd: ctx.project.cwd });
  const model = thread?.model || ctx.session.model || ctx.previousStatus?.model || config.model;
  const catalog = await codexModelCatalog(rpc);
  const option = catalog.find(row => model ? row.model === model : row.isDefault);
  const fast = option?.serviceTiers?.find(tier => tier.name.toLowerCase() === 'fast' || tier.id === 'priority')?.id
    ?? (option?.additionalSpeedTiers?.some(tier => tier === 'fast' || tier === 'priority') ? 'priority' : undefined);
  const enabled = !!fast && config.features?.fast_mode !== false;
  const knownTier = thread?.tier ?? ctx.session.serviceTier ?? (ctx.session.nativeId ? ctx.previousStatus?.serviceTier : undefined);
  if (enabled && knownTier === undefined && (thread || ctx.session.nativeId) && (args === '' || args === 'status'))
    return '尚无法确认此会话的快速档位。请使用 /fast on 或 /fast off 明确设置。';
  const current = knownTier ?? config.service_tier ?? option?.defaultServiceTier;
  const on = enabled && current === fast;
  if (args === 'status') {
    if (!enabled) return '当前模型或配置不支持快速模式。';
    if (knownTier === undefined) ctx.codexStatus({ ...ctx.previousStatus, serviceTier: current ?? 'default' });
    return on ? '快速模式已开启。' : '快速模式已关闭。';
  }
  const enable = args === 'on' || !on;
  if (enable && !enabled) throw new Error('当前模型或配置不支持快速模式。可用 /model 查看其他模型。');
  return setTier(enable ? fast! : 'default');

  async function setTier(tier: string) {
    if (thread) {
      await rpc.request('thread/settings/update', { threadId: thread.id, serviceTier: tier });
      thread.updated(tier);
    }
    ctx.setServiceTier(tier);
    return tier === 'default' ? '快速模式已关闭，后续轮次使用标准速度。' : '快速模式已开启，将用于后续轮次，可能消耗更多额度。';
  }
}
