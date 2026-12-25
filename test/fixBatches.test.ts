import {test} from 'node:test';
import assert from 'node:assert/strict';
import {batchIssues,deliverySummary,summarizeBatch,type BatchItem,type FixBatchReport,type IntegrationCheck} from '../src/core/fixBatches.ts';

test('批量修复按行导入，去掉空行，拒绝重复和超量输入',()=>{
  assert.deepEqual(batchIssues(' A-1 \r\n\nA-2',' 验收 ','src\ntest '),[
    {issue:'A-1',acceptance:'验收',scope:'src\ntest'},
    {issue:'A-2',acceptance:'验收',scope:'src\ntest'}
  ]);
  assert.throws(()=>batchIssues('A-1\na-1','a','.'),/重复/);
  assert.throws(()=>batchIssues('a','a','.'),/2 至 20/);
  assert.throws(()=>batchIssues(Array.from({length:21},(_,i)=>String(i)).join('\n'),'a','.'),/2 至 20/);
});

test('批量修复只比较通过验收的任务，单独列出阻塞和等待审批的任务',()=>{
  const run:BatchItem={id:'a',issue:'A',phase:'passed',firstPass:true,interventions:0,reworks:0,started:1,stopping:false,paths:['a','a','b']};
  const summary=summarizeBatch([run,{...run,id:'b',paths:['a','d'],omitted:2,interventions:1},
    {...run,id:'c',phase:'blocked',interventions:2},{...run,id:'d',phase:'reviewing',waiting:'ask'}]);
  assert.equal(summary.autonomous,1);
  assert.equal(summary.interventions,3);
  assert.equal(summary.omitted,2);
  assert.equal(summary.passed,2);
  assert.deepEqual(summary.overlaps.map(([path,items])=>[path,items.map(i=>i.id)]),[['a',['a','b']]]);
  assert.deepEqual(summary.attention.map(i=>i.id),['c','d']);
});

test('交付工作树的摘要区分部分验收，不附加未选缺陷、绝对路径、命令和测试日志',()=>{
  const items:BatchItem[]=['T-1','T-2','T-3'].map(id=>({id,issue:id,phase:'passed',firstPass:true,interventions:0,reworks:0,started:1,stopping:false}));
  const report:FixBatchReport={id:'batch',name:'回归检查',started:1,parallel:1,revision:1,paused:false,total:3,completed:3,queued:0,blocked:0,
    items,base:{head:'base-revision',branch:'refs/heads/main'},checkCommand:'internal check'};
  const check:IntegrationCheck={id:'check',automatic:false,sources:['T-1','T-3'],started:2,ended:3,state:'passed',output:'internal result',fingerprint:'signature',
    delivery:{state:'ready',tree:{id:'tree',cwd:'/private/dir',branch:'maestro/tree'}}};
  const summary=deliverySummary(report,check);
  assert.match(summary,/部分集成验收通过（2\/3 项）/u);
  for(const part of ['T-1','T-3','base-revision','maestro/tree','signature']) assert.ok(summary.includes(part));
  assert.doesNotMatch(summary,/T-2|internal|private/u);
  assert.throws(()=>deliverySummary(report,{...check,state:'failed'}),/不完整/);
  assert.throws(()=>deliverySummary(report,{...check,delivery:{state:'cleaned'}}),/不完整/);
});
