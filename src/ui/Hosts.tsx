import { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import type { Project, SessionState } from '../core/types.ts';
import { api, Dialog, ErrorLine, explain, states } from './shared.tsx';

type Status = Awaited<ReturnType<typeof api.hostStatus>>;
const phases: Record<string, string> = {
  building: '正在构建服务',
  preparing: '正在准备服务镜像',
  waiting: '正在等待会话和队列空闲',
  installing: '正在切换服务',
  done: '安装完成',
  failed: '安装失败',
};
function HostDetails({
  target,
  projects,
  open,
  addProject,
}: {
  target: string;
  projects: Project[];
  open: (id: string, projectId?: string) => void;
  addProject: () => void;
}) {
  const [status, setStatus] = useState<Status>(),
    [error, setError] = useState(''),
    [refresh, setRefresh] = useState(0),
    [busy, setBusy] = useState(false);
  const matching = projects.filter((p) => p.target === target);
  const [projectId, setProject] = useState(matching[0]?.id || '');
  useEffect(() => {
    let live = true,
      timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const s = await api.hostStatus(target, projectId);
        if (live) {
          setStatus(s);
          setError('');
          if (['building', 'preparing', 'waiting', 'installing'].includes(s.update?.phase || ''))
            timer = setTimeout(load, 4000);
        }
      } catch (e) {
        if (live) setError(explain(e));
      }
    };
    load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [target, refresh, projectId]);
  async function install() {
    setBusy(true);
    setError('');
    try {
      await api.installHost(target);
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  const agent = status?.service?.agent;
  const probe = status?.service?.probe;
  return (
    <section className="host-detail">
      {matching.length > 1 && (
        <label>
          诊断项目
          <select
            value={projectId}
            onChange={(e) => {
              setStatus(undefined);
              setProject(e.target.value);
            }}
          >
            {matching.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {status ? (
        <>
          <dl>
            <dt>开发机登录账号</dt>
            <dd>{status.login || '连接失败'}</dd>
            <dt>Maestro 桌面端 / 服务端</dt>
            <dd>
              {status.desktop} / {status.service?.version || '服务不可用'}
            </dd>
            {agent && (
              <>
                <dt>Agent 运行账号</dt>
                <dd>
                  {agent.user} · {agent.home}
                </dd>
                <dt>Codex CLI</dt>
                <dd>{agent.codex || '未找到'}</dd>
                <dt>agy CLI</dt>
                <dd>{agent.agy || '未找到'}</dd>
              </>
            )}
            {probe && (
              <>
                <dt>Codex CLI</dt>
                <dd>{probe.codex ? '已找到' : '未找到'}</dd>
                <dt>agy CLI</dt>
                <dd>{probe.agy ? '已找到' : '未找到'}</dd>
              </>
            )}
          </dl>
          {status.service?.basicDiagnostics && (
            <p className="field-note">已连接旧版服务。选择「全部空闲后升级」后，可查看 Codex 和 agy 的路径与版本。</p>
          )}
          <ErrorLine>{status.error}</ErrorLine>
          <ErrorLine>{status.service?.diagnosticError}</ErrorLine>
          <h3>受升级影响的会话</h3>
          {!status.sessions.length && (
            <p>{status.update ? '当前没有运行中、待核对或排队的会话。' : '未能核对开发机上的会话。'}</p>
          )}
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
          {status.update?.phase && (
            <p role="status">
              {phases[status.update.phase]} · {status.update.version} {status.update.detail}
            </p>
          )}
        </>
      ) : (
        <p role="status">正在读取开发机状态…</p>
      )}
      <ErrorLine>{error}</ErrorLine>
      <footer className="form-actions">
        <button className="btn" onClick={() => setRefresh((n) => n + 1)}>
          刷新
        </button>
        {status?.login && !status.service && (
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await api.startHost(target);
                setRefresh((n) => n + 1);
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
        <button
          className="btn"
          disabled={
            !status?.login ||
            busy ||
            ['building', 'preparing', 'waiting', 'installing'].includes(status.update?.phase || '')
          }
          onClick={install}
        >
          {busy ? '正在准备镜像…' : status?.service ? '全部空闲后升级' : '安装服务'}
        </button>
        <button className="btn primary" onClick={addProject}>
          选择项目目录
        </button>
      </footer>
    </section>
  );
}

export function Hosts({
  hosts,
  projects,
  initial,
  close,
  open,
  addProject,
}: {
  hosts: string[];
  projects: Project[];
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
      {adding ? <AddHostForm cancel={cancelAdd} connected={showConnected}/> : (
        <>
          <div className="host-picker">
            <label>
              当前开发机
              <select ref={hostSelect} value={selected} onChange={event => setSelected(event.target.value)}>
                {[...new Set([...hosts, selected])].map(host => <option key={host}>{host}</option>)}
              </select>
            </label>
            <button ref={addButton} type="button" className="btn primary" onClick={() => setAdding(true)}>
              <Plus aria-hidden="true"/>添加开发机
            </button>
          </div>
          <HostDetails key={selected} target={selected} projects={projects} open={open} addProject={() => addProject(selected)}/>
        </>
      )}
    </Dialog>
  );
}

function AddHostForm({ cancel, connected }: { cancel: () => void; connected: (host: string) => void }) {
  const [type, setType] = useState('ssh'),
    [address, setAddress] = useState('');
  const [login, setLogin] = useState('');
  const addressField = useRef<HTMLInputElement>(null);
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
      <div className="fields two">
        <label>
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
        </label>
        <label>
          {type === 'wsl' ? 'WSL 发行版' : 'SSH 地址或别名'}
          <input
            ref={addressField}
            required
            list="wsl-distros"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={type === 'wsl' ? 'Ubuntu' : 'dev@server'}
          />
        </label>
      </div>
      {type === 'wsl' && (
        <label>
          Linux 登录账号 <small>可选，默认使用发行版账号</small>
          <input value={login} onChange={(e) => setLogin(e.target.value)} placeholder="例如 wine" />
        </label>
      )}
      <datalist id="wsl-distros">
        {distros.map((d) => (
          <option key={d} value={d} />
        ))}
      </datalist>
      <ErrorLine>{error}</ErrorLine>
      <footer className="form-actions end">
        <button type="button" className="btn" disabled={busy} onClick={cancel}>取消</button>
        <button className="btn primary" disabled={busy}>
          {busy ? '正在连接…' : '连接开发机'}
        </button>
      </footer>
    </form>
  );
}
