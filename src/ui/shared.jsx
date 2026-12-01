import { useEffect, useId, useRef, useState } from 'react';
import { CodeXml, Orbit, X, CircleAlert } from 'lucide-react';

export const api = window.maestro;
export const agents = { codex: 'Codex', agy: 'Antigravity' };
export const states = { idle: '就绪', connecting: '连接中', running: '生成中', waiting: '等待确认', stopping: '正在停止', recovering: '正在核对', unknown: '执行情况待检查' };
export function sessionStatus(s) {
  if (s.offline) return '离线';
  const outcomes = { completed: '已完成', failed: '本轮失败', interrupted: '已停止' };
  return s.state === 'idle' && outcomes[s.outcome] || states[s.state];
}
export const explain = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
export function AgentIcon({ agent, size = 20 }) {
  const Icon = agent === 'codex' ? CodeXml : Orbit;
  return <Icon size={size} aria-hidden="true" />;
}
export function ErrorLine({ children }) {
  return children ? <div className="error-line" role="alert"><CircleAlert size={16}/><span>{children}</span></div> : null;
}
export function Dialog({ title, close, children, wide = false }) {
  const ref = useRef(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className={wide ? 'dialog wide' : 'dialog'} aria-labelledby={titleId}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); close(); }}>
    <header className="dialog-head"><h2 id={titleId}>{title}</h2><button type="button" className="icon" aria-label="关闭" aria-keyshortcuts="Escape" title="关闭（Esc）" onClick={close}><X size={18}/></button></header>
    {children}
  </dialog>;
}

// Subscribe before reading. A change received during an IPC read triggers a second read.
export function useRead(subscribe, read, deps) {
  const [value, setValue] = useState(null);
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
  return [value, error];
}

export function useIndex() {
  return useRead(refresh => api.onChange(change => { if (change.index) refresh(); }), () => api.index(), []);
}

export function useHistory(id) {
  // These values belong to the effect for this session and survive its refreshes.
  let revision = 0;
  const records = new Map();
  const [data, error] = useRead(
    refresh => api.onChange(change => { if (change.sessions.includes(id)) refresh(); }),
    async () => {
      const diff = await api.history(id, revision);
      for (const msg of diff.messages) records.set(msg.id, msg);
      revision = diff.revision;
      return { id, messages: Array.from(records.values()) };
    }, [id]);
  return [data?.id === id ? data.messages : [], error];
}
