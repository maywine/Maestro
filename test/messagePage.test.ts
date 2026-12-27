import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { maxMessages, mergeById, mergeMessages, pageSize, retryAfterScroll, type PageAction } from '../src/core/messagePage.ts';
import { Store } from '../src/core/store.ts';
import { start, end, questionItemKey } from '../src/core/questions.ts';
import { chatOutcome } from '../src/ui/chatOutcome.ts';

function fixture(t: TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const project = store.addProject({ name: '项目', target: 'host', cwd: '/repo' });
  const id = store.createSession(project, 'codex');
  const other = store.createSession(project, 'agy');
  const ids: number[] = [];
  function fill(count: number) {
    store.transaction(() => {
      for (let i = 0; i < count; i++) {
        ids.push(store.entry(id, { key: String(ids.length), kind: 'tool', body: String(ids.length), time: 1 }));
        store.entry(other, { kind: 'assistant', body: '其他会话' });
      }
    });
  }
  let current: ReturnType<Store['historyPage']> | undefined;
  function read(action: PageAction) {
    const page = store.historyPage(id, action, current?.window);
    const messages = mergeMessages(current?.messages ?? [], page.messages, page.window);
    const timeline = mergeById(current?.timeline ?? [], page.timeline);
    current = { ...page, messages, timeline };
    return { ...page, visible: messages.map(m => m.id), timelineEntries: timeline };
  }
  return { store, id, other, read, ids, fill };
}

test('会话时间轴跨页定位用户消息，只显示下一条输入之前的最后一条回复', t => {
  const { store, id, other, read, fill } = fixture(t);
  store.entry(id, { kind: 'assistant', body: '历史开头' });
  assert.deepEqual(read('latest').timeline, []);
  const first = store.entry(id, { kind: 'user', body: '第一条输入', time: 1 });
  store.entry(id, { kind: 'assistant', body: '处理中' });
  fill(maxMessages + 1);
  store.entry(id, { key: 'reply', kind: 'assistant', body: '结果' });
  store.entry(id, { kind: 'notice', body: '状态' });
  const image = store.entry(id, { kind: 'user', body: '', time: 2 });
  store.entry(other, { kind: 'user', body: '另一会话' });
  store.entry(other, { kind: 'assistant', body: '另一会话的结果' });
  const latest = read('latest');
  assert.ok(!latest.visible.includes(first));
  assert.deepEqual(latest.timeline, [
    { id: first, time: 1, prompt: '第一条输入', reply: '结果', bookmarked: false },
    { id: image, time: 2, prompt: '图片消息', reply: '', bookmarked: false },
  ]);
  const around = read({ around: first });
  assert.ok(around.visible.includes(first));
  assert.deepEqual(around.timeline, []);
  assert.equal(around.timelineEntries, latest.timelineEntries);
  store.entry(id, { kind: 'tool', body: '查看详情' });
  assert.deepEqual(read('refresh').timeline, []);
  store.entry(id, { key: 'reply', kind: 'assistant', body: '已更新', append: true });
  const changed = read('refresh');
  assert.deepEqual(changed.timeline, [{ ...latest.timeline[0], reply: '结果已更新' }]);
  assert.deepEqual(changed.timelineEntries, [...changed.timeline, latest.timeline[1]]);
  store.entry(id, { kind: 'error', body: '读取图片失败' });
  assert.deepEqual(read('refresh').timeline, [{ ...latest.timeline[1], reply: '读取图片失败' }]);
});

test('时间轴限制预览长度，提问答复只显示用户填写的内容', t => {
  const { store, id, read } = fixture(t);
  store.entry(id, { kind: 'user', body: '问'.repeat(1000) });
  store.entry(id, { kind: 'assistant', body: '答'.repeat(1000) });
  const body = start + JSON.stringify([{ questionItemId: 'id', question: '选择'.repeat(200), answer: '选项一' }]) + end;
  store.entry(id, { kind: 'user', body });
  const { timeline } = read('latest');
  assert.equal(timeline[0].prompt, '问'.repeat(120));
  assert.equal(timeline[0].reply, '答'.repeat(240));
  assert.equal(timeline[1].prompt, '选项一');
});

