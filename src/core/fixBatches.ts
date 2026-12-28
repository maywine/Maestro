import type { FixInput, FixSummary, Worktree } from './types.ts';

export interface FixBatchBase {
  branch: string;
  head: string;
}

export type BatchIssue = Pick<FixInput,'issue' | 'acceptance' | 'scope'>;

export interface FixBatchPlan extends Pick<FixInput,'aiAcceptance' | 'command' | 'agent' | 'limit'> {
  compare?: boolean;
  automatic?: boolean;
  name: string;
  base: FixBatchBase;
  parallel: number;
  autoCheck?: boolean;
  autoDeliver?: boolean;
  items: BatchIssue[];
}

export interface FixBatch {
  deliveryState?: DeliveryInfo['state'];
  checkState?: IntegrationCheck['state'];
  checkSize?: number;
  id: string;
  name: string;
  started: number;
  parallel: number;
  paused: boolean;
  revision: number;
  total: number;
  completed: number;
  queued: number;
  blocked: number;
}

export interface BatchItem extends FixSummary {
  candidate?: 'codex'|'agy';
  reworks: number;
  paths?: string[];
  omitted?: number;
  waiting?: string;
  reason?: string;
}

export interface DeliveryInfo {
  state: 'waiting' | 'creating' | 'ready' | 'failed' | 'interrupted' | 'cleaned' | 'skipped';
  session?: string;
  tree?: Omit<Worktree,'projectId'>;
  created?: number;
  detail?: string;
}

export interface IntegrationCheck {
  delivery?: DeliveryInfo;
  id: string;
  automatic: boolean;
  sources: string[];
  started: number;
  ended?: number;
  state: 'waiting' | 'running' | 'passed' | 'failed' | 'conflict' | 'stale' | 'invalid' | 'interrupted' | 'skipped';
  detail?: string;
  source?: string;
  conflicts?: string[];
  count?: number;
  exitCode?: number;
  output?: string;
  fingerprint?: string;
}

export interface FixBatchReport extends FixBatch {
  aiAcceptance?: boolean;
  checkCommand?: string;
  checks?: IntegrationCheck[];
  base: FixBatchBase;
  items: BatchItem[];
}

export type BatchAction = 'pause' | 'resume' | 'cancel';

export function batchIssues(text: string, acceptance: string, scope: string): BatchIssue[] {
  const lines = text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  if (lines.length<2 || lines.length>20) throw new Error('请填写 2 至 20 条独立缺陷，每行一条。');
  const seen = new Map<string,number>();
  return lines.map((issue,i)=>{
    if (issue.length>500) throw new Error('第 '+(i+1)+' 条描述过长，最多 500 个字符。');
    const key = issue.toLowerCase();
    if (seen.has(key)) throw new Error('第 '+seen.get(key)+' 项和第 '+(i+1)+' 项重复。');
    seen.set(key,i+1);
    return {issue,acceptance:acceptance.trim(),scope:scope.trim()};
  });
}

export function summarizeBatch(items: BatchItem[]) {
  const passed = items.filter(item=>item.phase==='passed');
  const attention = items.filter(item=>item.phase==='blocked' || item.waiting);
  const files = new Map<string,BatchItem[]>();
  for (const item of passed) {
    for (const path of new Set(item.paths)) {
      const owners = files.get(path) ?? [];
      owners.push(item);
      files.set(path,owners);
    }
  }
  return {
    passed:passed.length,
    autonomous:passed.filter(item=>!item.interventions).length,
    interventions:items.reduce((sum,item)=>sum+item.interventions,0),
    attention,
    overlaps:[...files].filter(([,owners])=>owners.length>1),
    omitted:passed.reduce((sum,item)=>sum+(item.omitted ?? 0),0),
  };
}

export function deliverySummary(report: FixBatchReport, check: IntegrationCheck) {
  const tree = check.delivery?.tree;
  const issues = report.items.filter(item=>check.sources.includes(item.id));
  if (check.state!=='passed' || !check.fingerprint || !check.ended || check.delivery?.state!=='ready' ||
    !tree || !issues.length || issues.length!==check.sources.length) throw new Error('交付记录不完整，请刷新批次。');
  const scope = issues.length===report.total ? '全批' : '部分';
  return [
    report.name+' · '+scope+'集成验收通过（'+issues.length+'/'+report.total+' 项）',
    '验收时间 '+new Date(check.ended).toLocaleString(),
    '基准提交 '+report.base.head,
    '本地分支 '+tree.branch+'（改动尚未提交）',
    '内容指纹 '+check.fingerprint,
    ...issues.map(item=>'- '+item.issue),
  ].join('\n');
}
