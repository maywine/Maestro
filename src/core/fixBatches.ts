import type { FixInput, FixSummary } from './types.ts';

export interface FixBatchBase {
  branch: string;
  head: string;
}

export type BatchIssue = Pick<FixInput,'issue' | 'acceptance' | 'scope'>;

export interface FixBatchPlan extends Pick<FixInput,'command' | 'agent' | 'limit'> {
  name: string;
  base: FixBatchBase;
  parallel: number;
  autoCheck?: boolean;
  items: BatchIssue[];
}

export interface FixBatch {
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
  reworks: number;
  paths?: string[];
  omitted?: number;
  waiting?: string;
  reason?: string;
}

export interface IntegrationCheck {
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
