import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ReplayPlan, ReplayResult} from '../src/core/types.ts';
import {compareReplays} from '../src/ui/fixStatus.ts';

const plan: ReplayPlan = {cases:['a','b','c','d'],limit:1,variants:[
  {agent:'codex',model:'demo',effort:'high'},
  {agent:'agy',model:'',effort:''},
]};
function result(caseId: string,slot: number,outcome: ReplayResult['outcome'],tokens?: number): ReplayResult {
  return {caseId,id:caseId+slot,slot,issue:'test',phase:outcome==='passed'?'passed':'closed',
    outcome,stopping:false,started:1000,ended:3000,interventions:slot+1,reworks:slot,firstPass:false,tokens};
}

test('回放对比只统计共同评分的案例，未知用量不按零处理',()=>{
  const rows=[
    result('a',0,'passed',100),result('a',1,'failed',90),
    result('b',0,'passed',110),result('b',1,'invalid'),
    result('c',0,'failed',200),result('c',1,'passed'),
    result('d',0,'passed',900),result('d',1,undefined),
  ];
  const [a,b]=compareReplays(plan,rows);
  assert.equal(a.count,2);
  assert.equal(a.passed,1);
  assert.equal(a.time,2000);
  assert.equal(a.tokens,150);
  assert.equal(a.interventions,1);
  assert.equal(b.count,2);
  assert.equal(b.passed,1);
  assert.equal(b.reworks,1);
  assert.equal(b.tokens,undefined);
  assert.equal(compareReplays(plan,[])[0].time,undefined);
  assert.equal(compareReplays({...plan,variants:[plan.variants[0]]},rows)[0].count,4);
});
