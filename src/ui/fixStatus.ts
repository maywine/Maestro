import type { FixPhase, FixRun, ReplayOutcome, ReplayPlan, ReplayResult } from '../core/types.ts';

export const phases: Record<FixPhase,string> = {
  labPlanning:'规划实机回归',parent:'MR 第一父提交', planning:'规划验收', baseline:'验证基准', lab:'实机验证',
  queued:'排队中', reproducing:'复现历史缺陷', reference:'验证原修复',
  preparing: '准备工作树', implementing: '调查与修复', evidence: '核对验收证据', checking: '运行验收命令', reviewing: '独立审阅',
  verifying: '核对工作树', blocked: '等待决策', decision: '人工决策', resuming: '核对执行环境',
  closed: '已结束', passed: '验收通过',
};
export const terminal = (run: Pick<FixRun,'phase'>) => run.phase === 'passed' || run.phase === 'closed';
export const elapsed = (start: number, end = Date.now()) => {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  return seconds < 60 ? seconds + ' 秒' : seconds < 3600 ? Math.floor(seconds / 60) + ' 分钟' :
    Math.floor(seconds / 3600) + ' 小时 ' + Math.floor(seconds % 3600 / 60) + ' 分钟';
};

export const evaluations: Record<ReplayOutcome,string> = {
  passed: '通过', failed: '未通过', invalid: '案例无效',
};

export function compareReplays(plan: ReplayPlan, results: ReplayResult[]) {
  const finished = results.filter(r => r.outcome === 'passed' || r.outcome === 'failed');
  const comparable = new Set(plan.cases.filter(id =>
    plan.variants.every((_,slot) => finished.some(r => r.caseId === id && r.slot === slot))));
  return plan.variants.map((variant,slot) => {
    const rows = finished.filter(r => r.slot === slot && comparable.has(r.caseId));
    const mean = (value: (r: ReplayResult) => number) => rows.length ?
      rows.reduce((sum,r) => sum + value(r), 0) / rows.length : undefined;
    return {
      variant, count:rows.length, passed:rows.filter(r => r.outcome === 'passed').length,
      interventions:mean(r => r.interventions), reworks:mean(r => r.reworks),
      time:mean(r => Math.max(0,(r.ended ?? r.started) - r.started)),
      tokens:rows.every(r => r.tokens != null) ? mean(r => r.tokens!) : undefined,
    };
  });
}
