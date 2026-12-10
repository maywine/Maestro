import type { DirectoryListing } from '../core/types.ts';
import { hostLabel, localMac } from '../core/types.ts';
import { useEffect, useState } from 'react';
import { ArrowUp, Check, ChevronRight, Folder, Home, LoaderCircle, Server } from 'lucide-react';
import { api, ErrorLine, explain } from './shared.tsx';

export function DirectoryPicker({ target, initialPath, choose, cancel }: {target: string; initialPath: string; choose: (cwd: string) => void; cancel: () => void}) {
  const [request, setRequest] = useState({ path: initialPath });
  const [location, setLocation] = useState(initialPath);
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    api.listDirectories({ target, path: request.path }).then(page => {
      if (current) { setListing(page); setLocation(page.path); }
    }).catch(e => {
      if (current) setError(`无法打开「${request.path || '主目录'}」。${explain(e)}`);
    }).finally(() => {
      if (current) setBusy(false);
    });
    return () => { current = false; };
  }, [target, request]);

  function open(path: string) {
    setLocation(path); setError(''); setBusy(true); setRequest({ path });
  }

  return <form className="project-form directory-picker" onSubmit={e => { e.preventDefault(); open(location); }}>
    <div className="remote-path"><Server size={16}/><code>{hostLabel(target)}</code></div>
    {(listing || !busy) && <fieldset disabled={busy}>
      <label htmlFor="remote-directory-path">目录路径</label>
      <div className="directory-location">
        <input id="remote-directory-path" className="mono" autoFocus spellCheck={false} placeholder="/srv/projects" value={location} onChange={e => setLocation(e.target.value)}/>
        <button type="submit" className="btn small">前往</button>
      </div>
      <div className="directory-nav">
        <button type="button" className="btn small" onClick={() => open('')}><Home/>主目录</button>
        <button type="button" className="btn small" disabled={!!error || !listing || listing.path === listing.parent} onClick={() => listing && open(listing.parent)}><ArrowUp/>上一级</button>
      </div>
      {listing && !error && !busy && <div className="directory-list" aria-label="子目录">
        {listing.directories.map(name => <button type="button" key={name} className="directory-row"
          onClick={() => open((listing.path === '/' ? '/' : listing.path + '/') + name)}>
          <Folder size={16}/><span>{name}</span><ChevronRight size={15}/>
        </button>)}
        {!listing.directories.length && <p>当前目录没有子目录。</p>}
      </div>}
    </fieldset>}
    {busy && <div className="field-note" role="status"><LoaderCircle className="spin" size={16}/>{listing ? '正在读取目录…' : target === localMac ? '正在读取本机目录…' : '正在连接开发机并读取目录…'}</div>}
    <ErrorLine>{error}</ErrorLine>
    {error && <div className="directory-nav">
      <button type="button" className="btn small" onClick={() => open(request.path)}>重试</button>
      {listing && <button type="button" className="btn small" onClick={() => open(listing.path)}>返回 {listing.path}</button>}
    </div>}
    <footer className="form-actions">
      <button className="btn subtle" type="button" onClick={cancel}>返回</button>
      <button className="btn primary" type="button" disabled={busy || !!error || !listing || location !== listing.path} onClick={() => listing && choose(listing.path)}><Check/>选择此目录</button>
    </footer>
  </form>;
}
