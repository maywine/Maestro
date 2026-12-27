import test from 'node:test';
import assert from 'node:assert/strict';
import type {FixRun} from '../src/core/types.ts';
import type {Shipment} from '../src/core/automation.ts';
import {verificationReport,formatVerificationReport} from '../src/core/verificationReport.ts';

function sample(){
  const fix={id:'task',issue:'demo',approved:true,acceptance:'system works',baseHead:'base',phase:'passed',plan:{kind:'fix'},steps:[
    {phase:'reviewing',detail:'Evidence checked'},{phase:'verifying',fingerprint:'abc'},{phase:'passed'}],
    baseline:{exitCode:1},localCheck:{fingerprint:'abc',exitCode:0},
    coverage:[{index:1,criterion:'system works',state:'passed',evidence:'test passed'}]} as FixRun;
  const ship={id:'task',mr:{head:'head',url:'https://gitlab.test/mr'},commit:'head',snapshot:{fingerprint:'abc'},state:'poll',
    openThreads:0,lastChecked:1000,checks:[{name:'build',state:'SUCCESS'}]} as Shipment;
  return {fix,ship};
}

test('合并建议要求同一提交、逐项覆盖、近期绿灯和已解决的讨论',()=>{
  const {fix,ship}=sample();
  const report=verificationReport(fix,ship,2000);
  assert.match(report.advice,/建议合并/);
  assert.match(formatVerificationReport(report),/system works/);
  for(const patch of [{openThreads:1},{repairs:['next']},{lastChecked:0},{errors:1},{commit:'new'},{checks:[]},{stopped:true}]){
    assert.doesNotMatch(verificationReport(fix,{...ship,...patch},2000).advice,/建议合并/);
  }
  assert.doesNotMatch(verificationReport(fix,ship,200000).advice,/建议合并/);
  assert.doesNotMatch(verificationReport({...fix,coverage:[]},ship,2000).advice,/建议合并/);
  assert.match(verificationReport(fix,{...ship,checks:[{name:'lint',url:'',state:'FAILED'}]},2000).advice,/暂缓/);
});

test('回归报告区分未运行、待核实和恢复失败',()=>{
  const {fix,ship}=sample();
  const report=verificationReport({...fix,phase:'blocked',coverage:[],planning:{kind:'fix',environment:'lab'},
    restoreCheck:{fingerprint:'abc',command:'restore',exitCode:2,output:'failed'}},ship,2000);
  assert.ok(report.items.some(i=>i.name==='实机回归'&&i.state==='not_run'));
  assert.ok(report.items.some(i=>i.name==='恢复环境'&&i.state==='failed'));
  assert.ok(report.items.some(i=>i.state==='unverified'));
  assert.match(report.advice,/暂缓/);
});

test('自主验收报告使用实际复现证据和复验版本，不伪造固定命令结果',()=>{
  const {fix,ship}=sample();
  const run:FixRun={...fix,aiAcceptance:true,approved:false,command:'',plan:undefined,localCheck:undefined,baseline:undefined,
    reproduction:'缺少第 2 条记录',steps:[
      {phase:'implementing',started:1,detail:'修复后输出：返回两条记录'},
      {phase:'evidence',started:2,fingerprint:'abc'},...fix.steps]};
  const report=verificationReport(run,ship,2000);
  assert.equal(report.items.find(item=>item.name==='AI 自主验收')?.state,'passed');
  assert.match(formatVerificationReport(report),/缺少第 2 条记录/);
  assert.doesNotMatch(formatVerificationReport(report),/未执行|退出码|手动验收|当前 MR 已不同/);
  assert.equal(report.advice,'需人工核对');
  run.steps.at(-2)!.fingerprint='other';
  assert.equal(verificationReport(run).items.find(item=>item.name==='AI 自主验收')?.state,'unverified');
});
