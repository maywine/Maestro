import type { DirectoryListing } from '../core/types.ts';
import { hostLabel, localMac } from '../core/types.ts';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, Check, ChevronRight, Folder, FolderPlus, Home, LoaderCircle, Server } from 'lucide-react';
import { api, Dialog, ErrorLine, explain } from './shared.tsx';

function NewFolderDialog({ target, parent, choose, close }: {
  target: string; parent: string; choose: (cwd: string) => void; close: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    if (!creating) input.current?.focus();
  }, [creating]);

  async function create() {
    if (creating || !name.trim()) return;
    setCreating(true);
    setError('');
    try {
      const path = await api.createDirectory({ target, parent, name });
      choose(path);
    } catch (cause) {
      setError(explain(cause));
      setCreating(false);
    }
  }

  return <Dialog title="新建文件夹" close={() => { if (!creating) close(); }}>
    <form onSubmit={event => { event.preventDefault(); void create(); }}>
      <div className="remote-path new-folder-path">
        <Server size={16} aria-hidden="true"/><code>{hostLabel(target)}</code>
        <Folder size={16} aria-hidden="true"/><code>{parent}</code>
      </div>
      <label>文件夹名称
        <input ref={input} required disabled={creating} value={name} autoComplete="off" spellCheck={false}
          aria-describedby={error ? 'new-folder-error' : undefined} aria-invalid={!!error}
          onChange={event => { setName(event.target.value); setError(''); }}/>
      </label>
      {error && <div id="new-folder-error"><ErrorLine>{error}</ErrorLine></div>}
      <footer className="form-actions end">
        <button type="button" className="btn" disabled={creating} onClick={close}>取消</button>
        <button className="btn primary" disabled={creating || !name.trim()}>{creating ? '正在创建…' : '创建并选择'}</button>
      </footer>
    </form>
  </Dialog>;
}

export function DirectoryPicker({ target, initialPath, choose, cancel }: {target: string; initialPath: string; choose: (cwd: string) => void; cancel: () => void}) {
  const [request, setRequest] = useState({ path: initialPath });
  const [location, setLocation] = useState(initialPath);
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [newFolder, setNewFolder] = useState(false);
  const canChoose = !busy && !error && location === listing?.path;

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

  return <><form className="project-form directory-picker" onSubmit={e => { e.preventDefault(); open(location); }}>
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
        <button type="button" className="btn small new-folder" disabled={!canChoose} aria-haspopup="dialog"
          onClick={() => setNewFolder(true)}><FolderPlus aria-hidden="true"/>新建文件夹</button>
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
      <button className="btn primary" type="button" disabled={!canChoose} onClick={() => listing && choose(listing.path)}><Check/>选择此目录</button>
    </footer>
  </form>
  {newFolder && listing && <NewFolderDialog target={target} parent={listing.path} choose={choose} close={() => setNewFolder(false)}/>}
  </>;
}
