import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import { extractFile } from '@electron/asar';

const [file, target, arch, version] = process.argv.slice(2);
const mac = target === 'mac';
assert.equal(target, mac ? 'mac' : 'win');
assert.equal(arch, mac ? 'arm64' : 'x64');
const platform = mac ? 'darwin' : 'win32';
assert.equal(process.platform, platform);
const destination = mkdtempSync(join(tmpdir(), 'maestro-release-'));
try {
  const archive = resolve(file);
  if (mac) {
    execFileSync('/usr/bin/ditto', ['-x', '-k', archive, destination]);
  } else {
    const tar = join(process.env.SystemRoot!, 'System32', 'tar.exe');
    execFileSync(tar, ['-xf', archive, '-C', destination]);
  }
  const contents = join(destination, 'Maestro.app', 'Contents');
  const resources = mac ? join(contents, 'Resources') : join(destination, 'resources');
  const executable = mac ? join(contents, 'MacOS', 'Maestro') : join(destination, 'Maestro.exe');
  assert.equal(existsSync(join(resources, 'service-images')), false);
  const helper = join(resources, mac ? 'desktop-updater' : 'desktop-updater.exe');
  const checkHelper = spawnSync(helper, [], { encoding: 'utf8', timeout: 10000 });
  assert.equal(checkHelper.status, 1);
  assert.match(checkHelper.stderr, /缺少桌面更新路径/u);
  const asar = join(resources, 'app.asar');
  const application = JSON.parse(extractFile(asar, 'package.json').toString());
  assert.equal(application.version, version);
  assert.ok(extractFile(asar, normalize(application.main)).length);
  for (const script of ['gitlab.py','jenkins.py']) assert.ok(extractFile(asar, join('dist','desktop',script)).length);
  if (mac) {
    assert.equal(execFileSync('/usr/bin/lipo', ['-archs', executable], { encoding: 'utf8' }).trim(), arch);
    const local = join(resources, 'mac-service');
    assert.ok(existsSync(join(local, 'gitlab.py')));
    assert.equal(execFileSync('/usr/bin/lipo', ['-archs', join(local, 'maestro')], { encoding: 'utf8' }).trim(), arch);
    const probe = execFileSync(executable, [join(local, 'worker.mjs')], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MAESTRO_HOST: 'local:mac' },
      input: JSON.stringify({mode: 'probe', project: {name: 'test', cwd: destination, codexBin: '/usr/bin/true', agyBin: '/usr/bin/false'}}) + '\n',
      encoding: 'utf8', timeout: 30000,
    });
    assert.deepEqual(JSON.parse(probe), {type: 'done', result: {codex: true, agy: true}});
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', join(destination, 'Maestro.app')]);
  }
  const runtime = execFileSync(executable, ['-p', 'process.platform + "/" + process.arch'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(runtime.trim(), platform + '/' + arch);
} finally {
  rmSync(destination, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
