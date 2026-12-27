import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Store } from '../src/core/store.ts';
import { start, end } from '../src/core/questions.ts';
import { queueStatus } from '../src/ui/queueStatus.ts';
import { sendsMessage } from '../src/ui/sendShortcut.ts';

function setup(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const project = store.addProject({ name: '项目', target: 'host', cwd: '/repo' });
  const id = store.createSession(project, 'codex');
  const other = store.createSession(project, 'agy');
  return { store, id, other };
}

test('搜索跨历史页、保留原文、按类型和会话隔离，通配符按字面匹配', async t => {
  const { store, id, other } = setup(t);
  const first = store.entry(id, { kind: 'error', body: '行'.repeat(2000) + 'Foo_%.*[错误]' });
  store.entry(other, { kind: 'error', body: 'Foo_%.*[错误]' });
  for (let i = 0; i < 350; i++) store.entry(id, {kind: 'tool', label: '执行命令', body: 'Foo_' + i});
  const result = await store.searchHistory(id, { text: 'foo_%.*[错误]' });
  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0].id, first);
  assert.equal(result.hits[0].match, 'Foo_%.*[错误]');
  assert.ok(result.hits[0].prefix.startsWith('…'));
  assert.equal((await store.searchHistory(id, { text: 'foo', kind: 'error' })).hits.length, 1);
  const rows = await store.searchHistory(id, { text: '执行命令' });
  assert.equal(rows.more, true);
  const next = await store.searchHistory(id, { text: '执行命令', before: rows.hits.at(-1)!.id });
  assert.ok(next.hits[0].id < rows.hits.at(-1)!.id);
  assert.equal(store.historyPage(id, { around: first }).messages[0].id, first);
});

test('轮次目录包含图片消息，跳过回答记录，正反向导航均不重复当前项', async t => {
  const {store,id} = setup(t);
  const first = store.entry(id, {kind:'user', body:''});
  store.entry(id, {kind:'user', body:start + JSON.stringify([{questionItemId:'key',question:'选项',answer:'继续'}]) + end});
  const last = store.entry(id, {kind:'user', body:'第二轮'});
  const find = async (from: number, direction: 'previous'|'next') =>
    (await store.searchHistory(id, {text:'', turn:{from,direction}})).hits[0]?.id;
  assert.deepEqual((await store.searchHistory(id, {text:''})).hits.map(h=>h.id), [last, first]);
  assert.equal(await find(last, 'previous'), first);
  assert.equal(await find(first, 'next'), last);
  assert.equal(await find(first, 'previous'), undefined);
  assert.equal(await find(last, 'next'), undefined);
  assert.equal((await store.searchHistory(id, {text:'继续'})).hits.length, 1);
});

test('队列区分当前请求、未知状态、目标限制和旧服务暂停', t => {
  const {store,id} = setup(t);
  store.bind(id, 'remote', 'service');
  const session = {offline:'', pending:false, state:'idle' as const, queuePaused:true, requests:[], outcome:'interrupted', queueReason:'budgetLimited'};
  store.apply(id, { session: {...session, seq:0}, events:[] });
  assert.equal(queueStatus(JSON.parse(store.replica(id)!.meta)).label,'目标预算已用完');
  assert.equal(queueStatus({...session, queueReason:'blocked'}).label,'目标受阻');
  assert.equal(queueStatus({...session, queueReason:'usageLimited',outcome:'failed'}).label,'已达用量上限');
  assert.equal(queueStatus({...session, state:'unknown'}).label,'等待核对远端任务');
  assert.equal(queueStatus({...session, state:'running'}).label,'等待当前轮次结束');
  assert.ok(queueStatus({...session, goalNeedsResume:true}).needsGoal);
  assert.equal(queueStatus({...session, requests:[{title:'批准？',key:'x',options:[]}]}).anchor,'request-x');
  assert.equal(queueStatus({...session, queueReason:undefined}).label,'上一轮已停止');
  assert.match(queueStatus({...session, offline:'断开'}).label,/离线/);
});

test('组合键发送兼容两种桌面平台，换行、长按和输入法确认均不发送', () => {
  const key = {key:'Enter',ctrlKey:false,metaKey:false,altKey:false,shiftKey:false,isComposing:false,keyCode:13,repeat:false};
  assert.ok(sendsMessage(key,false));
  assert.ok(!sendsMessage(key,true));
  assert.ok(sendsMessage({...key,ctrlKey:true},true));
  assert.ok(sendsMessage({...key,metaKey:true},true));
  for (const other of [{shiftKey:true},{isComposing:true},{keyCode:229},{repeat:true},{altKey:true},{key:'Tab'}])
    assert.ok(!sendsMessage({...key,ctrlKey:true,...other},true));
});

test('跨会话来源仅允许同项目的另一位 Agent，源会话删除后不再返回内容', t => {
  const {store,id,other} = setup(t);
  const same = store.createSession(store.session(id).projectId,'codex');
  const project = store.addProject({name:'其他',target:'host',cwd:'/elsewhere'});
  const outside = store.createSession(project,'agy');
  const message = store.entry(id,{kind:'tool', body:'记录'});
  assert.equal(store.quoteSources(other,[message],id)[0].body,'记录');
  assert.deepEqual(store.quoteSources(same,[message],id),[]);
  assert.deepEqual(store.quoteSources(outside,[message],id),[]);
  assert.deepEqual(store.quoteSources(other,[message]),[]);
  store.db.prepare('DELETE FROM messages WHERE sessionId=?').run(id);
  store.db.prepare('DELETE FROM sessions WHERE id=?').run(id);
  assert.deepEqual(store.quoteSources(other,[message],id),[]);
});

test('子任务按线程合并通知，调用成功不会提前标记任务完成', async () => {
  const {childActivities} = await import('../src/core/taskProgress.ts');
  const observe = childActivities();
  const item = {type:'collabAgentToolCall',id:'creation',receiverThreadIds:['one'],tool:'spawnAgent',status:'completed',prompt:'检查'};
  const initial = observe(item,'group');
  assert.equal(initial?.progress?.[0].state,'unknown');
  const update = {type:'subAgentActivity',id:'task',agentThreadId:'one',agentPath:'/one',kind:'started'};
  assert.equal(observe(update,'group')?.progress?.[0].state,'running');
  const result = observe({...update,kind:'interrupted'},'group');
  assert.deepEqual(result?.progress,[{title:'/one',detail:'检查',state:'interrupted'}]);
  assert.equal(initial?.progress?.[0].state,'unknown');
  assert.equal(observe({...item,type:'commandExecution'},'group'),undefined);
});

test('整段交接为回复和工具输出保留各自的来源', async t => {
  const {handoffText} = await import('../src/core/handoff.ts');
  const {messageReference, quotedReferences} = await import('../src/ui/messageQuote.ts');
  const {store,id} = setup(t);
  store.entry(id,{kind:'user',body:'定位错误'});
  store.entry(id,{kind:'tool',label:'运行测试',body:'断言失败'});
  store.entry(id,{kind:'assistant',body:'请核对行号'});
  const messages = store.history(id).messages;
  const draft = handoffText({...store.session(id),requests:[]},messages);
  assert.deepEqual(quotedReferences(draft),[messages[2], messages[1]].map(m=>messageReference(m)+'@'+id));
});
