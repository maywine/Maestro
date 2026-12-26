import type { CodexItem } from './protocol.ts';
import type { Entry, ProgressItem } from './types.ts';

const labels: Record<ProgressItem['state'], string> = {
  pending: '待执行', running: '执行中', completed: '已完成', failed: '失败', interrupted: '已中断', unknown: '状态未知',
};

function state(status?: string): ProgressItem['state'] {
  switch (status) {
    case 'pendingInit': case 'pending': return 'pending';
    case 'started': case 'running': case 'inProgress': case 'in_progress': return 'running';
    case 'completed': return 'completed';
    case 'errored': case 'failed': return 'failed';
    case 'shutdown': case 'interrupted': case 'cancelled': return 'interrupted';
    default: return 'unknown';
  }
}

export function progressText(row: ProgressItem) {
  return [labels[row.state], row.title, row.detail].filter(Boolean).join(' · ');
}

function progressEntry(key: string, label: string, progress: ProgressItem[]): Entry {
  return { kind:'tool', key, label, progress, body:progress.map(progressText).join('\n') };
}

export function planEntry(key: string, steps: {status: string; content: string}[]) {
  return progressEntry(key, '执行计划', steps.map(step => ({title:step.content, state:state(step.status)})));
}

export function childActivities() {
  const tasks = new Map<string, ProgressItem>();
  return (item: CodexItem, key: string): Entry | undefined => {
    const activity = item.type === 'subAgentActivity';
    if (!activity && item.type !== 'collabAgentToolCall' && item.type !== 'collabToolCall') return;
    const states = item.agentsStates ?? {};
    const ids = new Set([...(item.receiverThreadIds ?? []), ...Object.keys(states)]);
    const single = item.agentThreadId || item.newThreadId || item.receiverThreadId;
    if (single) ids.add(single);
    for (const id of ids) {
      const previous = tasks.get(id);
      const snapshot = Object.hasOwn(states, id) ? states[id] : undefined;
      const status = activity ? item.kind : snapshot?.status ?? item.agentStatus;
      const next = state(status);
      const prompt = item.tool === 'spawnAgent' ? item.prompt?.trim() : undefined;
      const title = item.agentPath || (previous?.title !== id && previous?.title) || prompt || id;
      const detail = snapshot?.message || (item.agentPath && previous?.title !== id && previous?.title !== title ?
        previous?.title : undefined) || (title !== prompt && prompt) || previous?.detail;
      tasks.set(id, {
        title: title.length > 500 ? title.slice(0, 499) + '…' : title,
        state: (!status || status === 'interacted' || (status === 'shutdown' && previous?.state === 'completed')) ?
          previous?.state ?? 'unknown' : next,
        detail: detail && detail.length > 2000 ? detail.slice(0, 1999) + '…' : detail,
      });
    }
    if (ids.size) return progressEntry(key, '子 Agent 任务', [...tasks.values()]);
  };
}
