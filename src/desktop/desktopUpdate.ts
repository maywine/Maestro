import { app, dialog, session } from 'electron';
import type { BrowserWindow, MenuItem, MessageBoxOptions, Session } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as files } from 'original-fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { DesktopDownload, DesktopUpdateAction } from './api.ts';
import type { Store } from '../core/store.ts';
import type { UpdateProxy } from '../core/updateProxy.ts';
import { desktopTarget, latestRelease, saveDesktopArchive, selectDesktopRelease } from './desktopRelease.ts';

const execute = promisify(execFile);
type Release = NonNullable<ReturnType<typeof selectDesktopRelease>>;

async function updateSession(proxy: UpdateProxy) {
  if (proxy.mode === 'system') return session.defaultSession;
  const client = session.fromPartition('desktop-update', { cache: false });
  await client.setProxy(proxy.mode === 'manual' ? { mode: 'fixed_servers', proxyRules: proxy.address } : { mode: 'direct' });
  await client.closeAllConnections();
  return client;
}

export function desktopUpdates(menu: MenuItem, window: () => BrowserWindow | null, store: Store, showWindow: () => void) {
  const target = desktopTarget(process.platform, process.arch);
  const mac = process.platform === 'darwin';
  const destination = mac ? resolve(dirname(process.execPath), '../..') : dirname(process.execPath);
  const data = join(app.getPath('userData'), 'desktop-update');
  const report = join(data, 'error.txt');
  const lifetime = new AbortController();
  let prepared: { stage: string; release: Release } | undefined;
  let installing = false;
  let preparation: Promise<string> | undefined;
  const supported = app.isPackaged && !!target;
  const checkLabel = menu.label;
  menu.enabled = supported;
  let proxy = store.desktopUpdateProxy();
  let openProxy = false;
  let progress: DesktopDownload | undefined;

  function notify() {
    const contents = window()?.webContents;
    if (contents && !contents.isDestroyed()) contents.send('maestro:desktop-update');
  }

  function configureProxy() {
    openProxy = true;
    showWindow();
    notify();
  }

  function action(): DesktopUpdateAction {
    const state = { version: app.getVersion(), proxy, openProxy, canCheck: menu.enabled && !prepared, download: progress };
    openProxy = false;
    return state;
  }

  function saveProxy(input: UpdateProxy) {
    proxy = store.saveDesktopUpdateProxy(input);
    notify();
  }

  function setAction(label: string, enabled = false, download?: DesktopDownload) {
    menu.label = label;
    menu.enabled = enabled;
    progress = download;
    notify();
  }

  function ask(options: MessageBoxOptions) {
    const parent = window();
    const box = { ...options, title: 'Maestro 客户端更新', signal: lifetime.signal };
    return parent ? dialog.showMessageBox(parent, box) : dialog.showMessageBox(box);
  }

  async function prepare(release: Release, client: Session) {
    const download = { version: release.version, total: release.size, received: 0 };
    setAction('正在连接下载服务器…', false, download);
    const parent = mac ? dirname(destination) : destination;
    const stage = await files.mkdtemp(join(parent, '.maestro-update-')).catch(() => {
      throw new Error('无法写入安装目录。请将 Maestro 移到有写入权限的目录后重试。');
    });
    try {
      const archive = join(stage, 'desktop.zip');
      const unpacked = join(stage, 'unpacked');
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15 * 60_000)]);
      const response = await client.fetch(release.url, { signal, credentials: 'omit' });
      let lastPercent = -1, nextRefresh = 0;
      await saveDesktopArchive(response, release, archive, (fraction, received) => {
        if (received === release.size) {
          setAction('正在准备安装…', false, { ...download, received });
          window()?.setProgressBar(2);
          return;
        }
        const now = performance.now();
        const percent = Math.floor(received * 100 / release.size);
        if (percent === lastPercent && now < nextRefresh) return;
        lastPercent = percent;
        nextRefresh = now + 250;
        setAction('正在下载客户端更新 ' + percent + '%', false, { ...download, received });
        window()?.setProgressBar(fraction);
      });
      await files.mkdir(unpacked);
      const command = mac ? '/usr/bin/ditto' : join(process.env.SystemRoot!, 'System32', 'tar.exe');
      const args = mac ? ['-x', '-k', archive, unpacked] : ['-xf', archive, '-C', unpacked];
      await execute(command, args, { signal, windowsHide: true });
      const bundle = join(unpacked, 'Maestro.app');
      const resources = mac ? join(bundle, 'Contents', 'Resources') : join(unpacked, 'resources');
      const executable = mac ? join(bundle, 'Contents', 'MacOS', 'Maestro') : join(unpacked, 'Maestro.exe');
      const manifest = join(resources, 'app.asar', 'package.json');
      const { stdout } = await execute(process.execPath, ['-p', 'require("node:fs").readFileSync(process.argv[1], "utf8")', manifest], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, signal, windowsHide: true,
      });
      const meta = JSON.parse(stdout);
      if (meta.name !== 'maestro-workspace' || meta.version !== release.version || !(await files.stat(executable)).isFile()) {
        throw new Error('解压后的客户端与所选版本不符。');
      }
      if (mac) await execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle], { signal });
      await files.rm(archive);
      return stage;
    } catch (error) {
      await files.rm(stage, { recursive: true, force: true });
      throw error;
    } finally {
      window()?.setProgressBar(-1);
    }
  }

  async function check(manual: boolean) {
    if (!menu.enabled || lifetime.signal.aborted || !target) return;
    try {
      if (!prepared) {
        setAction('正在检查更新…');
        const client = await updateSession(proxy);
        const response = await client.fetch(latestRelease, {
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(20_000)]),
          credentials: 'omit', cache: 'no-store', headers: { Accept: 'application/vnd.github+json' },
        });
        if (!response.ok) throw new Error('读取 GitHub 发布信息失败（HTTP ' + response.status + '）。');
        const release = selectDesktopRelease(await response.json(), app.getVersion(), target);
        if (!release) {
          if (manual) await ask({ message: '当前已是最新稳定版或更高版本。', detail: '当前版本 ' + app.getVersion() });
          return;
        }
        if (lifetime.signal.aborted || (!manual && !window())) return;
        const download = await ask({
          message: '发现 Maestro ' + release.version, detail: '当前版本 ' + app.getVersion() + '。下载大小约 ' + Math.ceil(release.size / 1048576) + ' MiB。',
          buttons: ['下载更新', '稍后'], cancelId: 1,
        });
        if (download.response !== 0 || lifetime.signal.aborted) return;
        preparation = prepare(release, client);
        prepared = { release, stage: await preparation };
      }
      if (lifetime.signal.aborted || (!manual && !window())) return;
      setAction('重启并安装 Maestro ' + prepared.release.version + '…');
      const restart = await ask({
        message: 'Maestro ' + prepared.release.version + ' 已准备好安装。',
        detail: '安装完成后，Maestro 会重新打开，并为已连接的旧版服务安排升级。服务将在会话和队列全部空闲后切换版本。',
        buttons: ['重启并安装', '稍后'], cancelId: 1, defaultId: 1,
      });
      if (restart.response !== 0 || lifetime.signal.aborted) return;
      const source = join(process.resourcesPath, mac ? 'desktop-updater' : 'desktop-updater.exe');
      const helper = join(data, basename(source));
      await files.mkdir(data, { recursive: true, mode: 0o700 });
      await files.copyFile(source, helper);
      await files.chmod(helper, 0o700);
      lifetime.signal.throwIfAborted();
      const child = spawn(helper, [prepared.stage, destination, report], {
        cwd: data, detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
      });
      await once(child, 'spawn');
      child.unref();
      if (lifetime.signal.aborted) {
        child.stdin.end();
        return;
      }
      child.stdin.write('install');
      app.once('will-quit', () => {
        app.releaseSingleInstanceLock();
        child.stdin.end();
      });
      installing = true;
      app.quit();
    } catch (error) {
      if (!lifetime.signal.aborted && (manual || preparation || prepared)) {
        if (progress) setAction('客户端更新失败');
        const detail = error instanceof Error ? error.message : String(error);
        if (!prepared && /net::ERR_|timeout|timed out|fetch failed|network|HTTP \d{3}/i.test(detail)) {
          const response = await ask({
            type: 'error', message: preparation ? '下载客户端更新失败' : '检查客户端更新失败',
            detail: '无法从 GitHub 获取更新。请检查网络连接或设置更新代理。\n' + detail,
            buttons: ['设置代理…', '关闭'], cancelId: 1,
          });
          if (response.response === 0 && !lifetime.signal.aborted) configureProxy();
        } else {
          await ask({ type: 'error', message: '客户端更新失败', detail });
        }
      }
    } finally {
      preparation = undefined;
      if (!installing && !lifetime.signal.aborted) {
        setAction(prepared ? '重启并安装 Maestro ' + prepared.release.version + '…' : checkLabel, true);
      }
    }
  }

  async function start() {
    if (!supported) return;
    const previous = await files.readFile(report, 'utf8').catch(() => '');
    if (previous && !lifetime.signal.aborted) {
      await ask({ type: 'error', message: '上次客户端安装失败。', detail: previous });
      await files.rm(report, { force: true });
      return;
    }
    await check(false);
  }

  async function close() {
    lifetime.abort();
    if (installing) return;
    const stage = prepared?.stage ?? await preparation?.catch(() => undefined);
    if (stage) await files.rm(stage, { recursive: true, force: true });
  }

  return { action, check: () => check(true), configureProxy, saveProxy, start, close };
}
