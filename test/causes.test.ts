import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/core/store.ts';
import {analyzeCauses,matchLessons,incidentKey,type CauseEvidence,type LessonLibrary} from '../src/core/causes.ts';
import {lessonLibrary,lessonOptions,manageLessons,saveLesson,selectedGuidance} from '../src/core/lessonStore.ts';

const draft={cause:'排序缺少次键',keywords:'分页, Stable sort，排序',prevention:'增加同值跨页测试',applied:true,shared:false};
const now=1800000000000,day=86400000;
function report(id:string,issue:string,age:number,cause=draft.cause):CauseEvidence {
  return {id:'fix:'+id,issue,ended:now-age*day,interventions:1,reworks:1,finding:{cause,prevention:'',keywords:''}};
}

test('根因趋势合并同一工单的多条记录，区分不同时间段和落实后的新缺陷',()=>{
  const library:LessonLibrary={links:{'fix:other':'id','fix:ignored':null},lessons:[
    {...draft,id:'id',revision:1,appliedAt:now-8*day},
  ]};
  const earlier=report('jira','https://jira.example.com/browse/ISSUE-1',10);
  const followup=report('latest','[ISSUE-1] 另一条记录',2);
  const rows=[earlier,followup,followup,report('other','同一根因的不同表述',1,'字段重复'),
    report('ignored','忽略的记录',2),report('unknown','缺少证据',4,''),report('before','此前记录',34),
    report('too-old','周期以外',61),report('distinct','另一类故障',12,'超时')];
  const metrics=analyzeCauses(rows,library,30,now);
  assert.equal(metrics.total,4);
  assert.equal(metrics.repeats,1);
  assert.equal(metrics.recurring,1);
  assert.equal(metrics.afterPrevention,1);
  assert.equal(metrics.unknown.length,1);
  assert.equal(metrics.ignored.length,1);
  assert.equal(metrics.ranked[0].previous,1);
  assert.equal(metrics.ranked[0].incidents[1].sources.length,2);
  assert.equal(metrics.ranked[0].incidents[1].interventions,2);
  assert.equal(incidentKey({...earlier,issue:'无工单',mr:'https://example.com/mr/1'}),'mr:https://example.com/mr/1');
});

test('跨项目仅提供明确共享的预防建议，不传递工单、项目和关键词，撤销后旧选择失效',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const a=store.addProject({target:'host1',cwd:'/private',name:'源项目'});
  const b=store.addProject({target:'host2',cwd:'/public',name:'其他项目'});
  const id=saveLesson(store,a,draft,['ticket:ISSUE-2']);
  const first=lessonLibrary(store,a).lessons[0];
  assert.equal(lessonOptions(store,b).length,0);
  assert.throws(()=>selectedGuidance(store,b,[first]),/重新选择/);
  assert.throws(()=>manageLessons(store,b,['fix:abc'],'assign',first),/不属于/);
  assert.throws(()=>saveLesson(store,a,{...draft,keywords:'C, 🎲',previous:first},[]),/关键词/);
  saveLesson(store,a,{...draft,shared:true,previous:first},['ticket:AUTO-1']);
  assert.deepEqual(lessonLibrary(store,a).links,{'ticket:ISSUE-2':id});
  const [option]=lessonOptions(store,b);
  assert.equal(option.local,false);
  assert.deepEqual(matchLessons([option],'Stable Sort 分页').at(0)?.hits,['分页','stable sort']);
  assert.equal(selectedGuidance(store,b,[option]),draft.cause+'\n'+draft.prevention);
  assert.throws(()=>selectedGuidance(store,b,[option,option]),/不同/);
  assert.throws(()=>saveLesson(store,a,{...draft,previous:first},[]),/变化/);
  assert.equal(lessonLibrary(store,a).lessons[0].appliedAt,first.appliedAt);
  saveLesson(store,a,{...draft,previous:option},[]);
  assert.throws(()=>selectedGuidance(store,b,[option]),/重新选择/);
  assert.equal(lessonOptions(store,b).length,0);
  assert.equal(lessonLibrary(store,a).links['ticket:ISSUE-2'],id);
  manageLessons(store,a,['ticket:ISSUE-2'],'ignore');
  assert.equal(lessonLibrary(store,a).links['ticket:ISSUE-2'],null);
  manageLessons(store,a,['ticket:ISSUE-2'],'restore');
  assert.deepEqual(lessonLibrary(store,a).links,{});
  const next=lessonOptions(store,a)[0];
  manageLessons(store,a,['fix:z'],'assign',next);
  manageLessons(store,a,[],'remove',next);
  assert.deepEqual(lessonLibrary(store,a),{lessons:[],links:{}});
});

test('项目改名保留经验，切换目录清理旧的建议、共享和人工关联',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const a=store.addProject({target:'host',cwd:'/src',name:'源项目'});
  const b=store.addProject({target:'host',cwd:'/other',name:'其他项目'});
  saveLesson(store,a,{...draft,shared:true},['ticket:ISSUE-1']);
  manageLessons(store,a,['ticket:ISSUE-2'],'ignore');
  store.db.prepare('UPDATE projects SET name=?,cwd=? WHERE id=?').run('新名称','/src',a);
  assert.equal(lessonOptions(store,b).length,1);
  store.db.prepare('UPDATE projects SET cwd=? WHERE id=?').run('/new',a);
  assert.deepEqual(lessonLibrary(store,a),{lessons:[],links:{}});
  assert.deepEqual(lessonOptions(store,b),[]);
});
