import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, cpSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { maintenanceStatus, scheduleUpdate } from '../src/core/maintenance.ts';

test('升级在后台等待真实会话和队列，原子切换并在安装失败时恢复旧镜像', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-maintenance-'));
  const fixtureHome = join(root, 'host'),
    bin = join(root, 'bin'),
    source = join(root, 'source');
  const state = join(fixtureHome, '.local/state/maestro'),
    log = join(fixtureHome, 'actions');
  for (const d of [state, bin, join(source, 'scripts')]) mkdirSync(d, { recursive: true });
  const id = 'sha256:' + 'a'.repeat(64);
  const tag = 'maestro-service:test-amd64';
  const marker = join(fixtureHome, 'loaded');
  const oldPath = process.env.PATH;
  process.env.PATH = bin + ':' + oldPath;
  t.after(() => {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(
    join(bin, 'ssh'),
    '#!/bin/sh\nfor arg do command=$arg; done\nexport HOME="' + fixtureHome + '"\nexec sh -c "$command"\n',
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
      ls) if test "$5" = 'reference=ghcr.io/maywine/maestro:test' && test -f "$HOME/pulled"; then echo '${id}'; elif test "$5" = 'reference=${tag}' && test -f "$HOME/loaded"; then echo '${id}'; fi;;
      inspect) if test "$4" = '{{.Id}}'; then test -f "$HOME/pulled"; echo '${id}'; exit; fi; test -f "$HOME/loaded" || test -f "$HOME/pulled"; echo '${id} linux/amd64 test';;
      *) exit 6;;
    esac;;
  pull) test -f "$HOME/allow-pull"; test "$4" = 'ghcr.io/maywine/maestro:test'; touch "$HOME/pulled";;
  load) test "$2" = --input; cmp "$3" "$HOME/archive"; echo loaded >> "$HOME/loaded";;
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
  const service = createServer((s) => s.once('data', () => s.end('{"result":"test-identity"}\n')));
  await new Promise<void>((resolve) => service.listen(join(state, 'service.sock'), resolve));
  t.after(() => service.close());
  const inspector = 'scripts/maintenance.py',
    archive = join(root, 'service.tar.gz'),
    release = { inspector, archive, version: 'test', imageDir: root };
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
  await assert.rejects(scheduleUpdate('fixture', release), /docker load -i Maestro-service-test-linux-amd64/);
  const image = join(root, 'Maestro-service-test-linux-amd64.tar.gz');
  const bytes = Buffer.from('fixture archive');
  const digest = createHash('sha256').update(bytes).digest('hex');
  writeFileSync(image, bytes);
  writeFileSync(join(fixtureHome, 'archive'), bytes);
  writeFileSync(
    image + '.json',
    JSON.stringify({ tag, id, platform: 'linux/amd64', sha256: 'b'.repeat(64) }),
  );
  await assert.rejects(scheduleUpdate('fixture', release));
  assert.equal(existsSync(marker), false);
  writeFileSync(image + '.json', JSON.stringify({ tag, id, platform: 'linux/amd64', sha256: digest }));
  await scheduleUpdate('fixture', release);
  await wait('waiting');
  await scheduleUpdate('fixture', release);
  assert.equal(existsSync(log), false);
  assert.equal(readFileSync(marker, 'utf8'), 'loaded\n');
  db.prepare('UPDATE sessions SET meta=?').run(stateOf('idle'));
  assert.equal((await get()).sessions[0].queued, 1);
  await delay(3200);
  assert.equal(existsSync(log), false);
  db.exec('DELETE FROM queued_messages');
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
  await scheduleUpdate('fixture', { ...release, imageDir: undefined });
  await wait('done');
  assert.ok(existsSync(join(fixtureHome, 'pulled')));
});
