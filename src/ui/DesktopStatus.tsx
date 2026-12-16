import { Monitor } from 'lucide-react';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { normalizeUpdateProxy, type UpdateProxy } from '../core/updateProxy.ts';
import { api, Dialog, ErrorLine, explain, useRead } from './shared.tsx';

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
  const [update, error] = useRead(refresh => api.onDesktopUpdate(open => {
    if (open) setConfiguring(true);
    refresh();
  }), api.desktopUpdateAction, []);
  const [checkError, setCheckError] = useState('');
  async function check() {
    setCheckError('');
    try { await api.checkDesktopUpdate(); }
    catch (err) { setCheckError(explain(err)); }
  }
  return <footer className="side-foot">
    <span className="device-icon"><Monitor size={18}/></span>
    <div><strong>本机工作台</strong>
      {update && <small>v{update.version}</small>}
      {running > 0 && <small>{running} 个会话运行中</small>}
    </div>
    <div className="update-actions">
      <button type="button" className="btn small" title={update?.title} disabled={!update?.enabled} onClick={check}>
        {update?.label || '检查更新'}
      </button>
      <button type="button" className="update-proxy" disabled={!update} onClick={() => setConfiguring(true)}
        aria-haspopup="dialog">更新代理</button>
    </div>
    <ErrorLine>{error || checkError}</ErrorLine>
    {configuring && update && createPortal(<UpdateProxyDialog initial={update.proxy} canCheck={update.canCheck}
      close={() => setConfiguring(false)} check={check}/>, document.body)}
  </footer>;
}