test('书签只用于本会话的用户消息，重新打开时保留，删除会话时清除', t => {
  const { store, id, other, read, fill } = fixture(t);
  const first = store.entry(id, { kind: 'user', body: '打开项目' });
  const reply = store.entry(id, { kind: 'assistant', body: '已打开' });
  fill(pageSize);
  const entry = read('latest').timeline[0];
  assert.throws(() => store.setMessageBookmark(other, first, true), /找不到/);
  assert.throws(() => store.setMessageBookmark(id, reply, true), /找不到/);
  store.setMessageBookmark(id, first, true);
  assert.deepEqual(read('follow').timeline, [{ ...entry, bookmarked: true }]);
  assert.equal(store.historyPage(id, 'latest').timeline[0].bookmarked, true);
  store.setMessageBookmark(id, first, false);
  assert.deepEqual(read('refresh').timeline, [entry]);
  store.setMessageBookmark(id, first, true);
  store.deleteSession(id);
  assert.deepEqual(store.db.prepare('SELECT * FROM message_bookmarks').all(), []);
});

test('失败提醒定位旧服务的随机键报错，不复用上一轮报错', t => {
  const { store, id, read } = fixture(t);
  const failed = { state: 'idle' as const, requests: [], outcome: 'failed', turn: 'current' };
  store.bind(id, 'remote', 'service');
  store.apply(id, {
    session: { ...failed, seq: 2 },
    events: [
      { seq: 1, entry: { key: 'current/user', kind: 'user', body: '汇报模型', time: 1 } },
      { seq: 2, entry: { key: 'RANDOMKEY', kind: 'error', body: '无法恢复 Codex 会话。', time: 2 } },
    ],
  });
  const page = read('latest');
  const error = page.messages[1];
  assert.equal(error.originTurn, undefined);
  assert.deepEqual(chatOutcome(failed, page), { kind: 'failed', messageId: error.id });
  store.entry(id, { key: 'remote/next/user', kind: 'user', body: '新一轮' });
  const next = { ...failed, turn: 'next' };
  assert.deepEqual(chatOutcome(next, read('follow')), { kind: 'failed', messageId: undefined });
  const current = store.entry(id, { key: 'remote/next/error', kind: 'error', body: '新错误' });
  store.entry(id, { kind: 'error', body: '本机操作失败' });
  assert.deepEqual(chatOutcome(next, read('follow')), { kind: 'failed', messageId: current });
});

test('历史不可用时仍可核对远端状态，浏览旧页时不显示轮次提醒', () => {
  const unknown = { state: 'unknown' as const, requests: [], outcome: 'failed', turn: 'current' };
  assert.deepEqual(chatOutcome(unknown), { kind: 'unknown' });
  const older = { messages: [], window: { hasNewer: true } };
  assert.equal(chatOutcome(unknown, older), undefined);
  assert.equal(chatOutcome({ ...unknown, state: 'idle' }, older), undefined);
});

test('分页按会话和消息 ID 排序，页首、页尾和空会话边界准确', t => {
  const { read, fill, ids } = fixture(t);
  assert.deepEqual(read('latest').visible, []);
  fill(pageSize);
  const full = read('follow');
  assert.deepEqual(full.visible, ids);
  assert.equal(full.window.hasOlder, false);
  assert.equal(full.window.hasNewer, false);
  fill(1);
  const latest = read('latest');
  assert.deepEqual(latest.visible, ids.slice(1));
  assert.equal(latest.window.hasOlder, true);
  const first = read('older');
  assert.deepEqual(first.visible, ids);
  assert.equal(first.window.hasOlder, false);
  assert.equal(first.messages.length, 1);
});

