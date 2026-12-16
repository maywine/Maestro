import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { normalizeUpdateProxy, type UpdateProxy } from '../src/core/updateProxy.ts';

test('更新代理支持地址和端口、显式协议以及 IPv6', () => {
  for (const [address, expected] of [
    [' localhost:7890 ', 'http://localhost:7890'],
    ['HTTP://127.0.0.1:80/', 'http://127.0.0.1:80'],
    ['https://PROXY.example:443', 'https://proxy.example:443'],
    ['socks5://[::1]:1080', 'socks5://[::1]:1080'],
  ]) {
    assert.deepEqual(normalizeUpdateProxy({ mode: 'manual', address }), { mode: 'manual', address: expected });
  }
});

test('拒绝带凭据、多个代理规则和无效地址的配置', () => {
  for (const address of [
    '', 'http://localhost', 'host:0', 'localhost:65536', 'http://127.0.0.999:3128', '[::zz]:8888',
    'socks4://localhost:1080', 'https://host:8080/path', 'http://host:90?key=1', 'host:123#part',
    'proxy:80,direct://', 'http=proxy:80;https=other:443', 'host:80\nother:90', 'http://user:secret@localhost:3128',
  ]) {
    assert.throws(() => normalizeUpdateProxy({ mode: 'manual', address }), (err: Error) => !err.message.includes('secret'));
  }
  for (const input of [null, {}, { mode: 'manual' }, { mode: 'invalid' }]) {
    assert.throws(() => normalizeUpdateProxy(input as UpdateProxy));
  }
});

test('客户端更新默认跟随系统，保存后重新启动仍有效，配置错误保留原值', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'maestro-proxy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'desktop.sqlite');
  const initial = new Store(file);
  const proxy = { mode: 'manual', address: 'http://localhost:3128' } as const;
  try {
    assert.deepEqual(initial.desktopUpdateProxy(), { mode: 'system' });
    initial.saveDesktopUpdateProxy(proxy);
    assert.throws(() => initial.saveDesktopUpdateProxy({ mode: 'manual', address: 'http://user:secret@host:80' }));
  } finally {
    initial.close();
  }
  const reopened = new Store(file);
  try {
    assert.deepEqual(reopened.desktopUpdateProxy(), proxy);
    reopened.saveDesktopUpdateProxy({ mode: 'direct' });
    assert.deepEqual(reopened.desktopUpdateProxy(), { mode: 'direct' });
    reopened.saveDesktopUpdateProxy({ mode: 'system' });
    assert.deepEqual(reopened.desktopUpdateProxy(), { mode: 'system' });
  } finally {
    reopened.close();
  }
});
