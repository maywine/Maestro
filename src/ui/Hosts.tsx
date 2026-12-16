import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { CheckCircle2, Clock3, FolderOpen, Info, LoaderCircle, Plus } from 'lucide-react';
import { hostLabel, localMac } from '../core/types.ts';
import type { SessionState, WorkspaceIndex } from '../core/types.ts';
import { api, Dialog, ErrorLine, explain, states } from './shared.tsx';
import { hostUpdateView } from './hostUpdate.ts';

type Status = Awaited<ReturnType<typeof api.hostStatus>>;

export function ReconnectStatus({retryAt}: {retryAt?: number}) {
  const [, setNow] = useState(0);
  useEffect(() => {
    if (retryAt === undefined) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      const remaining = retryAt - current;
      if (remaining > 0) timer = setTimeout(tick, remaining % 1000 || 1000);
    };
    tick();
    return () => clearTimeout(timer);
  }, [retryAt]);
  if (retryAt === undefined) return null;
  const seconds = Math.ceil((retryAt - Date.now()) / 1000);
  return <span className="reconnect-status" role="timer">
    {seconds > 0 ? `连接已断开，${seconds} 秒后重试` : '正在重新连接…'}
  </span>;
}

function ServiceProgress({ title, step, version, detail }: { title: string; step?: number; version?: string; detail?: string }) {
  return <div className="service-progress" role="status">
    <div>
      {step === 2 ? <Clock3 size={16} aria-hidden="true"/> : <LoaderCircle className="spin" size={16} aria-hidden="true"/>}
      <strong>{title}{version && ' · ' + version}</strong>
      {step && <span>步骤 {step} / 3</span>}
    </div>
    {step && <>
      <div className="service-steps" aria-hidden="true">
        {[1, 2, 3].map(n => <i key={n} className={n <= step ? 'reached' : ''}/>)}
      </div>
      <p>{step === 1 ? '会话和队列全部空闲后，服务会自动切换到新版本。'
        : step === 2 ? '会话和队列全部空闲后会自动升级，可以关闭此窗口。'
        : '切换期间连接可能短暂中断。'}</p>
    </>}
    {detail && <p>{detail}</p>}
  </div>;
}

