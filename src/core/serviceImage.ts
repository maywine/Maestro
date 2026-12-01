export const serviceArchitectures = ['amd64', 'arm64'] as const;

export function serviceImage(version: string, platform: string) {
  if (!/^[0-9A-Za-z_][0-9A-Za-z._-]{0,109}$/u.test(version)) throw new Error('服务镜像版本无效。');
  const arch = serviceArchitectures.find((value) => platform === 'linux/' + value);
  if (!arch) throw new Error('此 Docker 引擎的平台为 ' + platform + '。请选择 Linux amd64 或 arm64 开发机。');
  const filename = 'Maestro-service-' + version + '-linux-' + arch + '.tar.gz';
  return {
    registryTag: 'ghcr.io/maywine/maestro:' + version,
    tag: 'maestro-service:' + version + '-' + arch,
    filename,
    platform,
  };
}
