import type { Session } from '../core/types.ts';

const pauses: Record<string, [string, string]> = {
  blocked: ['目标受阻', '解决问题后发送 /goal resume。也可以编辑目标或继续队列。'],
  paused: ['目标已暂停', '发送 /goal resume 恢复目标，或继续队列。'],
  cleared: ['目标已清除', '核对消息后继续队列。'],
  budgetLimited: ['目标预算已用完', '在 Codex 中调高预算后发送 /goal resume。也可以先继续队列。'],
  usageLimited: ['已达用量上限', '额度恢复后发送 /goal resume，或继续队列。'],
  rejected: ['追加消息失败', '消息仍在队列中。核对本轮结果后继续队列。'],
  unconfirmed: ['未收到追加回执', '核对原会话，避免重复处理这条消息。'],
};

export function queueStatus(s: Pick<Session,'state'|'outcome'|'offline'|'pending'|'requests'|'queuePaused'|'queueReason'|'goalNeedsResume'|'imported'>) {
  if (s.offline) return { label: '离线，等待同步', detail: '开发机可能仍在执行。连接恢复后查看最新状态。' };
  if (s.pending) return { label: '正在核对操作回执' };
  if (s.state === 'unknown') return { label: '等待核对远端任务', detail: '请确认原生任务已结束，再继续队列。' };
  if (s.state === 'recovering') return { label: '正在核对远端状态' };
  if (s.state === 'stopping') return { label: '正在停止本轮' };
  const request = s.requests[0];
  if (request) return {
    label: request.picker ? '等待选择' : request.goalEdit || request.freeText ? '等待回答' : '等待审批',
    detail: request.title, anchor: 'request-' + request.key,
  };
  if (s.state !== 'idle') return { label: s.state === 'waiting' ? '等待确认' : '等待当前轮次结束' };
  if (s.goalNeedsResume || s.outcome === 'goalNeedsResume') return {
    label: '目标待恢复', detail: '发送 /goal resume 恢复目标，或发送 /goal pause 暂停目标后继续队列。', needsGoal: true,
  };
  if (!s.queuePaused) return { label: '等待开发机接收' };
  const pause = s.queueReason && Object.hasOwn(pauses, s.queueReason) && pauses[s.queueReason];
  if (pause) return { label: pause[0], detail: pause[1] };
  if (s.outcome === 'failed') return { label: '上一轮失败', detail: '检查报错后继续队列。' };
  if (s.imported) return { label: '等待核对原生会话' };
  return { label: s.outcome === 'interrupted' ? '上一轮已停止' : '等待手动继续' };
}
