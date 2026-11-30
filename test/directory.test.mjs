import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace } from '../src/core/workspace.mjs';
import { Store } from '../src/core/store.mjs';

test('连接开发机后浏览登录账号目录，并按所选绝对路径保存项目', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-browse-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'login');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  mkdirSync(home);
  const name = "研发 'demo' 项目 ";
  mkdirSync(join(home, name));
  mkdirSync(join(home, '.hidden'));
  symlinkSync(name, join(home, 'linked'));
  writeFileSync(join(home, 'file.txt'), '');
  writeFileSync(join(bin, 'ssh'), [
    '#!/bin/sh',
    'for arg do target=$command; command=$arg; done',
    '[ "$target" = "test-host" ] || exit 255',
    'export HOME="$MAESTRO_TEST_LOGIN"',
    'exec sh -c "$command"',
  ].join('\n'), { mode: 0o700 });
  const previousPath = process.env.PATH;
  const previousLogin = process.env.MAESTRO_TEST_LOGIN;
  process.env.PATH = bin + ':' + previousPath;
  process.env.MAESTRO_TEST_LOGIN = home;
  t.after(() => {
    process.env.PATH = previousPath;
    if (previousLogin === undefined) delete process.env.MAESTRO_TEST_LOGIN;
    else process.env.MAESTRO_TEST_LOGIN = previousLogin;
  });

  const store = new Store(':memory:');
  const connections = [];
  const workspace = new Workspace(store, ({ target }) => {
    connections.push(target);
    return { request: async method => { assert.equal(method, 'hello'); return 'service-id'; }, close() {} };
  });
  t.after(async () => { await workspace.shutdown(); store.close(); });

  const browse = path => workspace.listDirectories({ target: 'test-host', path });
  await assert.rejects(workspace.listDirectories({ target: '-invalid' }), /SSH/);
  await assert.rejects(browse('../relative'), /绝对路径/);
  await assert.rejects(browse('/first\n/second'), /绝对路径/);
  assert.deepEqual(connections, []);
  const listing = await browse();
  assert.equal(listing.path, home);
  assert.equal(listing.parent, root);
  assert.deepEqual(new Set(listing.directories), new Set([name, '.hidden', 'linked']));
  const selected = await browse(join(listing.path, name));
  assert.deepEqual(selected, { path: join(home, name), parent: home, directories: [] });
  assert.equal((await browse(join(home, 'linked'))).path, join(home, 'linked'));
  await assert.rejects(browse(join(home, 'file.txt')), /目录/);
  assert.equal((await browse('/')).parent, '/');
  assert.deepEqual(connections, ['test-host']);
  const id = workspace.addProject({ name: 'demo', target: 'test-host', cwd: selected.path });
  assert.equal(store.project(id).cwd, selected.path);
});
