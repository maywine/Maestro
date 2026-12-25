import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { maintenanceStatus, scheduleUpdate, serviceUpdates } from '../src/core/maintenance.ts';
import type { Connection } from '../src/core/rpc.ts';
import { Store } from '../src/core/store.ts';
import { localMac } from '../src/core/types.ts';
import { Workspace } from '../src/core/workspace.ts';

test('仅在开发机报告切换中时忽略服务连接中断，失败后保留诊断', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-switch-'));
  const originalPath = process.env.PATH;
  const inspector = join(root, 'inspect.py');
  const store = new Store(':memory:');
  writeFileSync(join(root, 'ssh'), '#!/bin/sh\nfor arg do command=$arg; done\nexec sh -c "$command"\n', { mode: 0o700 });
  process.env.PATH = root + ':' + originalPath;
  const workspace = new Workspace(store, () => {
    throw new Error('服务连接中断');
  }, { version: '1.1.0', inspector, archive: '' });
  t.after(async () => {
    process.env.PATH = originalPath;
    await workspace.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  for (const phase of ['installing', 'failed']) {
    writeFileSync(inspector, `print('{"update":{"phase":"${phase}","version":"1.1.0"},"sessions":[]}')`);
    const status = await workspace.hostStatus('fixture');
    assert.equal(status.update?.phase, phase);
    assert.equal(status.service, undefined);
    assert.equal(status.error.includes('服务连接中断'), phase === 'failed');
  }
});

test('正式版更新后按已保存的开发机安排升级，重连和重启后补交，跳过开发版与回退版本', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let submissions = 0;
  const local = {
    status: async () => ({}),
    schedule: async () => { submissions++; },
  };
  const release = { version: '1.9.0', packaged: true, archive: '', inspector: '', local };
  const rpc = { request: async () => '1.9.0', close() {} } as Connection;
  serviceUpdates(store, release).close();
  store.db.prepare('INSERT INTO hosts VALUES(?)').run(localMac);
  for (const settings of [release, { ...release, packaged: false, version: '1.10.0' }, { ...release, version: '1.10.0-rc.1' }]) {
    const updates = serviceUpdates(store, settings);
    updates.connected(localMac, 'local-id', rpc);
    await delay(0);
    updates.close();
  }
  assert.equal(submissions, 0);
  const newer = { ...release, version: '1.10.0' };
  serviceUpdates(store, newer).close();
  const rollback = serviceUpdates(store, release);
  rollback.connected(localMac, 'local-id', rpc);
  await delay(0);
  rollback.close();
  assert.equal(submissions, 0);
  const updates = serviceUpdates(store, newer);
  updates.connected(localMac, 'local-id', rpc);
  updates.connected(localMac, 'local-id', rpc);
  await delay(0);
  assert.equal(submissions, 1);
  updates.close();
  assert.deepEqual(store.pendingServiceUpdates(newer.version), []);
});

test('服务升级复用进行中的任务，自动提交失败后可以手动重试', async t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.db.prepare('INSERT INTO hosts VALUES(?)').run(localMac);
  const rpc = { request: async () => '1.0.0', close() {} } as Connection;
  let submissions = 0;
  const started = Promise.withResolvers<void>();
  const result = Promise.withResolvers<void>();
  const local = {
    status: async () => ({ phase: 'waiting', version: '1.1.0' }),
    schedule: async () => {
      submissions++;
      if (submissions === 1) {
        started.resolve();
        await result.promise;
      }
    },
  };
  const release = { version: '1.1.0', packaged: true, archive: '', inspector: '', local };
  const current = serviceUpdates(store, release);
  current.connected(localMac, 'local-id', rpc);
  await delay(0);
  assert.equal(submissions, 0);
  assert.deepEqual(store.pendingServiceUpdates(release.version), []);
  current.close();

  const next = serviceUpdates(store, { ...release, version: '1.2.0', local: { ...local, status: async () => ({}) } });
  next.connected(localMac, 'local-id', rpc);
  assert.deepEqual(next.status(localMac), { phase: 'checking', version: '1.2.0' });
  await started.promise;
  assert.equal(next.status(localMac)?.phase, 'preparing');
  assert.equal(next.status(localMac, { phase: 'waiting' })?.phase, 'waiting');
  const manual = next.install(localMac);
  result.reject(new Error('提交失败'));
  await assert.rejects(manual, /提交失败/);
  await delay(0);
  const failed = next.status(localMac);
  assert.equal(failed?.phase, 'failed');
  assert.equal(failed?.detail, '提交失败');
  assert.ok(failed?.retryAt && failed.retryAt > Date.now());
  assert.equal(submissions, 1);
  await next.install(localMac);
  assert.equal(next.status(localMac), undefined);
  assert.equal(submissions, 2);
  assert.deepEqual(store.pendingServiceUpdates('1.2.0'), []);
  next.close();
});

