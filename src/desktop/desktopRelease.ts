import { createHash } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { newerRelease } from '../core/releaseVersion.ts';

const repository = 'maywine/Maestro';
export const latestRelease = 'https://api.github.com/repos/' + repository + '/releases/latest';

export function desktopTarget(platform: NodeJS.Platform, architecture: string) {
  if (platform === 'win32' && architecture === 'x64') return 'win-x64';
  if (platform === 'darwin' && architecture === 'arm64') return 'mac-arm64';
  return null;
}

interface GithubRelease {
  draft: boolean;
  prerelease: boolean;
  tag_name: string;
  assets: { name: string; size: number; digest: string }[];
}

export function selectDesktopRelease(release: GithubRelease, installed: string, target: string) {
  if (release.draft || release.prerelease) return null;
  const version = release.tag_name.replace(/^v/u, '');
  const newer = newerRelease(version, installed);
  if (newer === undefined || release.tag_name !== 'v' + version) throw new Error('无法识别客户端版本号。');
  if (!newer) return null;
  const name = 'Maestro-' + version + '-' + target + '.zip';
  const asset = release.assets.find(item => item.name === name);
  if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0 || !/^sha256:[a-f0-9]{64}$/u.test(asset.digest)) {
    throw new Error('此版本缺少可校验的 ' + target + ' 桌面包。');
  }
  return { version, size: asset.size, digest: asset.digest, url: 'https://github.com/' + repository + '/releases/download/v' + version + '/' + name };
}

export async function saveDesktopArchive(response: Response, release: { size: number; digest: string }, file: string, progress: (fraction: number, received: number) => void) {
  if (!response.ok || !response.body) throw new Error('下载桌面包失败（HTTP ' + response.status + '）。');
  const output = await open(file, 'wx', 0o600);
  const reader = response.body.getReader();
  const hash = createHash('sha256');
  let received = 0;
  try {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (received > release.size) throw new Error('桌面包大小与发布记录不符。');
        await output.writeFile(value);
        hash.update(value);
        if (received < release.size) progress(received / release.size, received);
      }
      if (received !== release.size || 'sha256:' + hash.digest('hex') !== release.digest) {
        throw new Error('桌面包校验失败，请重新下载。');
      }
      progress(1, received);
    } finally {
      await output.close();
      await reader.cancel().catch(() => {});
    }
  } catch (error) {
    await rm(file, { force: true });
    throw error;
  }
}
