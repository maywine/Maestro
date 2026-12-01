import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { packServiceInstaller } from './service-installer.ts';
import { serviceImage } from '../src/core/serviceImage.ts';

const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const inputs = process.argv.slice(2);
const exportOnly = inputs[0] === '--export';
if (exportOnly) inputs.shift();
if (inputs.length > 1) throw new Error('用法为 npm run dist:service -- [--export] [amd64|arm64]');
const version: string = JSON.parse(await readFile('package.json', 'utf8')).version;
const platform = inputs.length
  ? 'linux/' + inputs[0]
  : docker('version', '--format', '{{.Server.Os}}/{{.Server.Arch}}');
const { tag, filename } = serviceImage(version, platform);
if (!exportOnly) {
  const proxyArgs = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']
    .filter((key) => key in process.env)
    .flatMap((key) => ['--build-arg', key]);
  execFileSync(
    'docker',
    [
      'buildx',
      'build',
      '--load',
      '--platform',
      platform,
      '-t',
      tag,
      '--label',
      'org.opencontainers.image.version=' + version,
      ...proxyArgs,
      '.',
    ],
    { stdio: 'inherit' },
  );
}
const [id, imagePlatform, imageVersion] = docker(
  'image',
  'inspect',
  '--format',
  '{{.Id}} {{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.version"}}',
  tag,
).split(' ');
if (!/^sha256:[a-f0-9]{64}$/u.test(id) || imagePlatform !== platform || imageVersion !== version) {
  throw new Error('镜像的平台或版本与发布包不符。');
}
const output = join('release', 'service-images', version);
await mkdir(output, { recursive: true });
const temp = await mkdtemp(join(output, '.export-'));
try {
  const file = join(temp, filename);
  const child = spawn('docker', ['save', tag], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('docker save 失败，退出码 ' + code)),
    );
  });
  try {
    await Promise.all([pipeline(child.stdout, createGzip({ level: 6 }), createWriteStream(file)), exited]);
  } finally {
    if (child.exitCode === null) child.kill();
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const sha256 = hash.digest('hex');
  const manifest = { tag, id, platform, sha256 };
  await writeFile(file + '.json', JSON.stringify(manifest, null, 2) + '\n');
  packServiceInstaller(join(temp, 'installer.tar.gz'));
  await rename(
    join(temp, 'installer.tar.gz'),
    join('release', 'Maestro-service-' + version + '-installer.tar.gz'),
  );
  await rename(file, join(output, filename));
  await rename(file + '.json', join(output, filename + '.json'));
  process.stdout.write(join(output, filename) + '\nSHA256 ' + sha256 + '\n');
} finally {
  await rm(temp, { recursive: true, force: true });
}
