import { planEntry } from './taskProgress.ts';
import { agyChanges } from './diffs.ts';
import type { AgentContext, AgyCapabilities, AgyTool, GoalResult, Notification } from './protocol.ts';
import type { NotificationHandler, RequestHandler, Rpc } from './rpc.ts';
import type { Command } from './types.ts';
import { unsupported } from './rpc.ts';
import { chooseInvocation, chooseModel, sessionCommand, splitInvocation } from './commands.ts';
import { agyModelOptions, agyOption, agySessionStatus } from './agyStatus.ts';
import { agyModelTarget } from './models.ts';
import { readGitBranch } from './ssh.ts';

export function toolBody(tool: AgyTool) {
  const lines = (tool.content || []).flatMap(block => {
    if (block.type === 'content' && block.content?.type === 'text') return [block.content.text];
    if (block.type === 'diff') return [block.path, block.newText];
    return [];
  });
  if (lines.length) return lines.filter(Boolean).join('\n');
  return (tool.locations || []).map(l => l.path).join('\n') || (tool.rawInput ? JSON.stringify(tool.rawInput, null, 2) : '') || '';
}

export async function initializeAgy(rpc: Rpc) {
  const hello = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'maestro', version: '0.2.2' } });
  if (hello.protocolVersion !== 1) throw new Error('此版本的 agy 不支持 ACP v1。');
  return { caps: hello.agentCapabilities || {}, version: hello.agentInfo?.version };
}

export async function openAgySession(rpc: Rpc, caps: AgyCapabilities, cwd: string, sessionId?: string) {
  const params = { cwd, mcpServers: [] };
  if (!sessionId) return rpc.request('session/new', params);
  const method = caps.sessionCapabilities?.resume ? 'session/resume' : caps.loadSession ? 'session/load' : null;
  if (!method) throw new Error('远端 agy 未声明会话恢复能力，请升级 CLI。');
  try {
    const opened = await rpc.request(method, { ...params, sessionId });
    if (opened?.sessionId && opened.sessionId !== sessionId) throw new Error('原生会话 ID 不匹配');
    return opened;
  } catch (error) {
    throw new Error('无法恢复 agy 会话。' + (error instanceof Error ? error.message : String(error)) + '。请检查开发机账号和历史，或新建会话。');
  }
}

export function agyCommandUpdates() {
  const bySession = new Map<string, Command[]>();
  let onUpdate: ((id: string) => void) | null;
  return {
    notify(...[method, p]: Notification) {
      if (method !== 'session/update' || p.update?.sessionUpdate !== 'available_commands_update') return;
      bySession.set(p.sessionId, p.update.availableCommands);
      onUpdate?.(p.sessionId);
    },
    async read(sessionId: string, rpc: Rpc) {
      if (!bySession.has(sessionId)) {
        let timer;
        try {
          await Promise.race([new Promise<void>(resolve => {
            onUpdate = id => { if (id === sessionId) resolve(); };
            timer = setTimeout(resolve, 2500);
          }), rpc.closed.then(err => { throw err; })]);
        } finally { clearTimeout(timer); onUpdate = null; }
      }
      return bySession.get(sessionId);
    },
  };
}

