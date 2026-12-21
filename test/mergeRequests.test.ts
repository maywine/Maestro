import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {test,type TestContext} from 'node:test';
import {Store} from '../src/core/store.ts';
import {Workspace} from '../src/core/workspace.ts';
import {defaultHead,endpoint,glabFixture,mrData,mrUrl,repoPath,saveResponses} from './gitlabFixture.ts';

function setup(t: TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'maestro-glab-'));
  const cwd=join(dir,"user's repo");
  execFileSync('git',['init','-q','-b','feature/one',cwd]);
  execFileSync('git',['-C',cwd,'remote','add','origin','git@gitlab.example.com:'+repoPath+'.git']);
  glabFixture(dir);
  writeFileSync(join(dir,'ssh'),`#!/bin/sh
for arg do cmd=$arg; done
export HOME="$(dirname "$0")"
unset JENKINS_AUTH JENKINS_URL
if test -f "$HOME/controller"; then export JENKINS_URL="$(cat "$HOME/controller")"; fi
exec sh -c "$cmd"
`,{mode:0o700});
  const path=process.env.PATH;
  process.env.PATH=dir+':'+path;
  const store=new Store(':memory:');
  const w=new Workspace(store);
  t.after(async()=>{
    await w.shutdown();
    store.close();
    process.env.PATH=path;
    rmSync(dir,{recursive:true,force:true});
  });
  const projectId=w.addProject({name:'test',target:'dev',cwd});
  const id=w.createSession({projectId,agent:'codex'});
  return {w,id,cwd,dir};
}

const lookup = 'projects/team%2Fnested%2Frepo/merge_requests?state=opened&scope=all&source_branch=feature%2Fone&per_page=100';
const statusPath='projects/9/repository/commits/'+defaultHead+'/statuses?per_page=100';
const discussionsPath=endpoint+'/discussions?per_page=100';
const responses = {
  'projects/team%2Fnested%2Frepo':{id:9},
  [lookup]:[mrData(),{...mrData(),iid:77,source_project_id:10}],
  [endpoint]:mrData(),
  [endpoint+'/diffs?per_page=100']:[{new_path:'src/module.ts'}],
  [discussionsPath]:[
    {id:'thread',notes:[{id:7,author:{username:'alice'},body:'失败',resolvable:true,resolved:false,position:{head_sha:defaultHead,new_path:'module.ts',new_line:5}},
      {id:8,author:{username:'bob'},body:'正在核查'}]},
    {id:'old',notes:[{id:9,body:'旧意见',resolvable:true,resolved:false,position:{head_sha:'c'.repeat(40)}}]},
    {id:'done',notes:[{id:10,body:'已解决',resolvable:true,resolved:true}]},
  ],
  [statusPath]:[{name:'jenkins',sha:defaultHead,status:'failed',target_url:'https://ci.example.com/job/test/11/'},
    {name:'other',sha:'c'.repeat(40),status:'success'}],
};

test('GitLab 按当前分支和来源项目定位 MR，绑定审阅版本和未解决讨论',async t=>{
  const {w,id,cwd}=setup(t);
  saveResponses(cwd,responses);
  const mr=await w.pullRequest(id);
  assert.equal(mr?.provider,'gitlab');
  assert.equal(mr.url,mrUrl);
  assert.deepEqual(mr.paths,['src/module.ts']);
  assert.deepEqual(mr.checks.map(c=>c.state),['IN_PROGRESS','FAILURE']);
  assert.equal(mr.threads?.length,2);
  assert.equal(mr.threads[0].line,5);
  assert.match(mr.threads[0].text,/@bob/);
  assert.equal(mr.threads[1].previous,true);
  const query={provider:'gitlab' as const,reference:'!42'};
  const reviewer=await w.createCommitReview(id,mr.url,mr.base,mr.head,query);
  assert.equal(await w.createCommitReview(id,mr.url,mr.base,mr.head,query),reviewer);
  assert.match(w.handoffDraft(reviewer),/MR !42/);
  assert.ok(w.handoffDraft(reviewer).includes(mr.base+'...'+mr.head));
  saveResponses(cwd,{...responses,[endpoint]:mrData('d'.repeat(40))});
  await assert.rejects(w.createCommitReview(id,mr.url,mr.base,mr.head,query),/提交已改变/);
  const changed=await w.pullRequest(id,{...query,reference:mrUrl});
  assert.equal(changed?.reviews[0].head,defaultHead);
});

