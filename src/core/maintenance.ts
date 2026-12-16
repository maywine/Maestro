import { createHash } from 'node:crypto';
import { serviceImage } from './serviceImage.ts';
import { readFile } from 'node:fs/promises';
import { hostExec } from './transport.ts';
import { quote } from './ssh.ts';
import { newerRelease } from './releaseVersion.ts';
import { localMac } from './types.ts';
import type { HostActivity } from './types.ts';
import { optionalHostRequest, type Connection } from './rpc.ts';
import type { Store } from './store.ts';

export interface ServiceUpdate { phase?: string; version?: string; detail?: string; retryAt?: number }
export interface Release {
  local?: { status(): Promise<ServiceUpdate>; schedule(): Promise<void> };
  packaged?: boolean;
  version: string;
  archive: string;
  inspector: string;
}
export async function maintenanceStatus(target: string, release?: Release): Promise<{update: ServiceUpdate; sessions: HostActivity[]}> {
  if (target === localMac) return {sessions: [], update: await release?.local?.status() ?? {}};
  if (!release) throw new Error('缺少安装包。');
  const data = await hostExec(target, 'exec python3 - inspect', await readFile(release.inspector));
  return JSON.parse(data);
}
async function prepareHostImage(target: string, release: Release) {
  const platform = (
    await hostExec(target, "docker version --format '{{.Server.Os}}/{{.Server.Arch}}'")
  ).trim();
  const image = serviceImage(release.version, platform);
  let reference = image.tag;
  let local = (
    await hostExec(target, `docker image ls --no-trunc --filter reference='${image.tag}' --format '{{.ID}}'`)
  ).trim();
  if (!local) {
    reference = image.registryTag;
    local = (await hostExec(
      target,
      `docker image ls --no-trunc --filter reference='${reference}' --format '{{.ID}}'`,
    )).trim();
    if (!local) {
      try {
        await hostExec(
          target,
          `docker pull --platform '${platform}' '${reference}' >/dev/null`,
          '',
          30 * 60 * 1000,
        );
      } catch (error) {
        throw new Error(
          '无法拉取 ' +
            reference +
            '。也可在开发机运行 docker load -i ' +
            image.filename +
            ' 后重试。' +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }
  const details = (
    await hostExec(
      target,
      `docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.version"}}' '${reference}'`,
    )
  ).trim();
  const [id] = details.split(' ');
  if (!/^sha256:[a-f0-9]{64}$/u.test(id) || (local && id !== local) ||
      details !== [id, platform, release.version].join(' ')) {
    throw new Error('开发机上的服务镜像与发布包不匹配，请重新导入 ' + image.filename + '。');
  }
  return id;
}

interface InstalledService { identity: string; version: string }

export async function scheduleUpdate(target: string, release: Release, existing?: InstalledService) {
  if (target === localMac) {
    if (!release.local) throw new Error('桌面端缺少本机服务。');
    return release.local.schedule();
  }
  const archive = await readFile(release.archive);
  const imageId = await prepareHostImage(target, release);
  const checksum = createHash('sha256').update(archive).digest('hex');
  const digest = createHash('sha256')
    .update(checksum + imageId)
    .digest('hex');
  const expected = existing ? ' ' + quote(existing.identity) + ' ' + quote(existing.version) : '';
  const script = `set -eu
umask 077
dir="$HOME/.local/share/maestro/releases"
mkdir -p "$dir"
cd "$dir"
temp=$(mktemp -d "./.install.XXXXXXXX")
trap 'rm -rf "$temp"' EXIT
cat > "$temp/package"
printf '%s  %s\\n' '${checksum}' "$temp/package" | sha256sum -c - >/dev/null
mkdir "$temp/src"
(umask 022; tar -xzf "$temp/package" -C "$temp/src")
if ! test -d '${digest}'; then mv -T "$temp/src" '${digest}' || test -d '${digest}'; fi
python3 '${digest}/scripts/maintenance.py' schedule '${digest}' '${release.version}' '${imageId}'${expected}`;
  await hostExec(target, script, archive, 120000);
}

interface PendingUpdate { retryAt: number; error?: string }

const updating = (update?: ServiceUpdate) => ['building', 'preparing', 'waiting', 'installing'].includes(update?.phase ?? '');

export function serviceUpdates(store: Store, release: Release) {
  const pending = new Map<string, PendingUpdate>();
  const checking = new Set<string>();
  const scheduling = new Map<string, Promise<void>>();
  if (release.packaged) {
    for (const target of store.pendingServiceUpdates(release.version)) pending.set(target, { retryAt: 0 });
  }

  function finish(target: string) {
    if (!pending.has(target)) return;
    store.finishServiceUpdateCheck(target, release.version);
    pending.delete(target);
  }

  function install(target: string, existing?: InstalledService) {
    const active = scheduling.get(target);
    if (active) return active;
    const work = scheduleUpdate(target, release, existing)
      .then(() => finish(target))
      .finally(() => scheduling.delete(target));
    scheduling.set(target, work);
    return work;
  }

  async function check(target: string, identity: string, rpc: Connection, task: PendingUpdate) {
    const version = await optionalHostRequest(rpc.request('version', {}, 15000, 'reject'));
    if (!pending.has(target)) return;
    if (!version || !newerRelease(release.version, version)) return finish(target);
    const known = store.db.prepare(`SELECT DISTINCT r.service FROM replicas r
      JOIN sessions s ON s.id=r.sessionId JOIN projects p ON p.id=s.projectId WHERE p.target=?`).all(target);
    if (known.length && !known.some(row => row.service === identity)) {
      throw new Error('开发机服务身份已变化，请核对 SSH 账号和服务数据卷。');
    }
    const { update } = await maintenanceStatus(target, release);
    if (!pending.has(target)) return;
    if (updating(update)) {
      if (update.version && newerRelease(release.version, update.version) === false) return finish(target);
      task.retryAt = Date.now() + 30000;
      return;
    }
    await install(target, { identity, version });
  }

  return {
    install,
    connected(target: string, identity: string, rpc: Connection) {
      const task = pending.get(target);
      if (!task || task.retryAt > Date.now() || checking.has(identity) || scheduling.has(target)) return;
      task.retryAt = Infinity;
      task.error = undefined;
      checking.add(identity);
      void check(target, identity, rpc, task).catch(error => {
        task.error = error instanceof Error ? error.message : String(error);
        task.retryAt = Date.now() + 60000;
      }).finally(() => checking.delete(identity));
    },
    status(target: string, remote?: ServiceUpdate): ServiceUpdate | undefined {
      if (updating(remote)) return remote;
      if (scheduling.has(target)) return { phase: 'preparing', version: release.version };
      const task = pending.get(target);
      if (task?.retryAt === Infinity) return { phase: 'checking', version: release.version };
      if (task?.error) return { phase: 'failed', version: release.version, detail: task.error, retryAt: task.retryAt };
      return remote;
    },
    close() { pending.clear(); },
  };
}
