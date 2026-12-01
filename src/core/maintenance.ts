import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { serviceImage } from './serviceImage.ts';
import { readFile } from 'node:fs/promises';
import { hostExec } from './transport.ts';
import type { HostActivity } from './types.ts';

export interface Release {
  version: string;
  archive: string;
  imageDir?: string;
  inspector: string;
}
export async function maintenanceStatus(target: string, release: Release) {
  const data = await hostExec(target, 'exec python3 - inspect', await readFile(release.inspector));
  return JSON.parse(data) as {
    update: { phase?: string; version?: string; detail?: string };
    sessions: HostActivity[];
  };
}
interface ImageManifest {
  tag: string;
  platform: string;
  id: string;
  sha256: string;
}

async function prepareHostImage(target: string, release: Release) {
  const platform = (
    await hostExec(target, "docker version --format '{{.Server.Os}}/{{.Server.Arch}}'")
  ).trim();
  const image = serviceImage(release.version, platform);
  const file = release.imageDir && join(release.imageDir, image.filename);
  let manifest: ImageManifest | undefined;
  if (file) {
    const metadata = await readFile(file + '.json', 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (metadata !== undefined) {
      manifest = JSON.parse(metadata);
      if (
        manifest?.tag !== image.tag ||
        manifest.platform !== platform ||
        !/^sha256:[a-f0-9]{64}$/u.test(manifest.id) ||
        !/^[a-f0-9]{64}$/u.test(manifest.sha256)
      ) {
        throw new Error('服务镜像清单无效，请重新解压桌面包。');
      }
    }
  }
  let reference = image.tag;
  let local = (
    await hostExec(target, `docker image ls --no-trunc --filter reference='${image.tag}' --format '{{.ID}}'`)
  ).trim();
  if (manifest && file && local !== manifest.id) {
    const load = `set -eu
umask 077
file=$(mktemp)
trap 'rm -f "$file"' EXIT
cat > "$file"
printf '%s  %s\\n' '${manifest.sha256}' "$file" | sha256sum -c - >/dev/null
docker load --input "$file" >/dev/null`;
    await hostExec(target, load, createReadStream(file), 30 * 60 * 1000);
  } else if (!local) {
    reference = image.registryTag;
    const cached = await hostExec(
      target,
      `docker image ls --no-trunc --filter reference='${reference}' --format '{{.ID}}'`,
    );
    if (!cached.trim()) {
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
    local = (await hostExec(target, `docker image inspect --format '{{.Id}}' '${reference}'`)).trim();
  }
  const expected = manifest?.id ?? local;
  const details = (
    await hostExec(
      target,
      `docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.version"}}' '${reference}'`,
    )
  ).trim();
  if (
    !/^sha256:[a-f0-9]{64}$/u.test(expected) ||
    details !== [expected, platform, release.version].join(' ')
  ) {
    throw new Error('开发机上的服务镜像与发布包不匹配，请重新导入 ' + image.filename + '。');
  }
  return expected;
}

export async function scheduleUpdate(target: string, release: Release) {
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
