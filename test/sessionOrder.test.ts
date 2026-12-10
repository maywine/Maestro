import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../src/core/store.ts';
import { Workspace } from '../src/core/workspace.ts';

test('旧会话按升级前的顺序排列，移动只影响本项目并在重开后保留', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'maestro-session-order-'));
  const file = join(dir, 'desktop.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, target TEXT, cwd TEXT, codexBin TEXT, agyBin TEXT);
    INSERT INTO projects VALUES ('p','项目','host','/repo','codex','agy'), ('q','另一个项目','host','/other','codex','agy');
    CREATE TABLE sessions (id TEXT PRIMARY KEY, projectId TEXT REFERENCES projects(id), agent TEXT, title TEXT,
      nativeId TEXT, updatedAt INTEGER, busy INTEGER DEFAULT 0);
    INSERT INTO sessions(id,projectId,agent,title,updatedAt) VALUES
      ('a','p','codex','A',90), ('b','p','agy','B',20), ('c','p','agy','C',90), ('d','q','codex','D',100);
  `);
  legacy.close();
  let workspace = new Workspace(new Store(file));
  t.after(async () => {
    await workspace.shutdown();
    workspace.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const order = (project = 'p') => workspace.index().sessions.filter(s => s.projectId === project).map(s => s.id);
  assert.deepEqual(order(), ['c', 'a', 'b']);
  workspace.moveSession('b', 'c', 'before');
  workspace.moveSession('b', 'c', 'before');
  assert.deepEqual(order(), ['b', 'c', 'a']);
  workspace.moveSession('b', 'a', 'after');
  workspace.renameSession({ id: 'c', title: '新标题' });
  assert.deepEqual(order(), ['c', 'a', 'b']);
  assert.throws(() => workspace.moveSession('b', 'd', 'before'), /同一项目/);
  assert.deepEqual(order('q'), ['d']);
  workspace.store.deleteSession('a');
  assert.throws(() => workspace.moveSession('b', 'a', 'after'), /目标会话/);
  workspace.moveSession('b', 'c', 'before');
  const added = workspace.createSession({ projectId: 'p', agent: 'codex' });
  assert.deepEqual(order(), ['b', 'c', added]);
  await workspace.shutdown();
  workspace.store.close();
  workspace = new Workspace(new Store(file));
  assert.deepEqual(order(), ['b', 'c', added]);
});
