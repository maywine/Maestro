import type { DependencyList, ReactNode } from 'react';
import type { Agent, Message, Session } from '../core/types.ts';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { CodeXml, Orbit, X, CircleAlert } from 'lucide-react';

export const api = window.maestro;
const messageDate = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
export const messageTime = (stamp: number) => stamp > 0 ? messageDate.format(stamp) : '时间未知';
export const agents = { codex: 'Codex', agy: 'Antigravity' };
export const agentIds = Object.keys(agents) as Agent[];
export const states = { idle: '就绪', connecting: '连接中', running: '生成中', waiting: '等待确认', stopping: '正在停止', recovering: '正在核对', unknown: '执行情况待检查' };
const outcomes: Record<string, string> = { completed: '已完成', goalNeedsResume: '目标待恢复', goalActive: '原生目标执行中', failed: '本轮失败', interrupted: '已停止' };
export function sessionStatus(s: Pick<Session, 'state' | 'outcome'> & {offline?: string}) {
  if (s.offline) return '离线';
  return s.state === 'idle' && outcomes[s.outcome || ''] || states[s.state];
}
export const explain = (error: unknown) => String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
export function AgentIcon({ agent, size = 20 }: {agent: Agent; size?: number}) {
  const Icon = agent === 'codex' ? CodeXml : Orbit;
  return <Icon size={size} aria-hidden="true" />;
}
export function ErrorLine({ children }: {children?: ReactNode}) {
  return children ? <div className="error-line" role="alert"><CircleAlert size={16}/><span>{children}</span></div> : null;
}
export function Dialog({ title, close, onEscape, children, wide = false }: {title: string; close: () => void; onEscape?: () => void; children: ReactNode; wide?: boolean}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className={wide ? 'dialog wide' : 'dialog'} aria-labelledby={titleId}
    onKeyDown={e => {
      if (onEscape && e.key === 'Escape' && !e.nativeEvent.isComposing) {
        e.preventDefault(); e.stopPropagation(); onEscape();
      }
    }}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); (onEscape || close)(); }}>
    <header className="dialog-head"><h2 id={titleId}>{title}</h2><button type="button" className="icon" aria-label="关闭" aria-keyshortcuts="Escape" title="关闭（Esc）" onClick={close}><X size={18}/></button></header>
    {children}
  </dialog>;
}

// Subscribe before reading. A change received during an IPC read triggers a second read.
export function useRead<T>(subscribe: (refresh: () => void) => () => void, read: () => Promise<T>, deps: DependencyList) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true, pending = false, dirty = false;
    const refresh = async () => {
      dirty = true;
      if (pending) return;
      pending = true;
      while (current && dirty) {
        dirty = false;
        try {
          const next = await read();
          if (current) { setValue(next); setError(''); }
        } catch (e) { if (current) setError(explain(e)); }
      }
      pending = false;
    };
    const off = subscribe(refresh);
    refresh();
    return () => { current = false; off(); };
  }, deps);
  return [value, error] as const;
}

export function useIndex() {
  return useRead(refresh => api.onChange(change => { if (change.index) refresh(); }), () => api.index(), []);
}

export function useReviewHistory(id: string) {
  // These values belong to the effect for this session and survive its refreshes.
  let revision = 0;
  const records = new Map<number, Message>();
  const [data, error] = useRead(
    refresh => api.onChange(change => { if (change.sessions.includes(id)) refresh(); }),
    async () => {
      const diff = await api.history(id, revision, 'reports');
      for (const msg of diff.messages) records.set(msg.id, msg);
      revision = diff.revision;
      return { id, messages: Array.from(records.values()).sort((a, b) => a.id - b.id) };
    }, [id]);
  return [data?.id === id ? data.messages : null, error] as const;
}
