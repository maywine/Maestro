import {preview} from './preview.ts';
import { sessionTerminals } from './terminal.ts';
import type { Requests, RequestTarget } from './api.ts';
import { workspaceMethods } from './api.ts';
import { app, BrowserWindow, dialog, ipcMain, Menu, Notification, nativeTheme, shell, session as electronSession } from 'electron';
import { fileURLToPath } from 'node:url';
import { hostLabel, localMac } from '../core/types.ts';
import { connectService } from '../core/transport.ts';
import { desktopUpdates } from './desktopUpdate.ts';
import { macService } from './macService.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../core/store.ts';
import { Workspace } from '../core/workspace.ts';

app.setName('Maestro');
const page = new URL('../index.html', import.meta.url);
const appIcon = fileURLToPath(new URL('./assets/maestro.png', page));
let workspace: Workspace | undefined, store: Store, win: BrowserWindow | null, quitting = false;
let terminals: ReturnType<typeof sessionTerminals>;
let updates: ReturnType<typeof desktopUpdates> | undefined;
let notifyTimer: NodeJS.Timeout | null;
let indexChanged = false;
const changedSessions = new Set<string>();

let openRequest: RequestTarget | null = null;
const attention = new Map<string, Notification | null>();

function refreshNotifications() {
  if (!workspace || !Notification.isSupported()) return;
  const index = workspace.index();
  const sessions = new Map(index.sessions.map(session => [session.id,session]));
  const pending = new Set<string>();
  for (const item of index.inbox) {
    if (!item.anchor.startsWith('request-') && !item.anchor.startsWith('question-') && !item.anchor.startsWith('fix-')) continue;
    const session = sessions.get(item.sessionId);
    const projectId=session?.projectId??item.projectId;
    if (!projectId) continue;
    const key = JSON.stringify([session?.id??projectId, item.anchor.startsWith('request-') ? session?.turn : '', item.anchor]);
    pending.add(key);
    if (attention.has(key) || session?.offline) continue;
    attention.set(key,null);
    if (win?.isFocused()) continue;
    const project = index.projects.find(p => p.id === projectId);
    const note = new Notification({title: (project?.name || 'Maestro') + (session?' · '+session.title:''), body: item.title});
    attention.set(key,note);
    note.on('click', () => {
      openRequest = {projectId,sessionId:item.sessionId,anchor:item.anchor};
      showWindow();
      win?.webContents.send('maestro:request-ready');
    });
    note.show();
  }
  for (const [key,note] of attention) if (!pending.has(key)) {
    note?.close();
    attention.delete(key);
  }
}

