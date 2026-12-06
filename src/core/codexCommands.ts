import { codexModelCatalog } from './models.ts';
import type { AgentContext, CodexTurn, ThreadGoal } from './protocol.ts';
import type { Rpc } from './rpc.ts';

export function goalSummary(goal: ThreadGoal | null) {
  if (!goal) return '此会话没有目标。';
  const labels = { active: '执行中', paused: '已暂停', blocked: '受阻', complete: '已完成', usageLimited: '已达用量限制', budgetLimited: '已达目标预算' };
  const budget = goal.tokenBudget == null ? '' : ' / ' + goal.tokenBudget;
  return '目标' + (labels[goal.status] || goal.status) + ' · ' + goal.objective + '\n已用 ' + goal.tokensUsed + budget + ' tokens';
}

export async function goalControl(rpc: Rpc, threadId: string, action: string) {
  const params = { threadId, origin: 'user' };
  if (action === 'clear') {
    const { cleared } = await rpc.request('thread/goal/clear', params);
    return cleared ? '目标已清除。' : goalSummary(null);
  }
  if (action === 'pause') {
    const { goal } = await rpc.request('thread/goal/set', { ...params, status: 'paused' });
    return goalSummary(goal);
  }
  return goalSummary((await rpc.request('thread/goal/get', { threadId })).goal);
}

export class CodexGoalRun {
  private readonly done = Promise.withResolvers<string | CodexTurn>();
  private terminal?: string;
  private active = false;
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
    if (!this.currentTurn() && this.terminal !== undefined) this.done.resolve(this.terminal);
  }

  async run(ctx: AgentContext, rpc: Rpc, threadId: string, args: string) {
    const existing = (await rpc.request('thread/goal/get', { threadId })).goal;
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
    if (!ctx.session.nativeId) await ctx.ready(threadId);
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
    const { goal } = await rpc.request('thread/goal/set', { ...params, status: edit ? existing!.status : 'active',
      ...(resume ? {} : { objective }) });
    if (goal.status !== 'active') return goalSummary(goal);
    ctx.entry({ kind: 'notice', body: goalSummary(goal) });
    this.active = true;
    const end = await Promise.race([this.done.promise, rpc.closed.then(error => { throw error; })]);
    if (typeof end === 'string') return this.stopping ? '已停止。' : end;
    if (end.status === 'failed') throw new Error(end.error?.message || 'Codex 目标执行失败。');
    return '已停止。';
  }
}

export async function fastCommand(ctx: AgentContext, rpc: Rpc, args: string, thread?: { id: string; model?: string; tier?: string | null }) {
  if (!['', 'on', 'off', 'status'].includes(args)) throw new Error('用法为 /fast [on|off|status]。');
  if (args === 'off') return setTier('default');
  const { config } = await rpc.request('config/read', { cwd: ctx.project.cwd });
  const model = thread?.model || ctx.session.model || ctx.previousStatus?.model || config.model;
  const catalog = await codexModelCatalog(rpc);
  const option = catalog.find(row => model ? row.model === model : row.isDefault);
  const fast = option?.serviceTiers?.find(tier => tier.name.toLowerCase() === 'fast' || tier.id === 'priority')?.id
    ?? (option?.additionalSpeedTiers?.some(tier => tier === 'fast' || tier === 'priority') ? 'priority' : undefined);
  const enabled = !!fast && config.features?.fast_mode !== false;
  const current = ctx.session.serviceTier || thread?.tier || ctx.previousStatus?.serviceTier || config.service_tier || option?.defaultServiceTier;
  const on = enabled && current === fast;
  if (args === 'status') return enabled ? '快速模式' + (on ? '已开启。' : '已关闭。') : '当前模型或配置不支持快速模式。';
  const enable = args === 'on' || !on;
  if (enable && !enabled) throw new Error('当前模型或配置不支持快速模式。可用 /model 查看其他模型。');
  return setTier(enable ? fast! : 'default');

  async function setTier(tier: string) {
    if (thread) await rpc.request('thread/settings/update', { threadId: thread.id, serviceTier: tier });
    ctx.setServiceTier(tier);
    return tier === 'default' ? '快速模式已关闭，后续轮次使用标准速度。' : '快速模式已开启，将用于后续轮次，可能消耗更多额度。';
  }
}