export async function runAgy(ctx: AgentContext): Promise<string | GoalResult | undefined> {
  let sessionId: string, accepting = false, textKey: string | null;
  let sequence = 0;
  const tools = new Map<string, AgyTool>();
  const available = agyCommandUpdates();
  const status = agySessionStatus(ctx.previousAgyStatus, ctx.agyStatus);
  const notify: NotificationHandler = (...event) => {
    status.notify(...event);
    available.notify(...event);
    const [method, p] = event;
    // session/load may replay the entire history before it responds.
    if (!accepting || method !== 'session/update' || p.sessionId !== sessionId) return;
    const u = p.update;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      textKey ||= 'ai:' + ++sequence;
      ctx.entry({ key: u.messageId ? 'ai-msg:' + u.messageId : textKey, kind: 'assistant', body: u.content.text, append: true });
    } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      textKey = null;
      const tool = { ...tools.get(u.toolCallId), ...u };
      tools.set(u.toolCallId, tool);
      const states: Record<string,string> = { completed: '已结束', failed: '失败', pending: '等待中', in_progress: '运行中' };
      const body = toolBody(tool);
      const input = tool.rawInput;
      const command = tool.kind === 'execute' || (input && typeof input === 'object' && ('command' in input || 'CommandLine' in input));
      const execution = command && (tool.status === 'completed' || tool.status === 'failed') &&
        tool.content?.some(block => block.type === 'content' && block.content?.type === 'text' && block.content.text)
        ? {outputBytes: Buffer.byteLength(body), failed: tool.status === 'failed'} : undefined;
      ctx.entry({ key: 'tool:' + u.toolCallId, kind: 'tool', execution,
        label: (tool.title || '工具调用') + ' · ' + (states[tool.status ?? ''] || '运行中'), fileChanges: tool.status === 'failed' ? undefined : agyChanges(tool), body });
    } else if (u.sessionUpdate === 'plan') {
      textKey = null;
      ctx.entry(planEntry('plan', u.entries || []));
    }
  };
  const request: RequestHandler = async (...[method, p, id]) => {
    if (method !== 'session/request_permission') throw unsupported(method);
    if (!accepting || p.sessionId !== sessionId) return { outcome: { outcome: 'cancelled' } };
    const options = (p.options || []).map(o => ({ id: o.optionId, label: o.name }));
    if (!options.length) return { outcome: { outcome: 'cancelled' } };
    const answer = await ctx.ask(id, { title: p.toolCall?.title || 'Antigravity 请求操作权限', details: toolBody(p.toolCall || {}), options });
    return { outcome: answer == null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: answer } };
  };

  const { rpc } = await ctx.connect(notify, request);
  const branch = readGitBranch(ctx.project).catch(() => undefined);
  const { caps, version } = await initializeAgy(rpc);
  if (ctx.message.images.length && !caps.promptCapabilities?.image) throw new Error('远端 agy 未声明图片支持，请升级 CLI。');
  const opened = await openAgySession(rpc, caps, ctx.project.cwd, ctx.session.nativeId);
  sessionId = ctx.session.nativeId || opened.sessionId;
  const command = sessionCommand(ctx.message.text);
  if (command?.name === 'goal' && !(await available.read(sessionId, rpc))?.some(c => c.name === 'goal'))
    throw new Error('此 agy 会话未声明原生 /goal。请检查开发机上的 CLI 版本和可用命令。');
  let cancelled = false;
  ctx.setInterrupt(() => {
    cancelled = true;
    if (accepting) rpc.notify('session/cancel', { sessionId });
  });
  await ctx.ready(sessionId);
  status.open(sessionId, opened, {cwd: ctx.project.cwd, branch: await branch, version});
  const modelConfig = agyOption(opened, 'model');
  const choices = agyModelOptions(opened);
  const current = modelConfig?.currentValue ?? opened?.models?.currentModelId;
  let model: string | null | undefined = ctx.session.model;
  if (command?.name === 'model') {
    const models = choices.map(o => ({ id: o.modelId, label: o.name, description: o.modelId }));
    model = await chooseModel(ctx, models, command.args, current);
    if (model == null) return '已停止。';
  }
  if (model) {
    const target = agyModelTarget(choices, current, model, command?.name === 'model' ? undefined : ctx.session.effort);
    const resume = !!ctx.session.nativeId;
    if (modelConfig) {
      const setOption = async (configId: string, value: string) => {
        const result = await rpc.request('session/set_config_option', { sessionId, configId, value });
        status.settings(result);
        if (agyOption(result, 'model')?.currentValue !== target.model)
          throw new Error('agy 未确认模型切换。请使用 /model 重新选择。');
        return result;
      };
      const settings = resume || current !== target.model ? await setOption(modelConfig.id, target.model) : opened;
      if (target.effort) {
        const level = agyOption(settings, 'thought_level');
        if (!level) throw new Error('此模型未提供该推理等级。请使用 /model 重新选择。');
        if (resume || level.currentValue !== target.effort) {
          const result = await setOption(level.id, target.effort);
          if (agyOption(result, 'thought_level')?.currentValue !== target.effort)
            throw new Error('agy 未确认推理等级。请使用 /model 重新选择。');
        }
      }
    } else if (opened?.models) {
      if (target.effort) throw new Error('此模型未提供该推理等级。请使用 /model 重新选择。');
      if (resume || current !== target.model) {
        await rpc.request('session/set_model', { sessionId, modelId: target.model });
        status.settings({ models: { ...opened.models, currentModelId: target.model } });
      }
    }
  }
  if (command?.name === 'model' && model != null) {
    ctx.setModel(model);
    return '会话模型已设为 ' + model;
  }
  let text = ctx.message.text;
  if (command && command.name !== 'goal') {
    const commands = await available.read(sessionId, rpc) || [];
    if (command.name === 'help') return ['/model  选择模型', '/clear  重置上下文，保留聊天记录', '/goal [目标|pause|resume|edit 新目标|clear]  查看或管理目标', '/skills  选择 agy 命令或技能',
      ...commands.filter(c => !['clear','goal'].includes(c.name)).map(c => '/' + c.name)].join('\n');
    if (['skill', 'skills'].includes(command.name)) {
      const { name, task } = splitInvocation(command.args);
      if (name === 'goal') throw new Error('请使用 /goal 目标文字启动 Antigravity 目标。');
      const selection = await chooseInvocation(ctx, commands.filter(c => c.name !== 'goal'), name, task, '/', '选择 agy 命令或技能');
      if (!selection) return '已停止。';
      text = selection.text;
    } else if (!commands.some(c => c.name === command.name)) {
      throw new Error('agy 未声明此命令。输入 / 查看当前会话可用的命令。');
    }
  }
  if (cancelled) return command?.name === 'goal' ? { note: '已停止。', goalStatus: 'paused' } : '已停止。';
  accepting = true;
  const prompt: ({type: 'text'; text: string} | {type: 'image'; mimeType: string; data: string})[] = ctx.message.images.map(img => ({ type: 'image' as const, mimeType: img.mime, data: img.data }));
  if (text) prompt.unshift({ type: 'text', text });
  ctx.started('');
  const result = await rpc.request('session/prompt', { sessionId, prompt }, 0);
  if (command?.name === 'goal') {
    if (result.stopReason === 'cancelled' || cancelled) return { note: '已停止。', goalStatus: 'paused' };
    if (result.stopReason === 'end_turn') return { note: 'Antigravity 目标轮次已完成。', goalStatus: 'complete' };
    const reasons: Record<string, string> = { max_tokens: '达到 token 上限', max_turn_requests: '达到轮次请求上限', refusal: '拒绝继续执行' };
    const reason = result.stopReason ?? '';
    const goalStatus = reason === 'refusal' ? 'blocked' : Object.hasOwn(reasons, reason) ? 'usageLimited' : 'unknown';
    return { goalStatus, failed: true, note: 'Antigravity 目标已暂停。' + (reasons[reason] || '未知停止原因') + '（' + (reason || '未提供') + '）。' };
  }
  if (result.stopReason === 'cancelled' || cancelled) return '已停止。';
  if (ctx.literalPrompt && result.stopReason !== 'end_turn')
    throw new Error('Antigravity 未正常完成自动任务。停止原因是 ' + (result.stopReason || '未知') + '。');
  if (result.stopReason && result.stopReason !== 'end_turn') return 'Antigravity 已结束本轮：' + result.stopReason;
  if (command?.name === 'compact' && result.stopReason === 'end_turn') return 'agy 已处理上下文压缩命令。';
}
