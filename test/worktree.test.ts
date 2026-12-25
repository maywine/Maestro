import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('../src/core/worktree.py',import.meta.url));

function project(t:TestContext,crlf=false) {
  const home=mkdtempSync(join(tmpdir(),'maestro-verified-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const cwd=join(home,'repo');
  mkdirSync(join(cwd,'src'),{recursive:true});
  const env={...process.env,HOME:home,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
  const git=(...args:string[])=>execFileSync('git',args,{cwd,env,encoding:'utf8'}).trim();
  const run=(request:object)=>{
    const result=spawnSync('python3',['-I',script],{cwd,env,encoding:'utf8',input:JSON.stringify(request)});
    if(result.status!==0)throw new Error(result.stderr);
    return JSON.parse(result.stdout);
  };
  git('init','-q','-b','main');
  git('config','user.name','Fixture');
  git('config','user.email','test@invalid');
  for(const name of ['a','b','src/a','lines'])writeFileSync(join(cwd,name),name==='lines'?'one\nold\nthree\n':'old\n');
  if(crlf){
    writeFileSync(join(cwd,'.gitattributes'),'check.sh text eol=crlf\n');
    writeFileSync(join(cwd,'check.sh'),'#!/bin/sh\r\nexit 0\r\n',{mode:0o755});
  }
  git('add','.');
  git('commit','-qm','base');
  const head=git('rev-parse','HEAD');
  const id=randomUUID();
  const {tree}=run({mode:'fixInspect',key:'preparing',tree:{},id});
  const root:string=tree.cwd;
  const check=(scope:string,text:string,replay?:object)=>run({
    mode:'fixInspect',key:'checking',id,tree:{head,scope,replay},message:{text},
  });
  const title='fix: verified contents';
  const branch='refs/heads/maestro-release/'+id;
  const release=(fingerprint:string,scope='a',mode='releaseCommit')=>run({
    mode,ship:{base:head,title,snapshot:{id,scope,fingerprint}},
  });
  return {git,root,cwd,head,check,release,title,branch,home};
}

test('Git 换行转换隐藏的越界修改不能通过验收或发布',t=>{
  const {git,root,check,release,branch}=project(t,true);
  writeFileSync(join(root,'a'),'fixed\n');
  const {fingerprint}=check('a','true');
  writeFileSync(join(root,'check.sh'),'#!/bin/sh\nexit 0\n');
  assert.equal(git('-C',root,'diff','--name-only'),'a');
  assert.throws(()=>check('a','./check.sh'),/检出|授权路径/);
  for(const mode of ['releasePreview','releaseCommit']){
    assert.throws(()=>release(fingerprint,'a',mode),/验收|检出/);
  }
  assert.equal(git('for-each-ref','--format=%(refname)',branch),'');
});

test('验收只运行一次，读取独立检出的交付内容并核对换行转换',t=>{
  const {git,root,check,release,home}=project(t,true);
  writeFileSync(join(root,'a'),'fixed\n');
  const accepted=check('a','echo run >> "$HOME/runs"; pwd; cat a; wc -c < check.sh');
  assert.equal(accepted.exitCode,0);
  assert.notEqual(accepted.output.split('\n')[0],root);
  assert.equal(readFileSync(join(home,'runs'),'utf8'),'run\n');
  const saved=release(accepted.fingerprint);
  assert.equal(git('show',saved.commit+':a'),'fixed');
  const delivered=join(home,'delivered');
  git('worktree','add','-q','--detach',delivered,saved.commit);
  const script=readFileSync(join(delivered,'check.sh'),'utf8');
  assert.equal(script,'#!/bin/sh\r\nexit 0\r\n');
  assert.equal(accepted.output.trim().split('\n').at(-1)!.trim(),String(script.length));
  writeFileSync(join(root,'check.sh'),'#!/bin/sh\nexit 2\n');
  assert.throws(()=>check('.','true'),/检出/);
});

test('Git 检出规则在验收后变化时停止发布',t=>{
  const {root,cwd,check,release}=project(t,true);
  writeFileSync(join(root,'a'),'fixed\n');
  const {fingerprint}=check('a','true');
  writeFileSync(join(cwd,'.git/info/attributes'),'check.sh text eol=lf\n');
  for(const mode of ['releasePreview','releaseCommit'])
    assert.throws(()=>release(fingerprint,'a',mode),/检出/);
});

for(const flag of ['assume-unchanged','skip-worktree','core.ignoreStat']){
  test('验收前拒绝可能隐藏已跟踪文件变化的 '+flag,t=>{
    const {git,root,check}=project(t);
    writeFileSync(join(root,'a'),'fixed\n');
    if(flag==='core.ignoreStat')git('config',flag,'true');
    else git('-C',root,'update-index','--'+flag,'b');
    writeFileSync(join(root,'b'),'hidden\n');
    assert.throws(()=>check('a','touch ran; test "$(cat b)" = hidden'),/索引|ignoreStat/);
    assert.ok(!existsSync(join(root,'ran')));
    if(flag==='core.ignoreStat')git('config',flag,'false');
    else git('-C',root,'update-index','--no-'+flag,'b');
    assert.throws(()=>check('a','true'),/授权路径/);
  });
}

test('验收时和验收后设置隐藏标志都使结果失效',t=>{
  const {git,root,check,release,branch}=project(t);
  writeFileSync(join(root,'a'),'fixed\n');
  const {fingerprint}=check('a','true');
  assert.throws(()=>check('a','git update-index --assume-unchanged b && echo hidden > b'),/索引/);
  assert.equal(git('-C',root,'ls-files','-v','b'),'H b');
  git('-C',root,'update-index','--assume-unchanged','b');
  writeFileSync(join(root,'b'),'hidden\n');
  for(const mode of ['releasePreview','releaseCommit']){
    assert.throws(()=>release(fingerprint,'a',mode),/索引/);
  }
  assert.equal(git('for-each-ref','--format=%(refname)',branch),'');
});

test('发布时核对完整的验收文件树，已有分支只复用匹配的签署提交',t=>{
  const {git,root,head,check,release,title,branch}=project(t);
  writeFileSync(join(root,'a'),'fixed\n');
  rmSync(join(root,'b'));
  writeFileSync(join(root,'src','new_test.go'),'test\n');
  const {fingerprint}=check('.','true');
  const publish=()=>release(fingerprint,'.');
  const saved=publish();
  assert.deepEqual(publish(),saved);
  assert.deepEqual(saved.tests,['src/new_test.go']);
  assert.equal(git('show',saved.commit+':a'),'fixed');
  assert.equal(git('diff','--name-status',head,saved.commit),'M\ta\nD\tb\nA\tsrc/new_test.go');
  const tree=git('rev-parse',saved.commit+'^{tree}');
  const message=git('show','-s','--format=%B',saved.commit);
  git('read-tree',tree);
  git('update-index','--chmod=+x','a');
  const changedMode=git('write-tree');
  git('update-index','--cacheinfo','100644',git('rev-parse',saved.commit+':src/new_test.go'),'a');
  const changedBytes=git('write-tree');
  for(const other of [
    git('commit-tree',tree,'-p',head,'-m',title),
    git('commit-tree',tree,'-p',head,'-m',message.replace(title,'other')),
    git('commit-tree',tree,'-p',saved.commit,'-m',message),
    git('commit-tree',head+'^{tree}','-p',head,'-m',message),
    git('commit-tree',changedMode,'-p',head,'-m',message),
    git('commit-tree',changedBytes,'-p',head,'-m',message),
  ]){
    git('update-ref',branch,other);
    assert.throws(publish,/提交|验收/);
    assert.equal(git('rev-parse',branch),other);
  }
});

test('回放补丁不受 diff.noprefix 和自定义前缀影响',t=>{
  const {git,root,head,check}=project(t);
  writeFileSync(join(root,'src','a'),'fixed\n');
  const verify=()=>check('src/a','test "$(cat src/a)" = fixed && test "$(cat a)" = old',{before:head});
  assert.equal(verify().exitCode,0);
  git('config','diff.noprefix','true');
  assert.equal(verify().exitCode,0);
  git('config','diff.noprefix','false');
  git('config','diff.srcPrefix','old/dir/');
  git('config','diff.dstPrefix','new/dir/');
  assert.equal(verify().exitCode,0);
});

test('回放单行修改不继承 diff.context=0',t=>{
  const {git,root,head,check}=project(t);
  writeFileSync(join(root,'lines'),'one\nfixed\nthree\n');
  git('config','diff.context','0');
  assert.equal(check('lines','test "$(sed -n 2p lines)" = fixed',{before:head}).exitCode,0);
});

test('回放和发布在检出钩子失败时清除临时工作树登记',t=>{
  const {git,root,cwd,head,check,release}=project(t);
  writeFileSync(join(root,'a'),'fixed\n');
  const {fingerprint}=check('a','true');
  const list=()=>git('worktree','list','--porcelain');
  const before=list();
  const hook=join(cwd,'.git','hooks','post-checkout');
  writeFileSync(hook,'#!/bin/sh\necho checkout-failed >&2\nexit 1\n',{mode:0o700});
  for(const run of [()=>check('a','true',{before:head}),()=>release(fingerprint)]){
    assert.throws(run,/checkout-failed/);
    assert.equal(list(),before);
  }
  rmSync(hook);
  assert.equal(check('a','true',{before:head}).exitCode,0);
  assert.ok(release(fingerprint).commit);
  assert.equal(list(),before);
});