test('连续双向翻页限制消息数量，重叠部分只更新修改内容', t => {
  const { store, id, read, fill, ids } = fixture(t);
  fill(maxMessages + pageSize * 2 + 3);
  const latest = read('latest');
  assert.deepEqual(latest.visible, ids.slice(-pageSize));
  assert.equal(latest.messages.length, pageSize);
  assert.equal(read('follow').messages.length, 0);
  store.entry(id, { key: '0', kind: 'tool', body: '较早的更新' });
  const tail = store.entry(id, { key: String(ids.length - 1), kind: 'tool', append: true, body: '追加' });
  const change = read('follow');
  assert.deepEqual(change.messages.map(m => m.id), [tail]);
  assert.ok(change.messages[0].body.endsWith('追加'));
  for (let n = 2; n <= 5; n++) {
    const page = read('older');
    assert.deepEqual(page.visible, ids.slice(-n * pageSize).slice(0, maxMessages));
    assert.equal(page.messages.length, pageSize);
  }
  const oldest = read('older');
  assert.deepEqual(oldest.visible, ids.slice(0, maxMessages));
  assert.equal(oldest.messages[0].body, '较早的更新');
  assert.equal(oldest.window.hasOlder, false);
  assert.equal(oldest.window.hasNewer, true);
  fill(10);
  assert.deepEqual(read('refresh').visible, oldest.visible);
  assert.deepEqual(read('newer').visible, ids.slice(pageSize, pageSize + maxMessages));
  assert.deepEqual(read('latest').visible, ids.slice(-pageSize));
  fill(maxMessages);
  assert.deepEqual(read('follow').visible, ids.slice(-maxMessages));
  fill(1);
  assert.equal(read('refresh').window.hasNewer, true);
  assert.deepEqual(read('newer').visible, ids.slice(-maxMessages));
});

test('跨页定位保留提问、答复、旧引用、历史输入和变更报告', t => {
  const { store, id, other, read, fill, ids } = fixture(t);
  const prompt = store.entry(id, { kind: 'user', body: '第一条输入' });
  const file = store.entry(id, { key: 'remote/t/tool:a', kind: 'tool', body: 'x'.repeat(1000) });
  store.saveChanges(file, [{ path: 'a.ts', diff: '+test' }]);
  fill(pageSize);
  const key = 'remote/t/ai:call_q';
  const question = store.entry(id, { key, kind: 'assistant', body: '选择' });
  store.saveQuestions(question, [{ title: '甲' }, { title: '乙' }], 'native');
  fill(maxMessages * 2);
  const latest = read('latest');
  assert.equal(latest.question, 'question-' + question);
  assert.equal(latest.visible.includes(question), false);
  const around = read({ around: question });
  assert.equal(around.visible.length, pageSize);
  assert.equal(around.visible[pageSize / 2], question);
  assert.equal(around.window.hasOlder && around.window.hasNewer, true);
  assert.equal(around.messages.find(m => m.id === question)?.originNativeTurn, 'native');
  const answer = { questionItemId: questionItemKey('call_q', 0), question: '甲', answer: '可以' };
  const reply = store.entry(id, { kind: 'user', body: start + JSON.stringify([answer]) + end });
  const answered = read('refresh');
  assert.deepEqual(answered.answers, [[question, [[answer.questionItemId, '可以']]]]);
  assert.equal(answered.messages.length, 0);
  assert.equal(store.inbox()[0].title, '乙');
  assert.equal(store.inbox()[0].hasFollowUp, false);
  assert.deepEqual(answered.earlierQuestions, []);
  store.dismissQuestion(id, key);
  const closed = read('refresh');
  assert.equal(closed.question, undefined);
  assert.equal(closed.messages[0].questionsClosed, true);
  assert.deepEqual(closed.answers, answered.answers);
  assert.equal(store.quoteSources(id, [file, prompt])[0].body.length, 100);
  assert.deepEqual(store.quoteSources(other, [file]), []);
  assert.deepEqual(store.history(id, 0, 'reports').messages.map(m => m.id), [file]);
  assert.equal(store.history(id).messages.length, ids.length + 4);
  assert.equal(store.promptBefore(id)?.id, prompt);
  assert.equal(store.promptBefore(id, prompt), undefined);
  const foreign = store.entry(other, { kind: 'assistant', body: '其他会话' });
  assert.deepEqual(read({ around: foreign }).visible, ids.slice(1 - pageSize).concat(reply));
});

