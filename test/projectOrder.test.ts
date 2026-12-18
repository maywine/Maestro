import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { Workspace } from '../src/core/workspace.ts';

function offlineWorkspace(file = ':memory:') {
  return new Workspace(new Store(file), () => { throw new Error('开发机离线'); });
}

test('旧项目沿用添加顺序，调整后仅改变本机侧栏，重开后保留', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maestro-project-order-'));
  const file = join(dir, 'desktop.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, target TEXT, cwd TEXT, codexBin TEXT, agyBin TEXT);
    INSERT INTO projects VALUES ('a','A','host','/repo','codex','agy'), ('b','B','host','/repo','codex','agy'),
      ('c','C','host','/other','codex','agy');
  `);
  legacy.close();
  let workspace = offlineWorkspace(file);
  t.after(async () => {
    await workspace.shutdown();
    workspace.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const order = () => workspace.index().projects.map(p => p.id);
  assert.deepEqual(order(), ['a', 'b', 'c']);
  const session = workspace.createSession({projectId: 'a', agent: 'codex'});
  let notified = false;
  workspace.once('change', change => { notified = change.index; });
  workspace.moveProject('c', 'a', 'before');
  assert.ok(notified);
  workspace.moveProject('c', 'a', 'before');
  assert.deepEqual(order(), ['c', 'a', 'b']);
  workspace.moveProject('a', 'b', 'after');
  workspace.editProject({...workspace.store.project('b'), name: '新名称'});
  assert.deepEqual(order(), ['c', 'b', 'a']);
  assert.deepEqual(workspace.store.projects().map(p => p.id), ['a', 'b', 'c']);
  assert.equal(workspace.store.session(session).projectId, 'a');
  const added = workspace.addProject({target: 'host', cwd: '/new', name: 'D'});
  await workspace.shutdown();
  workspace.store.close();
  workspace = offlineWorkspace(file);
  assert.deepEqual(order(), ['c', 'b', 'a', added]);
  workspace.deleteProject('b');
  assert.throws(() => workspace.moveProject('a', 'b', 'after'), /目标项目/);
  assert.throws(() => workspace.moveProject('b', 'a', 'before'), /项目不存在/);
  assert.deepEqual(order(), ['c', 'a', added]);
});

test('开发机各自保存项目顺序，跨组拖动和无效位置不改变列表', async t => {
  const workspace = offlineWorkspace();
  t.after(async () => { await workspace.shutdown(); workspace.store.close(); });
  const add = (target: string, name: string) => workspace.addProject({target, name, cwd: '/' + name});
  const order = (host: string) => workspace.index().projects.filter(p => p.target === host).map(p => p.id);
  const a = add('one', 'A'), b = add('two', 'B'), c = add('one', 'C'), d = add('two', 'D');
  workspace.moveProject(a, c, 'after');
  workspace.moveProject(d, b, 'before');
  workspace.moveProject(c, c, 'before');
  assert.throws(() => workspace.moveProject(b, c, 'before'), /同一台开发机/);
  assert.throws(() => workspace.moveProject(b, d, 'wrong' as 'before'), /无效/);
  assert.deepEqual(order('one'), [c, a]);
  assert.deepEqual(order('two'), [d, b]);
  workspace.editProject({...workspace.store.project(c), target: 'two'});
  assert.deepEqual(order('one'), [a]);
  assert.deepEqual(order('two'), [d, b, c]);
});
