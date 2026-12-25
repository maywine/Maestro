import type { Connection } from '../src/core/rpc.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace } from '../src/core/workspace.ts';
import { Store } from '../src/core/store.ts';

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
  const connections: string[] = [];
  const workspace = new Workspace(store, ({ target }) => {
    connections.push(target);
    return { request: async (method: string) => { assert.equal(method, 'hello'); return 'service-id'; }, close() {} } as Connection;
  });
  t.after(async () => { await workspace.shutdown(); store.close(); });

  const browse = (path?: string) => workspace.listDirectories({ target: 'test-host', path });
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

  const create = (name: string, parent = home) => workspace.createDirectory({ target: 'test-host', parent, name });
  for (const invalid of ['', '  ', '.', '..', '/tmp', '../other', 'a/b', 'a\\b', 'a\nb', 'a\0b', '长'.repeat(86)]) {
    await assert.rejects(create(invalid), /文件夹名称/);
  }
  await assert.rejects(create('new', 'relative'), /绝对路径/);
  await assert.rejects(workspace.createDirectory({ target: '-invalid', parent: home, name: 'new' }), /SSH/);
  await assert.rejects(create('new', join(home, 'missing')), /上级目录/);
  for (const existing of ['file.txt', 'linked', name]) await assert.rejects(create(existing), /同名/);

  const folder = "-研发 '测试' $HOME";
  const created = await create(folder, selected.path);
  assert.equal(created, join(selected.path, folder));
  assert.deepEqual((await browse(selected.path)).directories, [folder]);
  assert.deepEqual(await browse(created), { path: created, parent: selected.path, directories: [] });
  const attempts = await Promise.allSettled([create('并发创建'), create('并发创建')]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(connections, []);
  const id = workspace.addProject({ name: 'demo', target: 'test-host', cwd: selected.path });
  assert.equal(store.project(id).cwd, selected.path);
  const newId = workspace.addProject({ name: folder, target: 'test-host', cwd: created });
  assert.equal(store.project(newId).cwd, created);
});

test('WSL 使用独立的发行版参数，SSH 使用已知主机配置',async()=>{
  const { hostCommand }=await import('../src/core/transport.ts');
  assert.deepEqual(hostCommand('wsl:Ubuntu-24.04','id -un'),['wsl.exe',['--distribution','Ubuntu-24.04','--exec','sh','-c','id -un']]);
  assert.deepEqual(hostCommand('wsl:wine@Debian','id')[1],['--distribution','Debian','--user','wine','--exec','sh','-c','id']);
  assert.throws(()=>hostCommand('wsl:Ubuntu;echo','id'),/SSH/);
  assert.equal(hostCommand('dev@build','id')[0],'ssh');
});

test('开发机管理在旧服务上使用基础检测，保留真正的诊断错误', async t => {
  const root = mkdtempSync(join(tmpdir(), 'maestro-host-status-'));
  const previousPath = process.env.PATH;
  writeFileSync(join(root, 'ssh'), [
    '#!/bin/sh', 'for argument do command=$argument; done',
    'HOME=$(dirname "$0"); export HOME', 'exec sh -c "$command"',
  ].join('\n'), { mode: 0o700 });
  process.env.PATH = root + ':' + previousPath;
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  });
  const store = new Store(':memory:');
  const project = { name: '测试', target: 'dev', cwd: '/project', codexBin: '/apps/codex', agyBin: 'agy' };
  store.addProject(project);
  let expectedPaths = { cwd: '/', codexBin: 'codex', agyBin: 'agy' };
  const unsupported = Object.assign(new Error('未知的服务请求'), { remote: true, code: -32000 });
  let version: string | Error = unsupported;
  let diagnosticError: Error | undefined = unsupported;
  let probeError: Error | undefined;
  const calls: string[] = [];
  const workspace = new Workspace(store, () => ({
    async request(method: string, params: { project?: typeof project }) {
      calls.push(method);
      if (method === 'hello') return 'fixture';
      if (method === 'version') {
        if (version instanceof Error) throw version;
        return version;
      }
      assert.equal(params.project?.cwd, expectedPaths.cwd);
      assert.equal(params.project.codexBin, expectedPaths.codexBin);
      assert.equal(params.project.agyBin, expectedPaths.agyBin);
      if (method === 'agentDiagnostics') {
        if (diagnosticError) throw diagnosticError;
        return {user:'fixture'};
      }
      assert.equal(method, 'probe');
      if (probeError) throw probeError;
      return { codex: true, agy: false };
    },
    close() {},
  } as Connection), {version:'test', archive:'', inspector:'scripts/maintenance.py'});
  t.after(async () => { await workspace.shutdown(); store.close(); });
  const status = () => workspace.hostStatus('dev');

  const old = await status();
  assert.equal(old.error, '');
  assert.equal(old.service?.version, '旧版服务');
  assert.equal(old.service.basicDiagnostics, true);
  assert.deepEqual(old.service.probe, { codex: true, agy: false });
  assert.equal(old.service.diagnosticError, '');

  probeError = Object.assign(new Error('找不到项目目录'), {remote:true, code:-32000});
  assert.equal((await status()).service?.diagnosticError, probeError.message);
  probeError = Object.assign(new Error('Method not found'), {remote:true, code:-32601});
  assert.equal((await status()).service?.diagnosticError, '');
  version = 'test';
  calls.length = 0;
  diagnosticError = new Error('SSH 连接超时');
  const failed = await status();
  assert.equal(failed.service?.basicDiagnostics, false);
  assert.equal(failed.service.diagnosticError, diagnosticError.message);
  assert.ok(!calls.includes('probe'));
  diagnosticError = undefined;
  version = new Error('读取版本超时');
  const partial = await status();
  assert.equal(partial.service?.agent?.user, 'fixture');
  assert.equal(partial.service.version, '版本读取失败');
  assert.equal(partial.service.diagnosticError, version.message);
  assert.ok(!calls.includes('probe'));

  expectedPaths = project;
  diagnosticError = unsupported;
  probeError = undefined;
  assert.deepEqual(await workspace.probe(project), { codex: true, agy: false });
  diagnosticError = new Error('项目目录无法访问');
  await assert.rejects(workspace.probe(project), /项目目录无法访问/);
});