test('升级在后台等待真实会话和队列，原子切换并在安装失败时恢复旧镜像', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-maintenance-'));
  const fixtureHome = join(root, 'host'),
    bin = join(root, 'bin'),
    source = join(root, 'source');
  const state = join(fixtureHome, '.local/state/maestro'),
    log = join(fixtureHome, 'actions');
  for (const d of [state, bin, join(source, 'scripts')]) mkdirSync(d, { recursive: true });
  const id = 'sha256:' + 'a'.repeat(64);
  const version = '1.10.0';
  const tag = 'maestro-service:' + version + '-amd64';
  const marker = join(fixtureHome, 'loaded');
  const oldPath = process.env.PATH;
  process.env.PATH = bin + ':' + oldPath;
  t.after(() => {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(
    join(bin, 'ssh'),
    '#!/bin/sh\nfor arg do command=$arg; done\nexport HOME="' + fixtureHome + '"\nexport PYTHONIOENCODING=ascii\nexec sh -c "$command"\n',
    { mode: 0o700 },
  );
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
set -eu
name=maestro-$(id -u)-sessions-1
case "$1" in
  version) echo linux/amd64;;
  image)
    case "$2" in
      ls) if test "$5" = 'reference=ghcr.io/maywine/maestro:${version}' && test -f "$HOME/pulled"; then echo '${id}'; elif test "$5" = 'reference=${tag}' && test -f "$HOME/loaded"; then echo '${id}'; fi;;
      inspect) test -f "$HOME/loaded" || test -f "$HOME/pulled"; echo '${id} linux/amd64 ${version}';;
      *) exit 6;;
    esac;;
  pull) test -f "$HOME/allow-pull"; test "$4" = 'ghcr.io/maywine/maestro:${version}'; touch "$HOME/pulled";;
  tag) ;;
  ps) echo "$name";;
  inspect) case "$3" in *Running*) echo true;; *Image*) echo prior-image;; *) echo prior-container;; esac;;
  stop) test "$2" = prior-container; echo stop >> "$HOME/actions";;
  *) exit 7;;
esac
`,
    { mode: 0o700 },
  );
  const db = new DatabaseSync(join(state, 'sessions.db'));
  t.after(() => db.close());
  db.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE service(identity TEXT); INSERT INTO service VALUES('test-identity'); CREATE TABLE sessions(id TEXT,meta TEXT); CREATE TABLE queued_messages(id TEXT)",
  );
  const stateOf = (state: string) =>
    JSON.stringify({
      state,
      agent: 'codex',
      project: { cwd: '/work' },
      requests: state === 'waiting' ? [{ title: '请选择技能' }] : [],
    });
  db.prepare('INSERT INTO sessions VALUES(?,?)').run('s', stateOf('waiting'));
  db.exec("INSERT INTO queued_messages VALUES('s')");
  const service = createServer(s => s.once('data', data => {
    const result = JSON.parse(data.toString()).method === 'version' ? '1.9.9' : 'test-identity';
    s.end(JSON.stringify({result}) + '\n');
  }));
  await new Promise<void>((resolve) => service.listen(join(state, 'service.sock'), resolve));
  t.after(() => service.close());
  const inspector = 'scripts/maintenance.py',
    archive = join(root, 'service.tar.gz'),
    release = { inspector, archive, version, packaged: true };
  cpSync(inspector, join(source, inspector));
  writeFileSync(
    join(source, 'scripts/install-service.sh'),
    `set -eu
