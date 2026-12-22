export interface CauseFinding {
  cause: string;
  prevention: string;
  keywords: string;
}
export interface CauseEvidence {
  id: string;
  issue: string;
  ended: number;
  mr?: string;
  summary?: string;
  reworks: number;
  interventions: number;
  finding: CauseFinding;
  analysis?: string;
}
export interface CauseHistory {
  evidence: CauseEvidence[];
  warnings?: string[];
  analysis?: {
    session: string;
    started: number;
    state: 'running' | 'interrupted' | 'failed' | 'completed';
    summary: string;
  };
}
export interface LessonRef {
  id: string;
  revision: number;
}
export interface Lesson extends CauseFinding, LessonRef {
  shared: boolean;
  appliedAt: number | null;
}
export interface LessonOption extends CauseFinding, LessonRef {
  local: boolean;
}
export interface LessonDraft extends CauseFinding {
  previous?: LessonRef;
  shared: boolean;
  applied: boolean;
}
export interface LessonLibrary {
  lessons: Lesson[];
  links: Record<string,string | null>;
}

export interface Incident {
  key: string;
  sources: CauseEvidence[];
  ended: number;
  reworks: number;
  interventions: number;
  finding?: CauseFinding;
}
export interface CauseGroup {
  key: string;
  lesson?: Lesson;
  finding: CauseFinding;
  incidents: Incident[];
  previous: number;
  afterPrevention: number;
}

export const normalizeCause = (text: string) =>
  text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ').replace(/[.。]+$/u,'');

export function incidentKey(item: CauseEvidence) {
  const ticket = item.issue.match(/(?<![A-Za-z0-9_])[A-Z][A-Z0-9_]{1,24}-[1-9][0-9]*(?![A-Za-z0-9_])/u)
    || item.issue.match(/\/browse\/([a-z][a-z0-9_]+-\d+)/iu);
  if (ticket) return 'ticket:' + (ticket[1] || ticket[0]).toUpperCase();
  return item.mr ? 'mr:' + item.mr : item.id;
}

export function analyzeCauses(evidence: CauseEvidence[], library: LessonLibrary, days: number, now = Date.now()) {
  const from = days ? now - days * 86400000 : -Infinity;
  const prior = days ? from - days * 86400000 : -Infinity;
  const issues = new Map<string,Incident>();
  const seen = new Set<string>();
  for (const item of evidence.toSorted((a,b)=>b.ended-a.ended)) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const key = incidentKey(item);
    const incident: Incident = issues.get(key) ?? {key,sources:[],ended:item.ended,reworks:0,interventions:0};
    incident.sources.push(item);
    incident.reworks += item.reworks;
    incident.interventions += item.interventions;
    if (!incident.finding && normalizeCause(item.finding.cause)) incident.finding = item.finding;
    issues.set(key,incident);
  }
  const groups = new Map<string,CauseGroup>();
  const unknown: Incident[] = [], ignored: Incident[] = [];
  const saved = new Map(library.lessons.map(lesson=>[lesson.id,lesson]));
  for (const lesson of library.lessons) {
    const key = normalizeCause(lesson.cause);
    groups.set(key,{key,lesson,finding:lesson,incidents:[],previous:0,afterPrevention:0});
  }
  for (const incident of issues.values()) {
    if (incident.ended < prior) continue;
    const link = library.links[incident.key];
    if (link === null) {
      if (incident.ended >= from) ignored.push(incident);
      continue;
    }
    const finding = saved.get(link) ?? incident.finding;
    if (!finding) {
      if (incident.ended >= from) unknown.push(incident);
      continue;
    }
    const key = normalizeCause(finding.cause);
    const group: CauseGroup = groups.get(key) ?? {key,finding,incidents:[],previous:0,afterPrevention:0};
    if (incident.ended >= from) {
      group.incidents.push(incident);
      const appliedAt = group.lesson?.appliedAt;
      if (appliedAt && incident.sources.every(e=>e.ended > appliedAt)) group.afterPrevention++;
    } else group.previous++;
    groups.set(key,group);
  }
  const ranked = [...groups.values()].filter(g=>g.lesson || g.incidents.length)
    .sort((a,b)=>b.incidents.length-a.incidents.length || (b.incidents[0]?.ended ?? 0)-(a.incidents[0]?.ended ?? 0));
  const active = ranked.filter(g=>g.incidents.length);
  return {
    ranked, unknown, ignored,
    total:active.reduce((n,g)=>n+g.incidents.length,unknown.length),
    recurring:active.filter(g=>g.incidents.length>=2).length,
    repeats:active.reduce((n,g)=>n+g.incidents.length-1,0),
    afterPrevention:active.reduce((n,g)=>n+g.afterPrevention,0),
  };
}

export function searchKeywords(text:string){
  return [...new Set(text.split(/[,，、;；\n]/u).map(k=>k.trim()).filter(k=>{
    const length=Array.from(k).length;
    return length>=2 && length<=80 && !k.includes('\0');
  }))].slice(0,30);
}

export function scannableLessons(options:LessonOption[]){
  const valid=options.filter(item=>searchKeywords(item.keywords).length);
  const skipped=options.length-valid.length;
  return {valid,warning:skipped?'已跳过 '+skipped+' 条缺少可搜索关键词的建议。请补充 2 至 80 个字符的关键词。':''};
}

export function matchLessons(options: LessonOption[], description: string) {
  const text = normalizeCause(description);
  return options.map(lesson=>{
    const words = [lesson.cause,...lesson.keywords.split(/[,，、;；\n]/u)].map(normalizeCause);
    const hits = [...new Set(words.filter(word=>word.length >= 2 && text.includes(word)))];
    return {lesson,hits};
  }).sort((a,b)=>b.hits.length-a.hits.length || Number(b.lesson.local)-Number(a.lesson.local));
}
