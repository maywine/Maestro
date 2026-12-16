import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import type { Connection } from '../src/core/rpc.ts';
import { Store } from '../src/core/store.ts';
import { Workspace } from '../src/core/workspace.ts';

test('同一开发机的目录和会话共享重连，握手恢复后立即补读并重置退避', async t => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(Math, 'random', () => 0.5);
  const store = new Store(':memory:');
  const project = store.addProject({name: '测试', target: 'dev', cwd: '/test'});
  const ids = Array.from({length: 12}, () => store.createSession(project, 'codex'));
  for (const id of ids) store.bind(id, id, 'identity');
  const other = store.addProject({name: '其他', target: 'other', cwd: '/test'});
  const otherId = store.createSession(other, 'agy');
  store.bind(otherId, otherId, 'other');
  let attempts = 0, closed = 0, available = false;
  const reads: string[] = [];
  const disconnect = Promise.withResolvers<Error>();
  const w = new Workspace(store, ({target}) => {
    if (target === 'dev') attempts++;
    return {
      closed: target === 'dev' && available ? disconnect.promise : undefined,
      async request(method: string) {
        if (method === 'hello') {
          if (target !== 'dev') return target;
          if (!available) throw new Error('握手失败');
          return 'identity';
        }
        if (method === 'sessionDirectory') return {revision: 0, sessions: []};
        if (method === 'sync') {
          reads.push(target);
          return {missing: true};
        }
        throw new Error(method);
      },
      close() { closed++; },
    } as Connection;
  });
  t.after(async () => { await w.shutdown(); store.close(); });
  const tick = async (ms: number) => {
    now += ms;
    w.refresh();
    await settle();
  };
  await settle();
  assert.equal(w.index().sessions.filter(s => s.offline === '握手失败').length, ids.length);
  for (const seconds of [1, 2, 4, 8, 16, 30, 54, 54]) {
    const before = attempts;
    assert.deepEqual(w.index().reconnects, [{target: 'dev', retryAt: now + seconds * 1000}]);
    await tick(seconds * 1000 - 1);
    await assert.rejects(w.remote({target: 'dev'}), /握手失败/);
    assert.equal(attempts, before);
    assert.equal(closed, before);
    await tick(1);
    assert.equal(attempts, before + 1);
  }
  assert.ok(reads.length > 1);
  assert.deepEqual([...new Set(reads)], ['other']);
  available = true;
  await tick(60000);
  await tick(500);
  await tick(500);
  assert.deepEqual(w.index().reconnects, []);
  assert.ok(w.index().sessions.every(s => !s.offline));
  assert.ok(reads.includes('dev'));
  await assert.rejects(w.remote({target: 'dev'}, 'wrong'), /账号已改变/);
  assert.deepEqual(w.index().reconnects, []);
  disconnect.resolve(new Error('网络中断'));
  await settle();
  assert.deepEqual(w.index().reconnects, [{target: 'dev', retryAt: now + 1000}]);
  available = false;
  const before = attempts;
  await tick(500);
  assert.equal(attempts, before);
  await assert.rejects(w.remote({target: 'dev'}), /握手失败/);
  await assert.rejects(w.remote({target: 'dev'}), /握手失败/);
  assert.equal(attempts, before + 1);
  assert.deepEqual(w.index().reconnects, [{target: 'dev', retryAt: now + 1000}]);
});

test('手动重连跳过等待，同一轮握手只执行一次，失败后继续退避并加入抖动', async t => {
  const now = 100000;
  t.mock.method(Date, 'now', () => now);
  let random = 0;
  t.mock.method(Math, 'random', () => random);
  const store = new Store(':memory:');
  const host = {target: 'dev'};
  store.db.prepare('INSERT INTO hosts VALUES(?)').run(host.target);
  const handshake = Promise.withResolvers<string>();
  let attempts = 0;
  const w = new Workspace(store, () => {
    if (++attempts === 1) throw new Error('启动失败');
    return {
      request: async (method: string) => {
        if (method === 'hello') return attempts === 2 ? handshake.promise : 'identity';
        return {revision: 0, sessions: []};
      },
      close() {},
    } as Connection;
  });
  t.after(async () => { await w.shutdown(); store.close(); });
  await settle();
  assert.equal(w.index().reconnects[0].retryAt, now + 800);
  random = 0.99999;
  const retry = () => w.remote(host, undefined, true);
  const pending = [retry(), retry(), w.remote(host)].map(p => assert.rejects(p, /握手失败/));
  w.refresh();
  assert.equal(attempts, 2);
  assert.equal(w.index().reconnects[0].retryAt, 0);
  handshake.reject(new Error('握手失败'));
  await Promise.all(pending);
  assert.equal(w.index().reconnects[0].retryAt, now + 2400);
  assert.equal((await retry()).identity, 'identity');
  assert.equal(attempts, 3);
  assert.deepEqual(w.index().reconnects, []);
});