test('项目命令和只读 PR 查询使用会话的实际工作树', async t => {
  const {execFileSync} = await import('node:child_process');
  const {setTimeout: sleep} = await import('node:timers/promises');
  const root = mkdtempSync(join(tmpdir(),'maestro-actions-')), tree=join(root,"work 'tree");
  mkdirSync(tree);
  execFileSync('git',['init','-q','-b','topic',tree]);
  const path = process.env.PATH;
  writeFileSync(join(root,'ssh'),'#!/bin/sh\nfor arg do cmd=$arg; done\nexport HOME="$(dirname "$0")"\nexec sh -c "$cmd"\n',{mode:0o700});
  writeFileSync(join(root,'gh'),`#!/bin/sh
test "$*" = 'pr view --json number,title,url,state,statusCheckRollup,headRefOid,baseRefOid,files,changedFiles' && test "$(git symbolic-ref --short HEAD)" = topic || exit 1
if test -f no-pr; then echo "no pull requests found for branch topic" >&2; exit 1; fi
if test -f auth-error; then echo "gh auth login" >&2; exit 1; fi
head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
if test -f new-head; then head=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; fi
echo '{"headRefOid":"'"$head"'","baseRefOid":"cccccccccccccccccccccccccccccccccccccccc","changedFiles":1,"files":[{"path":"src/demo.ts"}],"number":3,"title":"修复","state":"OPEN","url":"https://example.com/pr","statusCheckRollup":[{"name":"build","conclusion":"FAILURE","detailsUrl":"https://example.com/check"},{"context":"lint","state":"PENDING"}]}'
`,{mode:0o700});
  process.env.PATH=root+':'+path;
  const store=new Store(':memory:'), w=new Workspace(store);
  t.after(async()=>{ await w.shutdown();store.close();process.env.PATH=path;rmSync(root,{recursive:true,force:true}); });
  const project=w.addProject({name:'demo',target:'dev',cwd:root});
  const id=w.createSession({projectId:project,agent:'codex'});
  store.db.prepare('INSERT INTO worktrees VALUES(?,?,?,?)').run('tree',project,tree,'topic');
  store.db.prepare('INSERT INTO session_trees VALUES(?,?)').run(id,'tree');
  const [action]=w.saveAction(project,{id:'',name:'本地 CI',command:'pwd; for i in 1 2 3 4 5 6 7 8 9 10; do test -f finish && break; sleep 0.5; done; echo 检查失败 >&2; exit 9'});
  assert.equal(await w.actionResult(id),null);
  assert.ok((await w.runAction(id,action.id))?.running);
  await assert.rejects(w.runAction(id,action.id),/正在运行/);
  writeFileSync(join(tree,'finish'),'');
  let result=await w.actionResult(id);
  for(let i=0;result?.running && i<50;i++){ await sleep(50); result=await w.actionResult(id); }
  assert.equal(result?.exitCode,9);
  assert.equal(result.output,tree+'\n检查失败\n');
  assert.equal(w.saveAction(project,{...action,name:'快速 CI'})[0].name,'快速 CI');
  assert.deepEqual(w.deleteAction(project,action.id),[]);
  const pr=await w.pullRequest(id);
  assert.equal(pr?.number,3);
  assert.deepEqual(pr?.checks.map(c=>c.state),['FAILURE','PENDING']);
  assert.equal(pr.checks[0].url,'https://example.com/check');
  const reviewer = await w.createCommitReview(id,pr.url,pr.base,pr.head);
  assert.equal(store.session(reviewer).agent,'agy');
  assert.equal(store.tree(reviewer)?.cwd,tree);
  assert.equal(await w.createCommitReview(id,pr.url,pr.base,pr.head),reviewer);
  assert.match(w.handoffDraft(reviewer),/src\/demo\.ts/u);
  assert.ok(w.handoffDraft(reviewer).includes(pr.base+'...'+pr.head));
  store.bind(reviewer,reviewer,'fixture');
  store.apply(reviewer,{
    session:{seq:3,state:'idle',requests:[],turn:'review-turn',outcome:'completed'},
    events:[
      {seq:1,entry:{key:'review-turn/user',kind:'user',body:w.handoffDraft(reviewer),time:1}},
      {seq:2,entry:{key:'review-turn/ai:1',kind:'assistant',body:'src/demo.ts:5 缺少空值检查。',time:1}},
      {seq:3,entry:{key:'review-turn/state',kind:'state',body:JSON.stringify({state:'idle',turn:'review-turn',outcome:'completed'}),time:2}},
    ],
  });
  writeFileSync(join(tree,'new-head'),'');
  await assert.rejects(w.createCommitReview(id,pr.url,pr.base,pr.head),/提交已改变/);
  const updated=await w.pullRequest(id);
  assert.notEqual(updated?.head,pr.head);
  assert.equal(updated?.reviews[0].head,pr.head);
  assert.match(updated?.reviews[0].result || '',/demo.ts:5/);
  writeFileSync(join(tree,'auth-error'),'');
  await assert.rejects(w.pullRequest(id),/gh auth login/);
  writeFileSync(join(tree,'no-pr'),'');
  assert.equal(await w.pullRequest(id),null);
});
