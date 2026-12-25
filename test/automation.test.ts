import assert from 'node:assert/strict';
import {test} from 'node:test';
import {classify,efficiencySummary,type Efficiency} from '../src/core/automation.ts';

test('异常分类包含可执行建议，未知原因保留人工复核',()=>{
  for(const [reason,expected] of [['变更超出授权路径','授权与范围'],['业务规则不完整','业务判断'],['缺少依赖','环境故障'],['需要架构取舍','架构取舍'],['已达到返修上限','测试与返修'],['未知','需要核对']]){
    const decision=classify(reason);
    assert.equal(decision.kind,expected);
    assert.ok(decision.advice.length>8);
  }
});

test('效率趋势按任务汇总，历史介入和缺省投入不冒充实测数据',()=>{
  const row:Efficiency={id:'one',issue:'demo',phase:'passed',started:1,ended:2,firstPass:true,stopping:false,interventions:0,reworks:0,minutes:null,wait:0,reasons:{}};
  const copy={...row,service:'A',interventions:1,wait:500,minutes:2};
  const stats=efficiencySummary([copy,{...copy},{...copy,service:'B'}]);
  assert.deepEqual([stats.total,stats.interventions,stats.wait,stats.minutes],[2,2,1000,4]);
  assert.deepEqual(efficiencySummary([row,{...row,id:'two',phase:'blocked',interventions:4,wait:1200,minutes:9,reasons:{answer:1,resume:2}}]),
    {total:2,passed:1,zero:1,interventions:4,wait:1200,minutes:9,logged:1,reasons:{answer:1,resume:2,legacy:1}});
});