echo "$MAESTRO_SERVICE_IMAGE" >> "$HOME/actions"
case "$MAESTRO_SERVICE_IMAGE" in *rollback*) exit 0;; esac
test ! -f "$HOME/fail"
`,
  );
  execFileSync('tar', ['-czf', archive, '-C', source, 'scripts']);
  const get = () => maintenanceStatus('fixture', release);
  const wait = async (phase: string) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const s = await get();
      if (s.update.phase === phase) return s;
      await delay(70);
    }
    assert.fail('维护状态超时 ' + phase);
  };
  assert.equal((await get()).sessions[0].request, '请选择技能');
  await assert.rejects(scheduleUpdate('fixture', release), /docker load -i Maestro-service-1\.10\.0-linux-amd64/);
  writeFileSync(marker, 'loaded\n');
  await assert.rejects(scheduleUpdate('fixture', release, { identity: 'other', version: '1.9.9' }), /身份已变化/);
  await assert.rejects(scheduleUpdate('fixture', release, { identity: 'test-identity', version: '1.9.8' }), /版本已变化/);
  const store = new Store(join(root, 'desktop.sqlite'));
  const versions = new Map([['fixture', '1.9.9'], ['same', version], ['ahead', '1.11.0'], ['unknown', 'dev'], ['legacy', '']]);
  for (const target of [...versions.keys(), 'offline']) store.db.prepare('INSERT INTO hosts VALUES(?)').run(target);
  const checked: string[] = [];
  const workspace = new Workspace(store, ({target}) => ({
    async request(method: string) {
      if (target === 'offline') throw new Error('offline');
      if (method === 'hello') return target === 'fixture' ? 'test-identity' : target;
      if (method === 'sessionDirectory') return { revision: 0, sessions: [] };
      assert.equal(method, 'version');
      checked.push(target);
      if (target === 'legacy') throw Object.assign(new Error('未知的服务请求'), {remote: true, code: -32000});
      return versions.get(target);
    },
    close() {},
  } as Connection), release);
  await Promise.all([workspace.remote({target: 'fixture'}), workspace.remote({target: 'fixture'})]);
  await wait('waiting');
  for (let i = 0; i < 100 && store.pendingServiceUpdates(version).includes('fixture'); i++) await delay(20);
  await workspace.shutdown();
  assert.deepEqual(checked.sort(), [...versions.keys()].sort());
  assert.deepEqual(store.pendingServiceUpdates(version), ['offline']);
  store.close();
  await scheduleUpdate('fixture', release);
  assert.equal(existsSync(log), false);
  assert.equal(readFileSync(marker, 'utf8'), 'loaded\n');
  db.prepare('UPDATE sessions SET meta=?').run(stateOf('idle'));
  assert.equal((await get()).sessions[0].queued, 1);
  await delay(3200);
  assert.equal(existsSync(log), false);
  db.exec(`BEGIN;
    CREATE TABLE fix_runs(id TEXT,phase TEXT);
    CREATE TABLE fix_batches(id TEXT,paused INTEGER);
    CREATE TABLE fix_batch_members(run TEXT,batch TEXT);
    INSERT INTO fix_runs VALUES('run','queued');
    INSERT INTO fix_batches VALUES('batch',0);
    INSERT INTO fix_batch_members VALUES('run','batch');
    DELETE FROM queued_messages;
    COMMIT;`);
  await delay(3200);
  assert.equal(existsSync(log), false);
  db.exec(`BEGIN;
    CREATE TABLE fix_integrations(state TEXT);
    INSERT INTO fix_integrations VALUES('running');
    UPDATE fix_batches SET paused=1;
    COMMIT;`);
  await delay(3200);
  assert.equal(existsSync(log), false);
  db.exec(`BEGIN;
    CREATE TABLE fix_deliveries(state TEXT);
    INSERT INTO fix_deliveries VALUES('creating');
    UPDATE fix_integrations SET state='passed';
    COMMIT;`);
  await delay(3200);
  assert.equal(existsSync(log), false);
  db.exec("UPDATE fix_deliveries SET state='ready'");
  await wait('done');
  assert.equal(
    readFileSync(log, 'utf8')
      .split('\n')
      .filter((s) => s === 'stop').length,
    1,
  );
  writeFileSync(join(fixtureHome, 'fail'), '');
  await scheduleUpdate('fixture', release);
  await wait('failed');
  assert.match(readFileSync(log, 'utf8'), /maestro-service:rollback-/u);
  rmSync(marker);
  rmSync(join(fixtureHome, 'fail'));
  writeFileSync(join(fixtureHome, 'allow-pull'), '');
  await scheduleUpdate('fixture', release);
  await wait('done');
  assert.ok(existsSync(join(fixtureHome, 'pulled')));
  rmSync(join(fixtureHome, 'allow-pull'));
  await scheduleUpdate('fixture', release);
  await wait('done');
});
