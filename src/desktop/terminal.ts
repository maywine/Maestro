import { BaseWindow, WebContentsView } from 'electron';
import type { BrowserWindow, WebContents } from 'electron';
import { fileURLToPath } from 'node:url';
import { openPty } from '../core/pty.ts';
import { maxTerminals } from '../core/terminalLayout.ts';
import type { TerminalMode, TerminalBounds } from '../core/terminalLayout.ts';
import type { Project } from '../core/types.ts';
import type { Store } from '../core/store.ts';

const page = new URL('../terminal.html', import.meta.url);

class TerminalProcesses {
  private children = new Map<number, { proc: ReturnType<typeof openPty>; pending: number }>();

  private close(id: number) {
    const child = this.children.get(id);
    if (!child) return;
    this.children.delete(id);
    child.proc.stdout.resume();
    child.proc.stderr.resume();
    child.proc.stdin.end();
  }

  handle(web: WebContents, project: Project, id: number, action: string, value: unknown) {
    if (!Number.isSafeInteger(id) || id < 1) return;
    const child = this.children.get(id);
    if (action === 'start' && !child && this.children.size < maxTerminals) {
      const proc = openPty(project);
      const stream = { proc, pending: 0 };
      this.children.set(id, stream);
      const output = (text: string) => {
        if (this.children.get(id) !== stream || web.isDestroyed()) return;
        web.send('pty-output', id, text);
        if (++stream.pending >= 24) {
          proc.stdout.pause();
          proc.stderr.pause();
        }
      };
      proc.stdin.on('error', () => proc.kill());
      proc.on('error', err => output(err.message));
      for (const pipe of [proc.stdout, proc.stderr]) pipe.setEncoding('utf8').on('data', output);
      proc.once('close', () => {
        if (this.children.get(id) !== stream) return;
        this.children.delete(id);
        if (!web.isDestroyed()) web.send('pty-exit', id);
      });
      return;
    }
    if (!child) return;
    if (action === 'close') return this.close(id);
    if (action === 'read' && child.pending > 0) {
      if (--child.pending === 8) {
        child.proc.stdout.resume();
        child.proc.stderr.resume();
      }
      return;
    }
    if (action === 'input' && typeof value === 'string' && value.length <= 65536 ||
      action === 'resize' && Array.isArray(value) && value.length === 2 &&
      value.every(n => Number.isInteger(n) && n > 0 && n < 65536)) {
      child.proc.stdin.write(JSON.stringify(value) + '\n');
    }
  }

  dispose() {
    for (const id of this.children.keys()) this.close(id);
  }
}

interface TerminalPanel {
  view: WebContentsView;
  project: Project;
  processes: TerminalProcesses;
  mode: Exclude<TerminalMode, 'closed'>;
  floating?: BaseWindow;
  owner?: BaseWindow;
  focus: boolean;
}

