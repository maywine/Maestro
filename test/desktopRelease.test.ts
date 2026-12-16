import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { desktopTarget, saveDesktopArchive, selectDesktopRelease } from '../src/desktop/desktopRelease.ts';

const data = Buffer.from('desktop update');
const integrity = { size: data.length, digest: 'sha256:' + createHash('sha256').update(data).digest('hex') };
const release = {
  draft: false, prerelease: false, tag_name: 'v1.10.0',
  assets: ['win-x64', 'mac-arm64'].map(target => ({ name: 'Maestro-1.10.0-' + target + '.zip', ...integrity })),
};

test('选择当前平台的稳定版，忽略相同版本和旧版', () => {
  for (const [platform, arch, suffix] of [['win32', 'x64', 'win-x64'], ['darwin', 'arm64', 'mac-arm64']] as const) {
    const target = desktopTarget(platform, arch);
    assert.equal(target, suffix);
    for (const installed of ['1.9.10', '1.10.0-rc.2']) {
      const selected = selectDesktopRelease(release, installed, target!);
      assert.equal(selected?.url, 'https://github.com/maywine/Maestro/releases/download/v1.10.0/Maestro-1.10.0-' + suffix + '.zip');
    }
    for (const installed of ['1.10.0+local', '2.0.0']) assert.equal(selectDesktopRelease(release, installed, target!), null);
  }
  assert.equal(desktopTarget('linux', 'x64'), null);
  assert.equal(desktopTarget('darwin', 'x64'), null);
  for (const flag of ['draft', 'prerelease']) assert.equal(selectDesktopRelease({ ...release, [flag]: true }, '1.0.0', 'win-x64'), null);
  assert.throws(() => selectDesktopRelease({ ...release, assets: [] }, '1.0.0', 'win-x64'));
  assert.throws(() => selectDesktopRelease({ ...release, assets: [{ ...release.assets[0], digest: '' }] }, '1.0.0', 'win-x64'));
});

test('分块下载桌面包，校验失败或下载中断时清理文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'maestro-update-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'desktop.zip');
  const partial = new Response(new ReadableStream({
    start(controller) { controller.enqueue(data.subarray(0, 2)); },
    pull(controller) { controller.error(new Error('offline')); },
  }));
  for (const response of [partial, new Response(data.subarray(1)), new Response(Buffer.alloc(data.length)), new Response(Buffer.alloc(data.length + 1)), new Response(null, { status: 404 })]) {
    await assert.rejects(saveDesktopArchive(response, integrity, file, () => {}));
    assert.deepEqual(await readdir(dir), []);
  }
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(data.subarray(0, 3)); controller.enqueue(data.subarray(3)); controller.close(); },
  }));
  const progress: [number, number][] = [];
  await saveDesktopArchive(response, integrity, file, (fraction, received) => progress.push([fraction, received]));
  assert.deepEqual(progress, [[3 / data.length, 3], [1, data.length]]);
  assert.deepEqual(await readFile(file), data);
});

test('下载进度按写入字节数更新，完整性校验失败时不报告完成', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'maestro-progress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'desktop.zip');
  const content = Buffer.alloc(1024);
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(content.subarray(0, 1));
      controller.enqueue(content.subarray(1, 3));
      controller.enqueue(content.subarray(3));
      controller.close();
    },
  }));
  const progress: number[] = [];
  await assert.rejects(saveDesktopArchive(response, { size: content.length, digest: integrity.digest }, file,
    (_, received) => progress.push(received)), /校验失败/);
  assert.deepEqual(progress, [1, 3]);
  assert.deepEqual(await readdir(dir), []);
});
