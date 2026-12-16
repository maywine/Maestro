import { Activity, Download, Monitor, PackageOpen } from 'lucide-react';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { normalizeUpdateProxy, type UpdateProxy } from '../core/updateProxy.ts';
import type { DesktopDownload } from '../desktop/api.ts';
import { api, Dialog, ErrorLine, explain, useRead } from './shared.tsx';

function DownloadProgress({ download }: { download: DesktopDownload }) {
  const { version, received, total } = download;
  const complete = received === total;
  const percent = Math.floor(received * 100 / total);
  const size = (received / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MiB';
  const status = complete ? '正在准备安装 Maestro ' + version : received ? '正在下载 Maestro ' + version : '正在连接下载服务器…';
  const Icon = complete ? PackageOpen : Download;
  return <div className="desktop-download">
    <div className="download-content">
      <span role="status"><Icon size={16} aria-hidden="true"/>{status}</span>
      <progress aria-label="客户端更新下载进度" value={received} max={total} aria-valuetext={percent + '%，' + size}/>
      <strong>{percent}%</strong>
      <span className="download-size">{size}</span>
    </div>
  </div>;
}

function UpdateProxyDialog({ initial, canCheck, close, check }: {
  initial: UpdateProxy; canCheck: boolean; close: () => void; check: () => void;
}) {
  const [mode, setMode] = useState(initial.mode);
  const [address, setAddress] = useState(initial.mode === 'manual' ? initial.address : '');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  async function save(retry: boolean) {
    if (saving) return;
    setSaving(true);
    try {
      const proxy = normalizeUpdateProxy(mode === 'manual' ? { mode, address } : { mode });
      await api.saveDesktopUpdateProxy(proxy);
      close();
      if (retry) check();
    } catch (err) {
      setError(explain(err));
      setSaving(false);
    }
  }

  return <Dialog title="客户端更新代理" close={() => { if (!saving) close(); }}>
    <form onSubmit={e => { e.preventDefault(); void save(canCheck); }}>
      <fieldset disabled={saving} className="proxy-fields">
        <label>连接方式
          <select autoFocus value={mode} onChange={e => { setMode(e.target.value as UpdateProxy['mode']); setError(''); }}>
            <option value="system">跟随系统</option>
            <option value="manual">手动设置代理</option>
            <option value="direct">直接连接</option>
          </select>
        </label>
        {mode === 'manual' && <label>代理地址
          <input className="mono" required autoComplete="off" spellCheck={false} placeholder="http://127.0.0.1:7890"
            value={address} onChange={e => { setAddress(e.target.value); setError(''); }} aria-describedby="proxy-help"/>
        </label>}
      </fieldset>
      {mode === 'manual' && <p className="field-note" id="proxy-help">支持 HTTP、HTTPS 和 SOCKS5。请勿填写用户名和密码。</p>}
      <ErrorLine>{error}</ErrorLine>
      <p className="field-note">仅用于本机检查和下载客户端更新。开发机和模型连接保持原有设置。</p>
      <footer className="form-actions end">
        <button className="btn" type="button" disabled={saving} onClick={close}>取消</button>
        {canCheck && <button className="btn" type="button" disabled={saving} onClick={() => void save(false)}>保存</button>}
        <button className="btn primary" disabled={saving}>{saving ? '保存中…' : canCheck ? '保存并检查' : '保存'}</button>
      </footer>
    </form>
  </Dialog>;
}

export function DesktopStatus({ running }: {running: number}) {
  const [configuring, setConfiguring] = useState(false);
  const [update, error] = useRead(api.onDesktopUpdate, async () => {
    const state = await api.desktopUpdateAction();
    if (state.openProxy) setConfiguring(true);
    return state;
  }, []);
  const [checkError, setCheckError] = useState('');
  async function check() {
    setCheckError('');
    try { await api.checkDesktopUpdate(); }
    catch (err) { setCheckError(explain(err)); }
  }
  return <footer className="side-foot">
    <span className="device-icon"><Monitor size={18} aria-hidden="true"/></span>
    <div>
      <strong title={update ? `Maestro v${update.version}` : undefined}>本机工作台</strong>
      <small>{running ? `${running} 个会话运行中` : '本地会话存储'}</small>
    </div>
    <Activity size={16} aria-hidden="true"/>
    <ErrorLine>{error || checkError}</ErrorLine>
    {update?.download && createPortal(<DownloadProgress download={update.download}/>, document.body)}
    {configuring && update && createPortal(<UpdateProxyDialog initial={update.proxy} canCheck={update.canCheck}
      close={() => setConfiguring(false)} check={check}/>, document.body)}
  </footer>;
}
