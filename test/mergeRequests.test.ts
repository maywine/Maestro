import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {test,type TestContext} from 'node:test';
import {Store} from '../src/core/store.ts';
import {inspectHost} from '../src/core/ssh.ts';
import {checkEvidenceURL} from '../src/ui/reviewNotes.ts';
import {Workspace} from '../src/core/workspace.ts';
import {defaultBase,defaultHead,endpoint,glabFixture,mrData,mrUrl,repoPath,saveResponses} from './gitlabFixture.ts';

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
  return {w,id,cwd,dir,project:w.store.project(projectId)};
}

const lookup = 'projects/team%2Fnested%2Frepo/merge_requests?state=opened&scope=all&source_branch=feature%2Fone&per_page=100';
const statusesEndpoint='projects/9/repository/commits/'+defaultHead+'/statuses?per_page=100';
const statusPath=statusesEndpoint+'&ref=feature%2Fone';
const pipelineStatuses=statusPath+'&pipeline_id=17';

test('手动选择检查时只保留可公开的构建路径',()=>{
  const link='https://ci.example.com/job/unit/18/';
  assert.equal(checkEvidenceURL(link+'?token=fixture#signature'),link);
  assert.equal(checkEvidenceURL('https://user:pass@ci.example.com/job/'),'');
  assert.equal(checkEvidenceURL('invalid?token=fixture'),'');
});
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
  [pipelineStatuses]:[{name:'jenkins',ref:'feature/one',sha:defaultHead,status:'failed',target_url:'https://ci.example.com/job/test/11/'},
    {name:'other',ref:'feature/one',sha:'c'.repeat(40),status:'success'}],
};

test('GitLab 只计入当前 MR 分支和流水线的检查，拒绝同一提交上的其他失败',async t=>{
  const {w,id,cwd}=setup(t);
  const mr=mrData();
  const active={name:'unit',sha:defaultHead,ref:mr.source_branch,pipeline_id:17,status:'success'};
  const foreign={...active,name:'other',ref:'other/branch',status:'failed'};
  const checks=[active,foreign,{...active,name:'previous',pipeline_id:16,status:'failed'},
    {...active,name:'other-pipeline',pipeline_id:undefined,pipeline:{id:16},status:'failed'},
    {...active,name:'unbound',ref:null,status:'failed'}];
  const current={...mr,head_pipeline:{...mr.head_pipeline,ref:mr.source_branch,status:'success'}};
  saveResponses(cwd,{...responses,[endpoint]:current,[pipelineStatuses]:checks,[statusesEndpoint]:checks});
  const result=await w.pullRequest(id);
  assert.deepEqual(result?.checks.map(c=>[c.name,c.state]),[['GitLab 流水线 #17','SUCCESS'],['unit','SUCCESS']]);
  assert.deepEqual(result?.warnings,[]);
  assert.ok(readFileSync(join(cwd,'.git/requests'),'utf8').split('\n').includes(pipelineStatuses));
  saveResponses(cwd,{...responses,[endpoint]:{...mr,head_pipeline:null},[statusPath]:[active,foreign]});
  assert.deepEqual((await w.pullRequest(id))?.checks.map(c=>c.name),['unit']);
  const ref='refs/merge-requests/42/head';
  saveResponses(cwd,{...responses,[endpoint]:{...mr,head_pipeline:{...mr.head_pipeline,ref}},
    [statusesEndpoint+'&ref='+encodeURIComponent(ref)+'&pipeline_id=17']:[{...active,ref},foreign]});
  assert.deepEqual((await w.pullRequest(id))?.checks.map(c=>c.name),['GitLab 流水线 #17','unit']);
  saveResponses(cwd,{...responses,[endpoint]:{...mr,head_pipeline:{...mr.head_pipeline,ref:'other',status:'failed'}}});
  const unrelated=await w.pullRequest(id);
  assert.deepEqual(unrelated?.checks,[]);
  assert.match(unrelated?.warnings?.[0] || '',/流水线/);
  const updated={...current,head_pipeline:{...current.head_pipeline,id:18}};
  saveResponses(cwd,{...responses,[endpoint]:{versions:[current,updated]}});
  await assert.rejects(w.pullRequest(id),/流水线/);
});

