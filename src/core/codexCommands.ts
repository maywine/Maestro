import { codexModelCatalog } from './models.ts';
import type { AgentContext, CodexTurn, ThreadGoal } from './protocol.ts';
import type { Connection, Rpc } from './rpc.ts';

export function goalSummary(goal: ThreadGoal | null) {
  if (!goal) return '此会话没有目标。';
  const labels = { active: '执行中', paused: '已暂停', blocked: '受阻', complete: '已完成', usageLimited: '已达用量限制', budgetLimited: '已达目标预算' };
  const budget = goal.tokenBudget == null ? '' : ' / ' + goal.tokenBudget;
  return '目标' + (labels[goal.status] || goal.status) + ' · ' + goal.objective + '\n已用 ' + goal.tokensUsed + budget + ' tokens';
}

export async function goalControl(rpc: Pick<Connection, 'request'>, threadId: string, action: string) {
  const params = { threadId, origin: 'user' };
  if (action === 'clear') {
    const { cleared } = await rpc.request('thread/goal/clear', params);
    return {note: cleared ? '目标已清除。' : goalSummary(null), goalStatus: 'cleared'};
  }
  const { goal } = action === 'pause'
    ? await rpc.request('thread/goal/set', { ...params, status: 'paused' })
    : await rpc.request('thread/goal/get', { threadId });
  return {note: goalSummary(goal), goalStatus: goal?.status};
}

type GoalPlan = { goal: ThreadGoal } | { activate: { objective?: string } };

export class CodexGoalRun {
  private readonly done = Promise.withResolvers<string | CodexTurn>();
  private terminal?: string;
  private active = false;
  private listening = false;
  private stopping = false;
  private readonly currentTurn: () => string;

  constructor(currentTurn: () => string) { this.currentTurn = currentTurn; }

  update(goal: ThreadGoal | null) {
    if (goal?.status === 'active') {
      this.active = true;
      this.terminal = undefined;
    } else if (this.active) {
      this.terminal = goalSummary(goal);
      this.finishIfIdle();
    }
  }

  completed(turn: CodexTurn) {
    if (turn.status === 'failed' || turn.status === 'interrupted') this.done.resolve(turn);
    else this.finishIfIdle();
  }

  private finishIfIdle() {
    if (this.listening && !this.currentTurn() && this.terminal !== undefined) this.done.resolve(this.terminal);
  }

  async prepare(ctx: AgentContext, rpc: Rpc, args: string): Promise<GoalPlan | string> {
    const existing = ctx.session.nativeId ? (await rpc.request('thread/goal/get', { threadId: ctx.session.nativeId })).goal : null;
    const resume = args === 'resume';
    const edit = /^edit(?:\s|$)/u.test(args);
    if ((resume || edit) && !existing) return goalSummary(null);
    if (existing && !resume && !edit) throw new Error('此会话已有目标。使用 /goal edit 修改，或先执行 /goal clear。');
    let objective = edit ? args.slice(4).trim() : args;
    if (edit && !objective) {
      const answer = await ctx.ask(null, { title: '修改会话目标', details: existing!.objective, options: [], freeText: true });
      if (!answer?.trim()) return '已取消修改目标。';
      objective = answer.trim();
    }
    if (edit) {
      const { goal } = await rpc.request('thread/goal/set', { threadId: ctx.session.nativeId, origin: 'user', objective });
      return goal.status === 'active' ? { goal } : goalSummary(goal);
    }
    if (resume && existing?.status === 'active') return { goal: existing };
    return { activate: resume ? {} : { objective } };
  }

  async run(ctx: AgentContext, rpc: Rpc, threadId: string, plan: GoalPlan, listen: () => void) {
    const params = { threadId, origin: 'user' };
    ctx.setInterrupt(async () => {
      this.stopping = true;
      try {
        if (this.terminal === undefined) await rpc.request('thread/goal/set', { ...params, status: 'paused' }, 5000);
      } finally {
        const turnId = this.currentTurn();
        if (turnId) await rpc.request('turn/interrupt', { threadId, turnId }, 5000);
        else this.done.resolve('已停止。');
      }
    });
    const goal = 'goal' in plan ? plan.goal : (await rpc.request('thread/goal/set', {
      ...params, ...plan.activate, status: 'active',
    })).goal;
    this.active = goal.status === 'active';
    await ctx.ready(threadId);
    if (this.active) ctx.entry({ kind: 'notice', body: goalSummary(goal) });
    listen();
    this.listening = true;
    this.finishIfIdle();
    if (goal.status !== 'active') return goalSummary(goal);
    const end = await Promise.race([this.done.promise, rpc.closed.then(error => { throw error; })]);
    if (typeof end === 'string') return this.stopping ? '已停止。' : end;
    if (end.status === 'failed') throw new Error(end.error?.message || 'Codex 目标执行失败。');
    return '已停止。';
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
  const knownTier = thread?.tier ?? ctx.session.serviceTier ?? ctx.previousStatus?.serviceTier;
  if (enabled && knownTier === undefined && (thread || ctx.session.nativeId) && (args === '' || args === 'status'))
    return '尚无法确认此会话的快速档位。请使用 /fast on 或 /fast off 明确设置。';
  const current = knownTier ?? config.service_tier ?? option?.defaultServiceTier;
  const on = enabled && current === fast;
  if (args === 'status') return enabled ? '快速模式' + (on ? '已开启。' : '已关闭。') : '当前模型或配置不支持快速模式。';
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
