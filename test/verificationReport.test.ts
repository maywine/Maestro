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
