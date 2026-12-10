import { createHash } from 'node:crypto';
import { serviceImage } from './serviceImage.ts';
import { readFile } from 'node:fs/promises';
import { hostExec } from './transport.ts';
import { localMac } from './types.ts';
import type { HostActivity } from './types.ts';

export interface ServiceUpdate { phase?: string; version?: string; detail?: string }
export interface Release {
  local?: { status(): Promise<ServiceUpdate>; schedule(): Promise<void> };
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

export async function scheduleUpdate(target: string, release: Release) {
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
python3 '${digest}/scripts/maintenance.py' schedule '${digest}' '${release.version}' '${imageId}'`;
  await hostExec(target, script, archive, 120000);
}