function showWindow() {
  if (!win) return openWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function openWindow() {
  win = new BrowserWindow({
    title: 'Maestro', icon: appIcon, width: 1280, height: 850, minWidth: 720, minHeight: 520,
    backgroundColor: '#20232e', show: false, autoHideMenuBar: true,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('did-start-loading', terminals.unmount);
  win.webContents.on('render-process-gone', terminals.unmount);
  win.on('close', terminals.unmount);
  win.once('ready-to-show', () => win?.show());
  win.on('closed', () => { win = null; });
  win.loadFile(fileURLToPath(page));
}

function handle<K extends keyof Requests>(method: K, fn: (...args: Parameters<Requests[K]>) => unknown) {
  ipcMain.handle('maestro:' + method, (event, ...args: Parameters<Requests[K]>) => {
    if (!win || event.sender !== win.webContents || event.senderFrame?.url !== page.href) {
      throw new Error('未知的窗口来源。');
    }
    return fn(...args);
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win?.isMinimized()) win.restore(); win?.show(); win?.focus(); });
  app.whenReady().then(() => {
    nativeTheme.themeSource = 'dark';
    if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(appIcon);
    store = new Store(join(app.getPath('userData'), 'maestro.sqlite'));
    const resources = app.isPackaged ? join(process.resourcesPath, 'mac-service') : fileURLToPath(new URL('./mac-service/', page));
    const local = process.platform === 'darwin' ? macService(resources, join(app.getPath('userData'), 'local-service'), process.execPath) : undefined;
    workspace = new Workspace(store, project => project.target === localMac && local
      ? local.connect()
      : connectService(project), {
      local, version: app.getVersion(), packaged: app.isPackaged,
      archive: fileURLToPath(new URL('./maestro-service.tar.gz', page)),
      inspector: fileURLToPath(new URL('./maintenance.py', page)),
    });
    if (process.platform === 'win32' && app.isPackaged) {
      const appId = 'dev.maestro.workspace';
      app.setAppUserModelId(appId);
      app.setToastActivatorCLSID('{DED3EF43-C42F-4308-BA5E-4E37FF1C33AA}');
      const shortcut = join(app.getPath('appData'),'Microsoft','Windows','Start Menu','Programs','Maestro.lnk');
      try {
        const current = existsSync(shortcut) ? shell.readShortcutLink(shortcut) : null;
        if (!current || (current.appUserModelId === appId && (current.target !== process.execPath ||
          current.toastActivatorClsid?.toLowerCase() !== app.toastActivatorCLSID.toLowerCase()))) {
          shell.writeShortcutLink(shortcut, current ? 'update' : 'create', {target:process.execPath, appUserModelId:appId, toastActivatorClsid:app.toastActivatorCLSID});
        }
      } catch (error) { console.error('无法注册桌面通知。',error); }
    }
    ipcMain.handle('maestro:open-request', event => {
      if (!win || event.sender !== win.webContents || event.senderFrame?.url !== page.href) return null;
      const target = openRequest;
      openRequest = null;
      return target;
    });
    for (const name of workspaceMethods) {
      handle(name, (...args) => Reflect.apply(workspace![name], workspace, args));
    }
    handle('history', (...args) => store.history(...args));
    handle('searchHistory', (...args) => store.searchHistory(...args));
    handle('historyPage', (...args) => store.historyPage(...args));
    handle('promptBefore', (...args) => store.promptBefore(...args));
    handle('quoteSources', (...args) => store.quoteSources(...args));
    handle('uploadFiles', async id => {
      const project = store.effectiveProject(id);
      const selection = await dialog.showOpenDialog(win!, {
        title: '上传文件到 ' + hostLabel(project.target) + ' · ' + project.cwd,
        buttonLabel: '上传文件', properties: ['openFile', 'multiSelections'],
      });
      if (selection.canceled) return { paths: [], errors: [] };
      return workspace!.uploadFiles(id, selection.filePaths);
    });
    handle('preview',address=>preview(win!,address));
    terminals = sessionTerminals(store, () => win, id => {
      if (!store.hasSession(id)) return;
      openRequest = { projectId: store.session(id).projectId, sessionId: id, anchor: '' };
      showWindow();
      win?.webContents.send('maestro:request-ready');
    });
    handle('terminalMode', terminals.mode);
    handle('toggleTerminal', terminals.toggle);
    handle('positionTerminal', terminals.position);
    handle('image', id => store.image(id));
    workspace.on('change', ({ index, sessionId }) => {
      indexChanged ||= !!index;
      if (sessionId) changedSessions.add(sessionId);
      notifyTimer ??= setTimeout(() => {
        if (win && !win.isDestroyed()) win.webContents.send('maestro:change', { index: indexChanged, sessions: [...changedSessions] });
        if (indexChanged) {
          terminals.prune();
          refreshNotifications();
        }
        changedSessions.clear();
        indexChanged = false;
        notifyTimer = null;
      }, 50);
    });
    electronSession.defaultSession.setPermissionRequestHandler((contents, permission, respond, details) => {
      respond(permission === 'clipboard-sanitized-write' && contents === win?.webContents &&
        details.isMainFrame && details.requestingUrl === page.href);
    });
    const menu = Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []), { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
      { label: '帮助', submenu: [
        { id: 'desktop-update', label: '检查更新…', click: () => void updates?.check() },
        { id: 'desktop-update-proxy', label: '更新代理…', click: () => updates?.configureProxy() },
      ] },
    ]);
    updates = desktopUpdates(menu.getMenuItemById('desktop-update')!, () => win, store, showWindow);
    handle('desktopUpdateAction', updates.action);
    handle('checkDesktopUpdate', updates.check);
    handle('saveDesktopUpdateProxy', updates.saveProxy);
    Menu.setApplicationMenu(menu);
    openWindow();
    win?.once('ready-to-show', () => { void updates?.start().catch(console.error); });
    app.on('activate', () => { if (!win) openWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', event => {
    if (!workspace || quitting) return;
    event.preventDefault();
    if (workspace.shuttingDown) return;
    workspace.shuttingDown = true;
    terminals.dispose();
    Promise.allSettled([workspace.shutdown(), updates?.close()]).then(() => {
      quitting = true;
      if (notifyTimer) clearTimeout(notifyTimer);
      store.close();
      app.quit();
    });
  });
}