function HostDetails({
  target,
  retryAt,
  open,
  addProject,
}: {
  target: string;
  retryAt?: number;
  open: (id: string, projectId?: string) => void;
  addProject: () => void;
}) {
  const local = target === localMac;
  const [status, setStatus] = useState<Status>(),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState<{reconnect: boolean} | null>({reconnect: false});
  const reload = () => setRefresh({reconnect: true});
  const disconnected = retryAt !== undefined;
  const wasDisconnected = useRef(disconnected);
  const [reconnecting, setReconnecting] = useState(false);
  const onRecovery = useEffectEvent(() => {
    if (!reconnecting && !busy) setRefresh({reconnect: false});
  });
  useEffect(() => {
    if (wasDisconnected.current && !disconnected) onRecovery();
    wasDisconnected.current = disconnected;
  }, [disconnected]);
  const view = status && hostUpdateView(status, local);
  useEffect(() => {
    if (refresh === null) return;
    let live = true,
      timer: ReturnType<typeof setTimeout>;
    const load = async (reconnect = false) => {
      try {
        setReconnecting(reconnect);
        const s = await api.hostStatus(target, reconnect);
        if (live) {
          if (reconnect && s.service) wasDisconnected.current = false;
          setStatus(s);
          setError('');
          const next = hostUpdateView(s, local);
          if (!s.login && !s.service) return;
          if (next.state === 'active') timer = setTimeout(load, 4000);
          else if (next.state === 'failed' && s.update?.retryAt)
            timer = setTimeout(load, Math.max(4000, s.update.retryAt - Date.now()));
        }
      } catch (e) {
        if (live) setError(explain(e));
      } finally {
        if (live) setReconnecting(false);
      }
    };
    load(refresh.reconnect);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [target, refresh, local]);
  async function install() {
    if (!status || !view?.action || busy) return;
    setBusy(true);
    setError('');
    setRefresh(null);
    setReconnecting(false);
    setStatus({ ...status, update: { phase: 'preparing', version: status.desktop } });
    try {
      await api.installHost(target);
      reload();
    } catch (e) {
      setStatus({ ...status, update: { phase: 'failed', version: status.desktop, detail: explain(e) } });
    } finally {
      setBusy(false);
    }
  }
  const agent = status?.service?.agent;
  const probe = status?.service?.probe;
  return (
    <section className="host-detail">
      <ReconnectStatus retryAt={retryAt}/>
      {status ? (
        <>
          <dl>
            <dt>开发机登录账号</dt>
            <dd>{status.login || '连接失败'}</dd>
            <dt>Maestro 桌面端 / 服务端</dt>
            <dd className="host-version">
              {status.desktop} / {status.service?.version || (status.update?.phase === 'installing' ? '切换中' : '服务不可用')}
              {view?.state === 'current' && <span className="current"><CheckCircle2 size={14} aria-hidden="true"/>{view.title}</span>}
              {view?.state === 'ahead' && <span><Info size={14} aria-hidden="true"/>{view.title}</span>}
            </dd>
            {agent && (
              <>
                <dt>Agent 运行账号</dt>
                <dd>
                  {agent.user} · {agent.home}
                </dd>
                <dt>默认 Codex CLI</dt>
                <dd>{agent.codex || '未找到'}</dd>
                <dt>默认 agy CLI</dt>
                <dd>{agent.agy || '未找到'}</dd>
              </>
            )}
            {probe && (
              <>
                <dt>默认 Codex CLI</dt>
                <dd>{probe.codex ? '已找到' : '未找到'}</dd>
                <dt>默认 agy CLI</dt>
                <dd>{probe.agy ? '已找到' : '未找到'}</dd>
              </>
            )}
          </dl>
          {status.service?.basicDiagnostics && (
            <p className="field-note">旧版服务仅支持检测 CLI 是否可用。升级后可查看路径和版本。</p>
          )}
          <ErrorLine>{status.error}</ErrorLine>
          <ErrorLine>{status.service?.diagnosticError}</ErrorLine>
          {view?.state === 'active' && <ServiceProgress title={view.title} step={view.step} version={status.update?.version} detail={status.update?.detail}/>}
          {view?.state === 'failed' && <ErrorLine>{view.title}{status.update?.detail && ' · ' + status.update.detail}</ErrorLine>}
          {view?.state === 'manual' && view.action && <p className="field-note">点击「手动升级」后，服务会在会话和队列全部空闲时切换版本。</p>}
          {!local && status.sessions.length > 0 && <>
          <h3>{view?.state === 'current' || view?.state === 'ahead' ? '活动会话' : '受升级影响的会话'}</h3>
          {status.sessions.map((s) => (
            <div className="activity-row" key={s.id}>
              <span>
                <strong>{s.title || s.cwd}</strong>
                <small>
                  {s.agent} · {states[s.state as SessionState] || s.state}{' '}
                  {s.queued ? ' · 队列 ' + s.queued : ''} {s.request}
                </small>
              </span>
              <button
                className="btn small"
                disabled={busy}
                onClick={async () => {
                  if (s.localId) {
                    open(s.localId);
                    return;
                  }
                  setBusy(true);
                  try {
                    const local = await api.viewHostSession(target, s.id);
                    open(local.id, local.projectId);
                  } catch (err) {
                    setError(explain(err));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                查看会话
              </button>
            </div>
          ))}
          </>}
        </>
      ) : (
        <p role="status">正在读取开发机状态…</p>
      )}
      <ErrorLine>{error}</ErrorLine>
      <footer className="form-actions">
        <button className="btn" disabled={busy || reconnecting} onClick={reload}>
          {disconnected ? '立即重连' : '刷新'}
        </button>
        {!local && status?.login && !status.service && view?.state !== 'active' && (
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.startHost(target);
                reload();
              } catch (err) {
                setError(explain(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            启动已有服务
          </button>
        )}
        {view?.action && <button className={status?.service ? 'btn' : 'btn primary'} disabled={busy} onClick={install}>
          {view.action}
        </button>}
        <button className={status?.service ? 'btn primary' : 'btn'} onClick={addProject}>
          选择项目目录
        </button>
      </footer>
    </section>
  );
}

export function Hosts({
  hosts,
  reconnects,
  initial,
  close,
  open,
  addProject,
}: {
  hosts: string[];
  reconnects: WorkspaceIndex['reconnects'];
  initial?: string;
  close: () => void;
  open: (id: string, projectId?: string) => void;
  addProject: (target: string) => void;
}) {
  const [selected, setSelected] = useState(initial || hosts[0] || '');
  const [adding, setAdding] = useState(!selected);
  const addButton = useRef<HTMLButtonElement>(null);
  const hostSelect = useRef<HTMLSelectElement>(null);

  function cancelAdd() {
    if (!selected) return close();
    setAdding(false);
    requestAnimationFrame(() => addButton.current?.focus());
  }

  function showConnected(host: string) {
    setSelected(host);
    setAdding(false);
    requestAnimationFrame(() => hostSelect.current?.focus());
  }

  return (
    <Dialog wide title={adding ? '添加开发机' : '开发机管理'} close={close}>
      {adding ? <AddHostForm cancel={cancelAdd} connected={showConnected} chooseDirectory={addProject}/> : (
        <>
          <div className="host-picker">
            <label>
              当前开发机
              <select ref={hostSelect} value={selected} onChange={event => setSelected(event.target.value)}>
                {[...new Set([...hosts, selected])].map(host => <option key={host} value={host}>{hostLabel(host)}</option>)}
              </select>
            </label>
            <button ref={addButton} type="button" className="btn primary" onClick={() => setAdding(true)}>
              <Plus aria-hidden="true"/>添加开发机
            </button>
          </div>
          <HostDetails key={selected} target={selected} retryAt={reconnects.find(r => r.target === selected)?.retryAt} open={open} addProject={() => addProject(selected)}/>
        </>
      )}
    </Dialog>
  );
}

export function AddHostForm({ cancel, connected, chooseDirectory }: {
  cancel?: () => void;
  connected: (host: string) => void;
  chooseDirectory: (host: string) => void;
}) {
  const [type, setType] = useState('ssh'),
    [address, setAddress] = useState('');
  const [login, setLogin] = useState('');
  const addressField = useRef<HTMLInputElement>(null);
  const distroListId = useId();
  const [distros, setDistros] = useState<string[]>([]),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => addressField.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    if (type !== 'wsl') return;
    let live = true;
    api
      .distributions()
      .then((d) => {
        if (live) setDistros(d);
      })
      .catch((e) => live && setError(explain(e)));
    return () => {
      live = false;
    };
  }, [type]);
  return (
    <form
      className="project-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          connected(
            await api.addHost(
              type === 'wsl' ? 'wsl:' + (login.trim() ? login.trim() + '@' : '') + address : address,
            ),
          );
        } catch (err) {
          setError(explain(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset disabled={busy}>
        <div className={api.supportsWsl ? 'fields two' : 'fields'}>
          {api.supportsWsl && <label>
            连接方式
            <select
              value={type}
              onChange={(e) => {
                setType(e.target.value);
                setAddress('');
                setError('');
              }}
            >
              <option value="ssh">SSH</option>
              <option value="wsl">本机 WSL 2</option>
            </select>
          </label>}
          <label>
            {type === 'wsl' ? 'WSL 发行版' : 'SSH 地址或别名'}
            <input
              ref={addressField}
              required
              list={type === 'wsl' ? distroListId : undefined}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder={type === 'wsl' ? 'Ubuntu' : 'dev@server'}
            />
          </label>
        </div>
        {type === 'ssh' && <p className="field-note">首次连接前，请在本机终端用 ssh 确认主机指纹，并配置密钥登录。</p>}
        {type === 'wsl' && (
          <label>
            Linux 登录账号 <small>可选，默认使用发行版账号</small>
            <input value={login} onChange={(e) => setLogin(e.target.value)} placeholder="例如 wine" />
          </label>
        )}
        <datalist id={distroListId}>
          {distros.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
        <ErrorLine>{error}</ErrorLine>
        <footer className="form-actions end">
          {api.supportsLocalMac && <button type="button" className="btn" onClick={() => chooseDirectory(localMac)}>
            <FolderOpen aria-hidden="true"/>选择本机目录
          </button>}
          {cancel && <button type="button" className="btn" onClick={cancel}>取消</button>}
          <button className="btn primary" disabled={busy}>
            {busy ? '正在连接…' : '连接开发机'}
          </button>
        </footer>
      </fieldset>
    </form>
  );
}