test('同一会话的后续普通消息标记旧提问，跨页刷新时仍可关闭或回答', t => {
  const { store, id, other, fill, read } = fixture(t);
  const key = 'remote/t/ai:call_old';
  const askedAt = Date.UTC(2026, 11, 24, 3, 57);
  const question = store.entry(id, { key, kind: 'assistant', time: askedAt });
  store.saveQuestions(question, [{ title: '批准方案？' }], 't');
  const anchor = 'question-' + question;
  store.entry(other, { kind: 'user', body: '继续' });
  store.entry(id, { kind: 'assistant', body: '正在检查' });
  fill(pageSize);
  read({ around: question });
  assert.deepEqual(store.inbox(), [{sessionId: id, anchor, title: '批准方案？', questionKey: key, askedAt, hasFollowUp: false}]);
  store.entry(id, { kind: 'user', body: '改为自动执行', time: askedAt });
  const refreshed = read('refresh');
  assert.equal(refreshed.messages.length, 0);
  assert.deepEqual(refreshed.earlierQuestions, [anchor]);
  assert.equal(refreshed.question, anchor);
  assert.equal(store.inbox()[0].hasFollowUp, true);
  const current = store.entry(id, { key: 'remote/new/ai:call_new', kind: 'assistant' });
  store.saveQuestions(current, [{ title: '需要报告吗？' }], 'new');
  const latest = read('latest');
  assert.equal(latest.question, 'question-' + current);
  assert.deepEqual(latest.earlierQuestions, [anchor]);
  assert.deepEqual(store.inbox().map(item => item.hasFollowUp), [true, false]);
  store.dismissQuestion(id, key);
  assert.deepEqual(read('refresh').earlierQuestions, []);
  assert.equal(read({ around: question }).messages.find(m => m.id === question)?.questionsClosed, true);
  store.entry(id, { kind: 'user', body: '先检查一下' });
  assert.deepEqual(read('refresh').earlierQuestions, ['question-' + current]);
  const answer = { questionItemId: questionItemKey('call_new', 0), question: '需要报告吗？', answer: '需要' };
  store.entry(id, { kind: 'user', body: start + JSON.stringify([answer]) + end });
  assert.deepEqual(store.inbox(), []);
  const answered = read('latest');
  assert.deepEqual(answered.earlierQuestions, []);
  assert.deepEqual(answered.answers, [[current, [[answer.questionItemId, '需要']]]]);
});

function resetEvent(seq: number) {
  return { seq, entry: { key: seq + '/state', kind: 'state' as const, body: JSON.stringify({ contextStart: seq }), time: seq } };
}

test('首屏以外的旧提问仍可补读选项并跳转，重置上下文后保留为只读记录', t => {
  const { store, id, fill, read } = fixture(t);
  store.bind(id, 'remote', 'service');
  const question = store.entry(id, { key: 'remote/t/ai:call_legacy', kind: 'assistant', body: '旧提问' });
  fill(pageSize);
  assert.equal(read('latest').missingChoices, true);
  store.restoreQuestions(id, [{ itemId: 'call_legacy', nativeTurn: 't', questions: [{ title: '旧提问' }] }]);
  const restored = read('follow');
  assert.equal(restored.missingChoices, false);
  assert.equal(restored.question, 'question-' + question);
  assert.equal(restored.messages.length, 0);
  assert.equal(read({ around: question }).messages[0].questions?.[0].title, '旧提问');
  const missing = store.entry(id, { key: 'remote/t/ai:call_missing', kind: 'assistant', body: '旧选项' });
  store.apply(id, { session: { seq: 1, contextStart: 1, state: 'idle', requests: [] }, events: [resetEvent(1)] });
  const cleared = store.historyPage(id, 'latest');
  assert.equal(cleared.question, undefined);
  assert.deepEqual(cleared.earlierQuestions, []);
  assert.equal(cleared.missingChoices, false);
  assert.equal(read('refresh').messages.find(m => m.id === question)?.questionsClosed, true);
  assert.equal(store.quoteSources(id, [question])[0].body, '旧提问');
  assert.equal(store.restoreQuestions(id, [{ itemId: 'call_missing', nativeTurn: 'new', questions: [{ title: '新问题' }] }]), false);
  assert.equal(store.history(id).messages.find(m => m.id === missing)?.questions, undefined);
});