test('GitLab 区分空结果、歧义、认证失败和不完整的检查，拒绝换版与未知项目',async t=>{
  const {w,id,cwd}=setup(t);
  saveResponses(cwd,{...responses,[lookup]:[]});
  assert.equal(await w.pullRequest(id),null);
  saveResponses(cwd,{...responses,[lookup]:[mrData(),{...mrData(),iid:43}]});
  await assert.rejects(w.pullRequest(id),/多个合并请求/);
  saveResponses(cwd,{...responses,[lookup]:'401 secret-fixture'});
  await assert.rejects(w.pullRequest(id),e=>/登录状态/.test(String(e)) && !String(e).includes('secret-fixture'));
  const query={provider:'gitlab' as const,reference:'42'};
  saveResponses(cwd,{...responses,[endpoint]:{...mrData(),head_pipeline:{sha:'old'}},[statusPath]:'403',[discussionsPath]:'403'});
  const partial=await w.pullRequest(id,query);
  assert.equal(partial?.threads,null);
  assert.equal(partial.checks.length,0);
  assert.equal(partial.warnings?.length,3);
  saveResponses(cwd,{...responses,[endpoint]:{versions:[mrData(),mrData('d'.repeat(40))]}});
  await assert.rejects(w.pullRequest(id,query),/提交已改变/);
  const before=readFileSync(join(cwd,'.git/requests'),'utf8');
  await assert.rejects(w.pullRequest(id,{...query,reference:mrUrl.replace('gitlab.', 'other.')}),/本仓库/);
  assert.equal(readFileSync(join(cwd,'.git/requests'),'utf8'),before);
});

test('GitLab 跨仓库 MR 按目标项目读取讨论、按源项目读取提交检查',async t=>{
  const {w,id,cwd}=setup(t);
  execFileSync('git',['-C',cwd,'remote','add','upstream','https://gitlab.example.com/team/base.git']);
  const target=endpoint.replace('team%2Fnested%2Frepo','team%2Fbase');
  const targetUrl=mrUrl.replace(repoPath,'team/base');
  saveResponses(cwd,{...responses,[lookup]:[],[lookup.replace('team%2Fnested%2Frepo','team%2Fbase')]:[mrData()],
    [target]:{...mrData(),web_url:targetUrl},[target+'/discussions?per_page=100']:responses[discussionsPath],
    [target+'/diffs?per_page=100']:[{new_path:'other.ts'}]});
  const mr=await w.pullRequest(id);
  assert.equal(mr?.url,targetUrl);
  assert.equal(mr.checks.at(-1)?.state,'FAILURE');
  assert.equal(mr.threads?.length,2);
  assert.deepEqual(mr.paths,['other.ts']);
});

test('Jenkins 仅读取配置的构建，拒绝跨站、重定向和不明确的构建号，不返回凭据',async t=>{
  const {dir,w,id}=setup(t);
  const calls:string[]=[];
  const server=createServer((req,res)=>{
    calls.push(req.url!);
    assert.equal(req.method,'GET');
    if(req.url?.includes('/22/')) return res.writeHead(302,{Location:'/login'}).end();
    if(req.url?.includes('/23/')) return res.writeHead(403).end();
    res.end(JSON.stringify({number:21,building:false,result:'FAILURE',duration:5050,
      actions:[{lastBuiltRevision:{SHA1:defaultHead},parameters:[{name:'SECRET',value:'do not export'}]}]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const host='http://127.0.0.1:'+address.port;
  const root=host+'/jenkins';
  const job=root+'/job/test/job/topic%252Fbranch/';
  await assert.rejects(w.jenkinsBuild(id,job+'21/'),/JENKINS_URL/);
  writeFileSync(join(dir,'controller'),root);
  const build=await w.jenkinsBuild(id,job+'21/console');
  assert.equal(build.url,job+'21/');
  assert.equal(build.state,'FAILURE');
  assert.deepEqual(build.revisions,[defaultHead]);
  assert.ok(!JSON.stringify(build).includes('do not export'));
  assert.ok(calls[0].startsWith('/jenkins/job/test/job/topic%252Fbranch/21/api/json?'));
  await assert.rejects(w.jenkinsBuild(id,job+'22/'),/重定向/);
  await assert.rejects(w.jenkinsBuild(id,job+'23/'),/拒绝访问/);
  for (const link of [job+'lastBuild/', job+'21/?token=secret', host+'/job/other/21/', root+'/job/%2e%2e/21/',
    root.replace('127.0.0.1','localhost')+'/job/test/21/']) {
    await assert.rejects(w.jenkinsBuild(id,link));
  }
  assert.equal(calls.length,3);
});
