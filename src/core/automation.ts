import type {FixSummary, GitLabVersion} from './types.ts';

export interface MRMetadata {
  title?:string; description?:string; reviewers?:string; assignees?:string;
  labels?:string; milestone?:string; squash?:boolean; removeSource?:boolean;
}
export interface ShipPolicy {
  metadata?:MRMetadata;
  title:string; branch:string; target:string; remoteKey:string; repo:string;
  push:boolean; jenkins:string; trigger:boolean; review:boolean; reply:boolean; resolve:boolean; limit:number; archive:boolean;
}
export interface Shipment extends ShipPolicy {
  errors?:number;lastChecked?:number;openThreads?:number;
  canPublishCommit?:boolean;
  recheck?:import('./types.ts').VerificationPlan;
  needsLab?:boolean;
  pushDisabledReason?:string;
  id:string; state:string; detail:string; stopped:boolean; busy:boolean; updated:number;
  paths?:string[]; count:number; commit?:string; local?:string; mr?:GitLabVersion; base:string;
  snapshot:{id:string;scope:string;fingerprint:string}; template:{aiAcceptance?:boolean;command:string;scope:string;extra?:string};
  checks:{name:string;url:string;state:string;optional?:boolean}[] | null; repairs:string[] | null; history:string[] | null;
}
export interface Efficiency extends FixSummary {
  service?:string;
  reworks:number; reason?:string; decision?:string; wait:number; minutes:number|null; reasons:Record<string,number>;
}
export interface Evaluation {batch:string;hours:number;due:number;latest:string;detail:string}

export function classify(reason:string) {
  const rules = [
    ['授权与范围',/权限|授权|越界|审批|拒绝访问/,'核对路径和所需权限。范围错误时结束任务并重新授权。'],
    ['环境故障',/环境|依赖|超时|断线|服务已重启|命令不可用|无法连接|未正常完成/,'确认命令已停止，检查依赖和服务状态后重试。'],
    ['版本变化',/版本|改变|内容发生变化|工作树缺失|提交已/,'重新读取提交与工作树。旧验收结果不能用于新版本。'],
    ['测试与返修',/测试|验收|返修|失败用例/,'核对失败用例和退出码，补充最小复现条件。'],
    ['架构取舍',/架构|兼容|迁移|重构|取舍/,'确定兼容边界和可接受的改动范围。'],
    ['业务判断',/业务|需求|规则|歧义|预期|产品/,'补充期望行为、边界条件和反例。'],
  ] as const;
  const rule=rules.find(([,pattern])=>pattern.test(reason));
  return {kind:rule?.[0] ?? '需要核对',advice:rule?.[2] ?? '检查执行记录，说明下一步，或保留工作树并结束任务。'};
}

export function efficiencySummary(rows:Efficiency[]) {
  const seen=new Set<string>();
  rows=rows.filter(row=>{
    if (!row.service) return true;
    const key=JSON.stringify([row.service,row.id]);
    if(seen.has(key))return false;
    seen.add(key);
    return true;
  });
  const passed=rows.filter(row=>row.phase==='passed');
  const logged=rows.filter(row=>row.minutes!=null);
  const reasons:Record<string,number>={};
  for(const row of rows) {
    let unknown=row.interventions;
    for(const [key,n] of Object.entries(row.reasons)){ reasons[key]=(reasons[key]||0)+n;unknown-=n; }
    if (unknown>0) reasons.legacy=(reasons.legacy||0)+unknown;
  }
  return {total:rows.length,passed:passed.length,zero:passed.filter(r=>!r.interventions).length,
    interventions:rows.reduce((s,r)=>s+r.interventions,0),wait:rows.reduce((s,r)=>s+r.wait,0),
    logged:logged.length,minutes:logged.reduce((s,r)=>s+(r.minutes??0),0),reasons};
}
