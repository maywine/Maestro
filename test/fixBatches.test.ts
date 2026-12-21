import {test} from 'node:test';
import assert from 'node:assert/strict';
import {batchIssues,summarizeBatch,type BatchItem} from '../src/core/fixBatches.ts';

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
