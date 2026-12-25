import type { Agent } from './types.ts';
import type { AgentContext } from './protocol.ts';
import type { Command, Option } from './types.ts';
export function sessionCommand(text: string) {
  if (text === '/' || text === '/?') return { name: 'help', args: '' };
  const match = /^\/([\p{L}\p{N}][\p{L}\p{N}_.:-]*)(?:\s+([\s\S]*))?$/u.exec(text);
  return match && { name: match[1], args: match[2] || '' };
}

export function skillCommand(command: ReturnType<typeof sessionCommand>) {
  if (command?.name === 'skill' || command?.name === 'skills') return splitInvocation(command.args);
}

export function canQueueMessage(text: string) {
  const command = sessionCommand(text.trim());
  return !command || !!skillCommand(command)?.name;
}

export function isModeCommand(agent: Agent, text: string) {
  const command = sessionCommand(text.trim());
  return command?.name === 'goal' || (agent === 'codex' && command?.name === 'fast');
}

export function liveSessionCommand(text: string) {
  const command = sessionCommand(text.trim());
  return !!command && (command.name === 'fast' || (command.name === 'goal' && ['', 'status', 'pause', 'clear'].includes(command.args)));
}

export function runsCodexGoal(text: string) {
  return sessionCommand(text)?.name === 'goal' && !liveSessionCommand(text);
}

export async function chooseModel(ctx: AgentContext, models: Option[], requested: string, current?: string) {
  if (!models.length) throw new Error('当前 Agent 没有提供可选模型。');
  if (requested) {
    if (!models.some(model => model.id === requested)) throw new Error('模型不可用。输入 /model 查看当前可选模型。');
    return requested;
  }
  return ctx.ask(null, { title: '选择会话模型', details: current ? '当前模型 · ' + current : '',
    options: models, picker: true });
}

export async function chooseItem<T extends Command>(ctx: AgentContext, choices: T[], name: string, prefix: string, title: string) {
  const matches = name ? choices.filter(choice => choice.name === name) : choices;
  if (!matches.length) throw new Error(name ? '当前项目没有名为 ' + name + ' 的可用项。输入 /skills 查看列表。' : 'Agent 尚未提供可用的技能或命令。');
  if (name && matches.length === 1) return matches[0];
  const options = matches.map((c, index) => ({
    id: String(index), label: prefix + c.name,
    description: [c.shortDescription || c.description, c.path].filter(Boolean).join(' · '),
  }));
  const index = await ctx.ask(null, { title, options, picker: true });
  return index == null ? null : matches[Number(index)];
}

export async function chooseInvocation<T extends Command>(ctx: AgentContext, choices: T[], name: string, task: string, prefix: string, title: string) {
  const picked = await chooseItem(ctx, choices, name, prefix, title);
  if (!picked) return null;
  if (!task && !name) {
    const reply = await ctx.ask(null, { title: prefix + picked.name, details: picked.shortDescription || picked.description,
      freeText: true, options: [{ id: '', label: '直接运行' }] });
    if (reply == null) return null;
    task = reply;
  }
  const text = prefix + picked.name + (task ? ' ' + task : '');
  if (text !== ctx.message.text) ctx.entry({ kind: 'notice', body: text });
  return { picked, text };
}

export function splitInvocation(args: string) {
  const [, name = '', task = ''] = /^(\S+)?(?:\s+([\s\S]*))?$/.exec(args)!;
  return { name, task };
}
