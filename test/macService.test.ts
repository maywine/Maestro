import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { macService } from '../src/desktop/macService.ts';

test('Mac 本机升级等待会话和队列空闲，退出桌面后保留服务身份和会话', {skip: process.platform !== 'darwin'}, async t => {
  const root = mkdtempSync('/tmp/maestro-local-update-');
  const data = join(root, 'data');
  const old = join(root, 'old'), next = join(root, 'new');
  for (const dir of [data, old, next]) mkdirSync(dir);
  for (const [resources, version] of [[old, '0.5.0'], [next, '0.5.1']]) {
    execFileSync('go', ['build', '-ldflags', '-X main.serviceVersion=' + version, '-o', join(resources, 'maestro'), './service']);
  }
  const original = spawn(join(old,'maestro'), ['serve'], {cwd: data, env: {...process.env, MAESTRO_DATA: '.'}, stdio: 'ignore'});
  const stopped = once(original, 'exit');
  t.after(async () => {
    if (original.exitCode === null && !original.signalCode) original.kill();
    await stopped;
    let pid: string;
    try { pid = execFileSync('/usr/sbin/lsof', ['-t', join(data, 'service.lock')], {encoding: 'utf8', stdio: ['ignore','pipe','ignore']}).trim(); }
    catch { pid = ''; }
    if (pid) process.kill(Number(pid), 'SIGTERM');
    rmSync(root, {recursive: true, force: true});
  });
  async function until(check: () => boolean | Promise<boolean>) {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      if (await check()) return;
      await delay(50);
    }
    assert.fail('等待本机升级状态超时');
  }
  await until(() => existsSync(join(data, 'service.sock')));
  const updated = macService(next, data, process.execPath);
  const first = updated.connect();
  const identity = await first.request('hello', {});
  assert.equal(await first.request('version', {}), '0.5.0');
  const db = new DatabaseSync(join(data, 'sessions.db'));
  t.after(() => db.close());
  db.prepare('INSERT INTO sessions(id,agent,meta) VALUES(?,?,?)').run('sample','codex',JSON.stringify({id:'sample',agent:'codex',state:'running'}));
  db.prepare('INSERT INTO queued_messages VALUES(?,?,?,?,?)').run('sample','operation','{}','待发送',0);
  await Promise.all([updated.schedule(), updated.schedule()]);
  first.close();
  await delay(2300);
  assert.equal((await updated.status()).phase, 'waiting');
  db.exec("UPDATE sessions SET meta=json_set(meta,'$.state','idle')");
  await delay(2300);
  assert.equal((await updated.status()).phase, 'waiting');
  assert.equal(original.exitCode, null);
  db.exec(`BEGIN;
    INSERT INTO fix_batches(id,cwd,name,started,parallel,digest) VALUES('batch','/project','batch',1,1,'test');
    INSERT INTO fix_batch_members VALUES('item','batch');
    INSERT INTO fix_runs(id,cwd,data,phase) VALUES('item','/project','{"batch":"batch","phase":"queued","id":"item"}','queued');
    DELETE FROM queued_messages;
    COMMIT;`);
  await delay(2300);
  assert.equal((await updated.status()).phase, 'waiting');
  db.exec(`BEGIN;
    INSERT INTO fix_integrations(id,batch,state,automatic,sources,started) VALUES('check','batch','running',0,'[]',1);
    UPDATE fix_batches SET paused=1;
    COMMIT;`);
  await delay(2300);
  assert.equal((await updated.status()).phase, 'waiting');
  db.exec(`BEGIN;
    INSERT INTO fix_deliveries(check_id,tree_id,state) VALUES('check','worktree','creating');
    UPDATE fix_integrations SET state='passed';
    COMMIT;`);
  await delay(2300);
  assert.equal((await updated.status()).phase, 'waiting');
  db.exec("UPDATE fix_deliveries SET state='ready'");
  await until(async () => (await updated.status()).phase === 'done');
  const second = updated.connect();
  t.after(() => second.close());
  assert.equal(await second.request('hello', {}), identity);
  assert.equal(await second.request('version', {}), '0.5.1');
  assert.equal(db.prepare('SELECT id FROM sessions').get()?.id, 'sample');
  assert.equal(db.prepare('SELECT phase FROM fix_runs').get()?.phase, 'queued');

  await updated.schedule();
  await until(async () => (await updated.status()).phase === 'done');
  const older = macService(old, data, process.execPath);
  await older.schedule();
  await until(async () => (await older.status()).phase === 'failed');
  assert.equal(await second.request('version', {}), '0.5.1');
});