export function sessionTerminals(store: Store, main: () => BrowserWindow | null, visit: (id: string) => void) {
  const panels = new Map<string, TerminalPanel>();

  function notify(id: string, error = '') {
    const win = main();
    if (win && !win.isDestroyed()) win.webContents.send('maestro:terminal-change', id, error);
  }

  function detach(panel: TerminalPanel) {
    if (panel.owner && !panel.owner.isDestroyed()) panel.owner.contentView.removeChildView(panel.view);
    panel.owner = undefined;
  }

  function attach(panel: TerminalPanel, owner: BaseWindow, bounds: TerminalBounds) {
    if (panel.owner !== owner) {
      detach(panel);
      owner.contentView.addChildView(panel.view);
      panel.owner = owner;
    }
    panel.view.setBounds(bounds);
    if (panel.focus) {
      panel.view.webContents.focus();
      panel.focus = false;
    }
  }

  function dispose(id: string, error = '') {
    const panel = panels.get(id);
    if (!panel) return;
    panels.delete(id);
    detach(panel);
    panel.processes.dispose();
    if (panel.floating && !panel.floating.isDestroyed()) panel.floating.destroy();
    if (!panel.view.webContents.isDestroyed()) panel.view.webContents.close();
    notify(id, error);
  }

  function dock(id: string, panel: TerminalPanel, navigate: boolean) {
    detach(panel);
    const previous = panel.floating;
    panel.floating = undefined;
    panel.mode = 'docked';
    panel.focus = true;
    if (previous && !previous.isDestroyed()) previous.destroy();
    panel.view.webContents.send('pty-location', false, panel.project.cwd);
    if (navigate) visit(id);
    notify(id);
  }

  function popOut(id: string, panel: TerminalPanel) {
    if (panel.floating) return;
    const win = new BaseWindow({
      width: 960, height: 640, minWidth: 460, minHeight: 320, autoHideMenuBar: true,
      title: '终端 · ' + panel.project.cwd, backgroundColor: '#191c27', show: false,
    });
    panel.mode = 'window';
    panel.floating = win;
    panel.focus = true;
    function resize() {
      const { width, height } = win.getContentBounds();
      attach(panel, win, { x: 0, y: 0, width, height });
    }
    win.on('resize', resize);
    win.on('closed', () => {
      if (panels.get(id) === panel && panel.floating === win) dock(id, panel, true);
    });
    resize();
    panel.view.webContents.send('pty-location', true, panel.project.cwd);
    win.show();
    notify(id);
  }

  function hide(id: string, panel: TerminalPanel) {
    detach(panel);
    panel.mode = 'hidden';
    main()?.webContents.focus();
    notify(id);
  }

  function create(id: string) {
    if (store.tree(id)?.status === 'cleaned') throw new Error('工作树已清理。');
    const project = store.effectiveProject(id);
    const view = new WebContentsView({ webPreferences: {
      preload: fileURLToPath(new URL('./terminal-preload.cjs', import.meta.url)),
      sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    } });
    view.setBackgroundColor('#191c27');
    const panel: TerminalPanel = { view, project, processes: new TerminalProcesses(), mode: 'docked', focus: true };
    panels.set(id, panel);
    const web = view.webContents;
    web.setWindowOpenHandler(() => ({ action: 'deny' }));
    web.on('will-navigate', event => event.preventDefault());
    web.on('did-start-loading', () => panel.processes.dispose());
    web.on('render-process-gone', () => dispose(id, '终端窗口异常退出，请重新打开。'));
    web.ipc.on('pty', (event, pane: number, action: string, value: unknown) => {
      if (event.senderFrame !== web.mainFrame || event.senderFrame.url !== page.href || panels.get(id) !== panel) return;
      if (action === 'ready') return web.send('pty-location', !!panel.floating, project.cwd);
      if (action === 'dispose') return dispose(id);
      if (action === 'float') return popOut(id, panel);
      if (action === 'dock' && panel.floating) return dock(id, panel, true);
      if (action === 'hide' && !panel.floating) return hide(id, panel);
      panel.processes.handle(web, project, pane, action, value);
    });
    void web.loadFile(fileURLToPath(page)).catch(error => {
      if (panels.get(id) === panel) dispose(id, error.message);
    });
    notify(id);
  }

  return {
    mode: (id: string): TerminalMode => panels.get(id)?.mode ?? 'closed',
    toggle(id: string) {
      const panel = panels.get(id);
      if (!panel) create(id);
      else if (panel.mode === 'docked') hide(id, panel);
      else dock(id, panel, false);
    },
    position(id: string, rect: TerminalBounds | null) {
      const panel = panels.get(id), win = main();
      if (!panel || panel.mode !== 'docked' || !win) return;
      if (!rect || rect.width <= 0 || rect.height <= 0) return detach(panel);
      const scale = win.webContents.getZoomFactor();
      const { width, height } = win.getContentBounds();
      const x = Math.max(0, Math.round(rect.x * scale)), y = Math.max(0, Math.round(rect.y * scale));
      const w = Math.min(width, Math.round((rect.x + rect.width) * scale)) - x;
      const h = Math.min(height, Math.round((rect.y + rect.height) * scale)) - y;
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return detach(panel);
      attach(panel, win, { x, y, width: w, height: h });
    },
    unmount() {
      for (const panel of panels.values()) if (!panel.floating) detach(panel);
    },
    prune() {
      for (const [id, panel] of panels) {
        if (!store.hasSession(id) || store.tree(id)?.status === 'cleaned') {
          dispose(id);
          continue;
        }
        const project = store.effectiveProject(id);
        if (project.cwd !== panel.project.cwd || project.target !== panel.project.target) dispose(id);
      }
    },
    dispose() {
      for (const id of panels.keys()) dispose(id);
    },
  };
}