test('修复工作树在创建前检查 MR 项目目录，创建后核对失败只回收本次资源',async t=>{
  const {dir,cwd,project}=setup(t);
  const git=(...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const commit=(title:string)=>{
    git('add','.');
    git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm',title);
    return git('rev-parse','HEAD');
  };
  writeFileSync(join(cwd,'base.txt'),'base');
  const before=commit('before');
  const subdir=join(cwd,'src','子目录');
  mkdirSync(subdir,{recursive:true});
  writeFileSync(join(subdir,'file.txt'),'content');
  const head=commit('project');
  const worktrees=git('worktree','list','--porcelain');
  const branches=()=>git('for-each-ref','--format=%(refname)','refs/heads/maestro');
  const prepare=(id:string,head:string)=>inspectHost({...project,cwd:subdir},'worktree',
    {mode:'fixInspect',key:'preparing',id,tree:{gitlab:{head}}});
  const hook=join(cwd,'.git/hooks/post-checkout');
  const marker=join(dir,'checkout');
  writeFileSync(hook,'#!/bin/sh\ntouch "$HOME/checkout"\n',{mode:0o700});
  for(let attempt=0;attempt<2;attempt++){
    await assert.rejects(prepare(randomUUID(),before),/项目目录/);
    assert.ok(!existsSync(marker));
    assert.equal(git('worktree','list','--porcelain'),worktrees);
    assert.equal(branches(),'');
  }
  writeFileSync(hook,'#!/bin/sh\nmv src moved\n',{mode:0o700});
  const id=randomUUID();
  await assert.rejects(prepare(id,head),/工作树|项目目录/);
  assert.ok(!existsSync(join(dir,'.local/share/maestro/worktrees',id)));
  assert.equal(git('worktree','list','--porcelain'),worktrees);
  assert.equal(branches(),'');
  writeFileSync(hook,'#!/bin/sh\nexit 1\n',{mode:0o700});
  await assert.rejects(prepare(id,head));
  assert.equal(git('worktree','list','--porcelain'),worktrees);
  assert.equal(branches(),'');
  rmSync(hook);
  git('branch','maestro/'+id,head);
  await assert.rejects(prepare(id,head));
  assert.equal(branches(),'refs/heads/maestro/'+id);
  assert.equal(git('worktree','list','--porcelain'),worktrees);
  assert.equal(readFileSync(join(subdir,'file.txt'),'utf8'),'content');
});

test('发布按已核对的远端旧值更新分支，保留并发删除、回退和同名新分支',async t=>{
  const {cwd,dir,project}=setup(t);
  const git=(...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const commit=(title:string)=>{
    git('-c','user.name=Fixture','-c','user.email=test@invalid','commit','--allow-empty','-qm',title);
    return git('rev-parse','HEAD');
  };
  const ancestor=commit('ancestor');
  const base=commit('base');
  const sha=commit('fix');
  const branch='feature/one';
  const ref='refs/heads/'+branch;
  const bare=join(dir,'remote.git');
  git('clone','-q','--bare',cwd,bare);
  const remote=(...args:string[])=>git('-C',bare,...args);
  remote('update-ref','refs/heads/main',base);
  const head=()=>remote('for-each-ref','--format=%(objectname)',ref);
  writeFileSync(join(dir,'bridge.sh'),`#!/bin/sh
set -eu
case "$*" in
  *git-upload-pack*) exec git-upload-pack "$HOME/remote.git";;
  *git-receive-pack*)
    case "$(cat "$HOME/change")" in
      delete) git -C "$HOME/remote.git" update-ref -d ${ref};;
      rewind|create) git -C "$HOME/remote.git" update-ref ${ref} ${ancestor};;
      same) git -C "$HOME/remote.git" update-ref ${ref} ${sha};;
    esac
    exec git-receive-pack "$HOME/remote.git";;
  *) exit 1;;
esac
`,{mode:0o700});
  git('config','core.sshCommand','"$HOME/bridge.sh"');
  const origin=await inspectHost(project,'gitlab',{action:'releaseOrigin',cwd,ship:{branch,target:'main'}});
  const push=(change:string,existing=true,expected=base,discussion?:object)=>{
    writeFileSync(join(dir,'change'),change);
    saveResponses(cwd,{...responses,[endpoint]:mrData(expected),[lookup]:[mrData(sha)],[endpoint+'/discussions/thread']:discussion});
    const mr=existing?{url:mrUrl,head:expected,base:defaultBase}:undefined;
    const pending=discussion?[{id:'thread',note:7,last:7,text:'@alice  失败',path:'demo.txt',line:4}]:[];
    return inspectHost(project,'gitlab',{action:'releasePush',cwd,ship:{...origin,mr,base:expected,local:branch,commit:sha,pending,reply:false}});
  };
  remote('update-ref',ref,base);
  const first={id:7,author:{username:'alice'},body:'失败',resolvable:true,resolved:false,position:{new_path:'demo.txt',new_line:4}};
  for(const notes of [[{...first,body:'撤回'}],[{...first,resolved:true}],[{...first,position:{new_path:'demo.txt',new_line:8}}],[first,{id:8,body:'新增'}]]){
    await assert.rejects(push('none',true,base,{id:'thread',notes}),/变化|解决|新回复/);
    assert.equal(head(),base);
  }
  for(const [change,expected] of [['delete',''],['rewind',ancestor],['create',ancestor],['same',sha]]){
    await t.test(change,async()=>{
      const existing=change==='delete'||change==='rewind';
      if(existing) remote('update-ref',ref,base);
      else remote('update-ref','-d',ref);
      await assert.rejects(push(change,existing),/推送未确认/);
      assert.equal(head(),expected);
    });
  }
  remote('update-ref',ref,ancestor);
  await assert.rejects(push('none',true,ancestor),/提交基准/);
  assert.equal(head(),ancestor);
  remote('update-ref','-d',ref);
  remote('update-ref','refs/heads/main',ancestor);
  await assert.rejects(inspectHost(project,'gitlab',{action:'releaseTarget',cwd,ship:{...origin,base}}),/基准.*目标分支/);
  await assert.rejects(push('none',false),/基准.*目标分支/);
  assert.equal(head(),'');
  git('config','--add','push.pushOption','ci.skip');
  git('config','--add','push.pushOption','merge_request.merge_when_pipeline_succeeds');
  remote('config','receive.advertisePushOptions','true');
  writeFileSync(join(bare,'hooks','pre-receive'),`#!/bin/sh
test -z "$GIT_PUSH_OPTION_0" && test -z "$GIT_PUSH_OPTION_1"
`,{mode:0o700});
  remote('update-ref',ref,base);
  assert.equal((await push('none')).url,mrUrl);
  assert.equal(head(),sha);
  remote('update-ref','refs/heads/main',base);
  remote('update-ref','-d',ref);
  assert.equal((await push('none',false)).url,mrUrl);
  assert.equal(head(),sha);
});

test('讨论已关闭时只确认既有回复，拦截回复之前插入的其他意见',async t=>{
  const {cwd,project}=setup(t);
  const {repo,remoteKey}=await inspectHost(project,'gitlab',{action:'releaseOrigin',cwd,ship:{branch:'feature/one',target:'main'}});
  const note={id:'thread',note:7,last:7,text:'@alice  失败',replyId:9,replyBody:'已提交',replyAuthorId:18};
  const ship={repo,remoteKey,branch:'feature/one',target:'main',commit:defaultHead,mr:{url:mrUrl},
    reply:true,resolve:true,pending:[note]};
  const retry=(notes:object[])=>{
    saveResponses(cwd,{...responses,[endpoint+'/discussions/thread']:{id:note.id,notes}});
    return inspectHost(project,'gitlab',{action:'releaseReply',cwd,ship});
  };
  const first={id:7,author:{username:'alice'},body:'失败',resolvable:true,resolved:false};
  const posted={id:9,body:'已提交',author:{id:18}};
  await assert.rejects(retry([first,{id:8,body:'其他意见'},posted]),/新回复/);
  await assert.rejects(retry([{...first,body:'更新要求'},posted]),/内容已变化/);
  await assert.rejects(retry([first,{...posted,id:10}]),/原回复已变化/);
  await assert.rejects(retry([first,{...posted,body:'未修复'}]),/回复.*变化/);
  await assert.rejects(retry([first,{...posted,author:{id:19}}]),/回复.*变化/);
  await assert.rejects(retry([first,{...posted,author:undefined}]),/回复.*变化/);
  assert.deepEqual(await retry([{...first,resolved:true},posted]),{replyId:9,resolved:true});
  note.replyBody='';
  note.replyAuthorId=0;
  await assert.rejects(retry([first,posted]),/缺少核对记录/);
});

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

test('跨仓库 MR 从目标项目读取父项目流水线，拒绝无关项目和跨仓库推送',async t=>{
  const {w,id,cwd,project}=setup(t);
  execFileSync('git',['-C',cwd,'remote','add','upstream','https://gitlab.example.com/team/base.git']);
  const target=endpoint.replace('team%2Fnested%2Frepo','team%2Fbase');
  const url=mrUrl.replace(repoPath,'team/base');
  const targetStatuses=pipelineStatuses.replace('projects/9/','projects/10/');
  const data=(projectId:number)=>({...responses,[pipelineStatuses]:[],
    [target]:{...mrData(),web_url:url,target_project_id:10,head_pipeline:{...mrData().head_pipeline,project_id:projectId,status:'failed'}},
    [targetStatuses]:[{name:'parent-unit',ref:'feature/one',sha:defaultHead,status:'failed',pipeline_id:17},
      {name:'other',ref:'feature/one',sha:defaultHead,status:'failed',pipeline_id:17,project_id:91}],
    [target+'/discussions?per_page=100']:[],[target+'/diffs?per_page=100']:[{new_path:'other.ts'}]});
  const query={provider:'gitlab' as const,reference:url};
  saveResponses(cwd,data(10));
  const mr=await w.pullRequest(id,query);
  assert.deepEqual(mr?.checks.map(c=>c.name),['GitLab 流水线 #17','parent-unit']);
  assert.deepEqual(mr?.warnings,[]);
  saveResponses(cwd,data(91));
  const unknown=await w.pullRequest(id,query);
  assert.deepEqual(unknown?.checks,[]);
  assert.match(unknown?.warnings?.[0]||'',/项目/);
  execFileSync('git',['-C',cwd,'remote','remove','upstream']);
  const preview=await inspectHost(project,'gitlab',{action:'releaseOrigin',cwd,ship:{branch:'topic',target:'main',base:defaultHead,mr:{url}}});
  assert.equal(preview.remoteKey,'');
  assert.match(preview.pushDisabledReason,/跨仓库/);
  const requests=readFileSync(join(cwd,'.git/requests'),'utf8');
  assert.ok(requests.includes(targetStatuses));
  assert.doesNotMatch(requests,/projects\/(9|91)\/repository\/commits/);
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

test('Jenkins 主动触发后只接受本次队列的构建，仅监控时仍按提交查找',async t=>{
  const {dir,project}=setup(t);
  const calls:string[]=[];
  let location='/ci/queue/item/77/';
  let executable=false;
  let cancelled=false;
  const actions:object[]=[{lastBuiltRevision:{SHA1:defaultHead}}];
  const old={number:20,queueId:70,building:false,result:'FAILURE',actions};
  const current={number:21,queueId:77,building:true,result:'SUCCESS',actions};
  const server=createServer((req,res)=>{
    const path=req.url!.split('?')[0];
    calls.push(path);
    if(req.method==='POST')return res.writeHead(201,location?{Location:location}:{}).end();
    if(path==='/ci/queue/item/77/api/json')return res.end(JSON.stringify({
      id:77,cancelled,task:{url:job},executable:executable?{number:21,url:job+'21/'}:undefined,
    }));
    if(path==='/ci/job/unit/api/json')return res.end(JSON.stringify({builds:[old]}));
    if(path==='/ci/job/unit/20/api/json')return res.end(JSON.stringify(old));
    if(path==='/ci/job/unit/21/api/json')return res.end(JSON.stringify(current));
    res.writeHead(404).end();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.close();});
  const address=server.address();
  assert.ok(address && typeof address==='object');
  const root='http://127.0.0.1:'+address.port+'/ci';
  const job=root+'/job/unit/';
  writeFileSync(join(dir,'controller'),root);
  const monitor=(trigger:boolean,queueId?:number,buildNumber?:number)=>
    inspectHost(project,'jenkins',{job,commit:defaultHead,trigger,queueId,buildNumber});
  const {queueId}=await monitor(true);
  assert.equal(queueId,77);
  for(const result of ['FAILURE','SUCCESS']){
    old.result=result;
    assert.equal((await monitor(false,queueId)).state,'QUEUED');
  }
  assert.ok(!calls.includes('/ci/job/unit/api/json'));
  cancelled=true;
  await assert.rejects(monitor(false,queueId),/取消/);
  cancelled=false;
  executable=true;
  const active=await monitor(false,queueId);
  assert.equal(active.state,'IN_PROGRESS');
  assert.equal(active.number,21);
  current.building=false;
  calls.length=0;
  assert.equal((await monitor(false,queueId,active.number)).state,'SUCCESS');
  assert.deepEqual(calls,['/ci/job/unit/21/api/json']);
  current.queueId=70;
  await assert.rejects(monitor(false,queueId,21),/队列/);
  current.queueId=77;
  const requestOnly=[{parameters:[{name:'GIT_COMMIT',value:defaultHead}]}];
  current.actions=requestOnly;
  await assert.rejects(monitor(false,queueId,21),/提交/);
  current.building=true;
  assert.equal((await monitor(false,queueId,21)).state,'IN_PROGRESS');
  current.building=false;
  old.actions=requestOnly;
  assert.equal((await monitor(false)).state,'QUEUED');
  old.actions=actions;
  current.actions=[{lastBuiltRevision:{SHA1:defaultBase}}];
  await assert.rejects(monitor(false,queueId,21),/提交/);
  old.result='FAILURE';
  assert.equal((await monitor(false)).state,'FAILURE');
  for(location of ['',root+'/other/queue/item/77/','https://example.com/ci/queue/item/77/']){
    await assert.rejects(monitor(true),/队列/);
  }
});