test('跨页回放多次 clear 时保留变更和问答，重复的提问 ID 只匹配各自的回答', t => {
  const { store, id } = fixture(t);
  store.bind(id, 'remote', 'service');
  const session = { seq: 8, contextStart: 7, state: 'idle' as const, requests: [] };
  const questionItemId = questionItemKey('call_q', 0);
  function ask(seq: number) {
    return { seq, entry: { key: seq + '/ai:call_q', kind: 'assistant' as const, time: seq, body: '提问', questions: [{ title: '提问' }], nativeTurn: 't' + seq } };
  }
  function reply(seq: number, answer: string) {
    const body = start + JSON.stringify([{ questionItemId, question: '提问', answer }]) + end;
    return { seq, entry: { key: seq + '/user', kind: 'user' as const, time: seq, body } };
  }
  const file = { seq: 1, entry: { key: 't/tool:a', kind: 'tool' as const, time: 1, body: '变更', fileChanges: [{ path: 'a.ts', diff: '+test' }] } };
  store.apply(id, { session, events: [file, ask(2)] });
  assert.equal(store.replica(id)?.cursor, 2);
  assert.deepEqual(store.inbox(), []);
  store.apply(id, { session, events: [reply(3, '甲'), resetEvent(4), ask(5)] });
  assert.deepEqual(store.inbox(), []);
  const last = { session, events: [reply(6, '乙'), resetEvent(7), ask(8)] };
  store.apply(id, last);
  store.apply(id, last);
  const page = store.historyPage(id, 'latest');
  assert.equal(page.messages.length, 8);
  assert.deepEqual(page.messages[0].fileChanges, file.entry.fileChanges);
  assert.deepEqual(store.history(id, 0, 'reports').messages, []);
  const questions = page.messages.filter(m => m.questions);
  assert.deepEqual(questions.map(m => m.questionsClosed), [true, true, false]);
  assert.deepEqual(page.answers, [[questions[0].id, [[questionItemId, '甲']]], [questions[1].id, [[questionItemId, '乙']]]]);
  assert.deepEqual(store.inbox().map(item => item.anchor), ['question-' + questions[2].id]);
  assert.deepEqual(store.history(id, 0, 'current').messages, [questions[2]]);
});

test('翻页请求返回前改变滚动方向，按当前阅读位置选择数据', t => {
  const { store, id, fill, read, ids } = fixture(t);
  fill(maxMessages + pageSize);
  read('latest');
  read('older');
  const current = read('older').window;
  const older = store.historyPage(id, 'older', current);
  assert.equal(older.window.hasNewer, true);
  assert.equal(retryAfterScroll('older', current, older.window, false), undefined);
  assert.equal(retryAfterScroll('older', current, older.window, true), 'latest');
  fill(1);
  const following = store.historyPage(id, 'follow', current);
  assert.equal(following.window.last, ids.at(-1));
  assert.equal(retryAfterScroll('follow', current, following.window, false), 'refresh');
  const paused = store.historyPage(id, 'refresh', current);
  assert.equal(paused.window.first, current.first);
  assert.equal(retryAfterScroll('refresh', current, paused.window, true), 'latest');
});
