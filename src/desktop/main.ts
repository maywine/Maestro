import type { Requests } from './api.ts';
import { workspaceMethods } from './api.ts';
import { app, BrowserWindow, ipcMain, Menu, nativeTheme, shell, session as electronSession } from 'electron';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Store } from '../core/store.ts';
import { Workspace } from '../core/workspace.ts';

app.setName('Maestro');
const page = new URL('../index.html', import.meta.url);
const appIcon = fileURLToPath(new URL('./assets/maestro.png', page));
let workspace: Workspace | undefined, store: Store, win: BrowserWindow | null, quitting = false;
let notifyTimer: NodeJS.Timeout | null;
let indexChanged = false;
const changedSessions = new Set<string>();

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
    workspace = new Workspace(store, undefined, {version: app.getVersion(), archive: fileURLToPath(new URL('./maestro-service.tar.gz',page)), inspector: fileURLToPath(new URL('./maintenance.py',page)),
      imageDir: app.isPackaged ? join(process.resourcesPath,'service-images') : join(app.getAppPath(),'release','service-images',app.getVersion())});
    for (const name of workspaceMethods) {
      handle(name, (...args) => Reflect.apply(workspace![name], workspace, args));
    }
    handle('history', (...args) => store.history(...args));
    handle('image', id => store.image(id));
    workspace.on('change', ({ index, sessionId }) => {
      indexChanged ||= !!index;
      if (sessionId) changedSessions.add(sessionId);
      notifyTimer ??= setTimeout(() => {
        if (win && !win.isDestroyed()) win.webContents.send('maestro:change', { index: indexChanged, sessions: [...changedSessions] });
        changedSessions.clear();
        indexChanged = false;
        notifyTimer = null;
      }, 50);
    });
    electronSession.defaultSession.setPermissionRequestHandler((_wc, _perm, done) => done(false));
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' as const }] : []), { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
    ]));
    openWindow();
    app.on('activate', () => { if (!win) openWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', event => {
    if (!workspace || quitting) return;
    event.preventDefault();
    if (workspace.shuttingDown) return;
    workspace.shuttingDown = true;
    workspace.shutdown().finally(() => {
      quitting = true;
      if (notifyTimer) clearTimeout(notifyTimer);
      store.close();
      app.quit();
    });
  });
}
