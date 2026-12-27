import type {Shipment} from './automation.ts';
import type {CheckEvidence,CheckComparison,FixRun} from './types.ts';

export type Outcome='passed'|'failed'|'not_run'|'unverified'|'observed';
export const outcomeNames:Record<Outcome,string>={passed:'通过',failed:'失败',not_run:'未执行',unverified:'待核实',observed:'对照记录'};
interface ReportItem {name:string;state:Outcome;detail:string;check?:CheckEvidence}
export interface VerificationReport {
  task:string;issue:string;head?:string;mr?:string;revision?:string;checked?:number;
  paths:string[];items:ReportItem[];findings:string[];environment:string[];advice:string;reasons:string[];
}

export function verificationReport(run:FixRun,shipment?:Shipment,now=Date.now()):VerificationReport{
  const items:ReportItem[]=[],findings:string[]=[],environment:string[]=[],reasons:string[]=[];
  const plan=run.plan, fix=!plan||plan.kind==='fix';
  const add=(name:string,check?:CheckEvidence,reference=false)=>{
    items.push({name,state:!check?'not_run':reference?'observed':check.exitCode===0?'passed':'failed',detail:check?'退出码 '+check.exitCode:'',check});
  };
  function compare(label:string,diff?:CheckComparison,required=true){
    if(!diff)return;
    for(const row of diff.failures){
      const category={existing:'基准已有',new:'新增失败',absent:'本轮未出现',changed:'原因待确认'}[row.category];
      findings.push([label,category,row.case,row.reason].join(' · '));
    }
    for(const m of diff.metrics){
      const detail=m.before+' → '+m.after+' '+m.unit+' · 容差 '+m.tolerance+'%';
      items.push({name:label+' · '+m.name,detail,state:required?(m.regressed?'failed':'passed'):'observed'});
    }
  }
  if(run.gitlab&&plan)add('MR 第一父提交',run.parentCheck,true);
  if(plan)add(fix?'修复前':'基准核查',run.baseline,fix);
  const evidence=run.steps.findLast(s=>s.phase==='evidence');
  const fingerprint=run.aiAcceptance?evidence?.fingerprint:run.localCheck?.fingerprint;
  if(run.aiAcceptance){
    const implementation=run.steps.findLast(s=>s.phase==='implementing');
    const verified=run.phase==='passed'&&fingerprint&&run.steps.at(-2)?.fingerprint===fingerprint;
    items.push({name:'修复前',state:run.reproduction?'observed':'unverified',detail:run.reproduction||'缺少复现输出'});
    items.push({name:'AI 自主验收',state:verified?'passed':implementation?'unverified':'not_run',detail:implementation?.detail||''});
  }else if(fix){
    const step=run.steps.findLast(s=>s.phase==='checking');
    const command=[run.command,run.extra].filter(Boolean).join('\n');
    const manual=!plan&&step?.exitCode!=null&&step.fingerprint?{command,fingerprint:step.fingerprint,output:step.detail||'',exitCode:step.exitCode}:undefined;
    add('修复后',run.localCheck||manual);
  }
  compare('父提交与 MR',run.mrComparison,!fix);
  compare('修复前后',run.analysis);
  for(const [i,stage] of (plan?.stages||[]).entries()){
    const result=run.stageRuns?.[i];
    if(stage.mode==='compare'){
      if(run.gitlab)add(stage.name+' · 第一父提交',result?.parent,true);
      add(stage.name+' · 基准',result?.baseline,fix);
    }
    if(fix)add(stage.name,result?.candidate);
    compare(stage.name+' · MR',result?.mrComparison,!fix);
    compare(stage.name,result?.analysis);
  }
  if(plan?.external||run.planning?.environment){
    environment.push('环境 '+(run.planning?.environment||'未选择'),plan?.external||'按环境要求验证');
    if(run.labPlan){
      for(const parent of run.labPlan.compareParent?[true,false]:[false]){
        for(const step of [...run.labPlan.steps,...(run.labPlan.restore?[{name:'恢复环境',kind:'restore',impact:'恢复现场'}]:[])]){
          const r=run.labResults?.find(s=>s.parent===parent&&s.kind===step.kind&&s.name===step.name);
          const label=(parent?'实机父提交':'实机当前版本')+' · '+step.name;
          const state:Outcome=!r?'not_run':r.error?'failed':!r.ended||!r.check?'unverified':r.check.exitCode===0?'passed':'failed';
          items.push({name:label,state,detail:r?.error||step.impact,check:r?.check});
          environment.push(label+' · '+outcomeNames[state]+' · '+step.impact);
        }
      }
      compare('实机对照',run.labAnalysis);
    }else{
      add('实机回归',run.labCheck);
      if(run.labProfile?.restore||run.restoreCheck)add('恢复环境',run.restoreCheck);
      environment.push('使用项目命令，现场变更范围需核对脚本和执行记录。');
    }
  }
  const criteria=run.acceptance.split('\n').map(s=>s.trim()).filter(Boolean);
  for(const [i,text] of criteria.entries()){
    const row=run.coverage?.find(c=>c.index===i+1&&c.criterion===text);
    items.push({name:'验收 '+(i+1)+' · '+text,state:row?.state||'unverified',detail:row?.evidence||'缺少逐项证据'});
  }
  const review=run.steps.findLast(s=>s.phase==='reviewing');
  items.push({name:'独立审阅',state:!review?'not_run':run.phase==='passed'?'passed':'unverified',detail:review?.detail||''});
  if(run.phase!=='passed')reasons.push(run.steps.at(-1)?.detail||'验收尚未通过');
  if(!criteria.length)reasons.push('未记录可核对的验收条件');
  if(run.phase==='passed'&&plan&&fix&&run.steps.at(-2)?.fingerprint!==run.localCheck?.fingerprint)reasons.push('本地验收版本缺少复核');
  if(run.phase==='passed'&&!fix&&plan?.kind==='diagnose')reasons.push('定位任务不评价代码合并');
  const ship=shipment?.id===run.id?shipment:undefined;
  if(!ship?.mr?.url||!ship.commit)reasons.push('尚无关联发布提交的 MR 检查记录');
  else{
    if(ship.mr.head!==ship.commit||ship.snapshot.fingerprint!==fingerprint||ship.repairs?.length)reasons.push('当前 MR 已不同于本次验收版本，请核对最新修复');
    if(!ship.lastChecked||ship.lastChecked>now||now-ship.lastChecked>180000||ship.state!=='poll'||ship.errors||ship.stopped||ship.busy)reasons.push('远端检查尚未完成、已暂停或超过 3 分钟未更新');
    if(ship.openThreads!==0)reasons.push('MR 仍有未解决讨论或缺少讨论记录');
    if(!ship.checks?.some(c=>!c.optional&&c.state!=='SKIPPED'))reasons.push('没有可核对的必要 CI 检查');
    for(const c of ship.checks||[]){
      const state:Outcome=c.optional||c.state==='SKIPPED'?'observed':c.state==='SUCCESS'?'passed':
        ['FAILURE','FAILED','UNSTABLE'].includes(c.state)?'failed':'unverified';
      items.push({name:'CI · '+c.name,state,detail:c.state+(c.optional?' · 可选':'')});
    }
  }
  if(run.aiAcceptance)reasons.push('请人工核对 AI 选择的验证方案及复验结果');
  else if(!run.approved)reasons.push(plan?'未确认验收方案':'手动验收缺少逐项审阅记录');
  const blockers=items.filter(i=>i.state!=='observed'&&i.state!=='passed');
  if(blockers.length)reasons.push('仍有 '+blockers.length+' 项未通过或缺少证据');
  const advice=run.phase!=='passed'||items.some(r=>r.state==='failed')?'暂缓合并':reasons.length?'需人工核对':'建议合并，等待人工批准';
  return {task:run.id,issue:run.issue,head:run.baseHead,mr:ship?.mr?.url||run.gitlab?.url,revision:ship?.commit||run.gitlab?.head,
    paths:run.paths||[],checked:ship?.lastChecked,items,findings,environment,advice,reasons};
}

export function formatVerificationReport(r:VerificationReport){
  return [r.issue,r.advice,...r.reasons,'任务 '+r.task,'基准 '+r.head,r.mr,r.revision,r.checked&&'CI 更新 '+new Date(r.checked).toISOString(),
    ...r.paths.map(p=>'变更 '+p),...r.items.map(i=>'['+outcomeNames[i.state]+'] '+i.name+' · '+i.detail+(i.check?'\n'+i.check.fingerprint+'\n'+i.check.command+'\n'+i.check.output:'')),
    ...r.findings,...r.environment].filter(Boolean).join('\n');
}
