import type { CodexTurn, ThreadGoal } from '../src/core/protocol.ts';
import { jsonLines } from '../src/core/jsonLines.ts';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, appendFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const agent = args.includes('acp') ? 'agy' : 'codex';
const cwd = process.cwd();
if (args.includes('--help')) { process.stdout.write('  usage    Show account quota usage\n'); process.exit(0); }
if (args.includes('usage') && args.includes('--json')) {
  process.stdout.write(JSON.stringify({command: {data: {groups: [{name: 'Gemini', buckets: [
    {name: 'Weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2030-01-01T00:00:00Z'},
    {name: 'Short', window: 'five_hour', remaining_fraction: 0.625},
    {name: 'Unknown', window: 'weekly', remaining_fraction: -1},
  ]}]}}}));
  process.exit(0);
}
if (args.includes('--version')) {process.stdout.write('fixture 1.2.3\n');process.exit(0);}
if (args.includes('models')) {
  appendFileSync(join(cwd, '.catalog-reads'), 'agy\n');
  process.stdout.write('fixture-model\tFixture\nsecond-model-low\tSecond (Low)\nsecond-model-high\tSecond (High)\n');
  process.exit(0);
}
const record = (id: string) => join(cwd, '.maestro-fixture-' + agent + '-' + id + '.json');
const send = (packet: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
let nativeId!: string, turn!: string, promptId: number, text = '', resumed = false;
let timer: NodeJS.Timeout | undefined;
let history!: {id: string; name: string; cwd: string; turns: CodexTurn[]; value?: string; serviceTier?: string; goal?: ThreadGoal;
  model?: string; reasoningEffort?: string};
type InputBlock = {type: string; text?: string; url?: string; data?: string; mimeType?: string; name?: string; path?: string};
let model = 'fixture-model';
let effort = 'medium';
let serviceTier: string | null = null;
const combinedModels = existsSync(join(cwd, '.agy-combined-models'));
const legacyModels = existsSync(join(cwd, '.agy-legacy-models'));
const variants = [
  { modelId: 'fixture-model', name: 'Fixture' },
  { modelId: 'second-model-low', name: 'Second (Low)' },
  { modelId: 'second-model-high', name: 'Second (High)' },
];
const configOptions = () => combinedModels ? [{ id: 'agent-model', category: 'model', type: 'select', currentValue: model,
  options: [{ group: 'models', options: variants.map(({modelId, name}) => ({ value: modelId, name })) }] }] :
  [{ id: 'agent-model', category: 'model', type: 'select', currentValue: model,
  options: ['fixture-model', 'second-model'].map(value => ({ value, name: value })) },
  { id: 'thinking', type: 'select', category: 'thought_level', currentValue: effort,
    options: ['low', 'high'].map(value => ({ value, name: value })) }];
const event = (method: string, params: object) => send({ method, params });
const update = (u: object) => event('session/update', { sessionId: nativeId, update: u });
const codex = (method: string, fields: object) => event(method, { threadId: nativeId, turnId: turn, ...fields });
function persist() {
  writeFileSync(record(nativeId), JSON.stringify(history));
}
function applyCodexSettings(settings: { model?: string; effort?: string }) {
  const previousModel = model, previousEffort = effort;
  model = settings.model ?? model;
  effort = settings.effort ?? effort;
  history.model = model;
  history.reasoningEffort = effort;
  if (model !== previousModel || effort !== previousEffort) {
    event('thread/settings/updated', { threadId: nativeId, threadSettings: { model, effort, cwd, serviceTier } });
  }
}
function checkDemo(id:string) {
  const command = 'value=$(cat demo.txt) && printf "demo.txt = %s\\n" "$value" && test "$value" != original';
  const {stdout,status} = spawnSync('sh',['-c',command],{encoding:'utf8'});
  if (agent === 'agy') {
    update({sessionUpdate:'tool_call',toolCallId:id,kind:'execute',title:command,status:'in_progress'});
    update({sessionUpdate:'tool_call_update',toolCallId:id,status:status===0?'completed':'failed',
      content:[{type:'content',content:{type:'text',text:stdout}}]});
  } else {
    codex('item/completed',{item:{type:'commandExecution',id,command,status:status===0?'completed':'failed',exitCode:status,aggregatedOutput:stdout}});
  }
  return stdout.trim();
}
function finish(stopped = false) {
  clearTimeout(timer);
  let body = (resumed ? '续聊' : '首轮') + '完成';
  if (text === '延迟' || text === '离线审批') body = 'B';
  if (text === 'pwd') body = cwd;
  if (text.startsWith('分析历史缺陷的重复根因')) {
    const evidence = JSON.parse(text.split('待分析记录\n')[1]) as {id:string;issue:string}[];
    const sources = evidence.map(item=>item.id);
    if (evidence.some(item=>item.issue.includes('越界分组'))) sources.push('fix:unselected');
    body = JSON.stringify([{sources, cause:'分页排序不稳定', prevention:'使用唯一排序键并检查跨页重复', keywords:'分页,排序'}]);
  }
  if (text.startsWith('只读规划本次任务')) {
    const readonly=text.includes('只读核查示例');
    const tests=text.includes('添加测试样例')?'regression.test.ts':'';
    if(text.includes('污染工作树'))writeFileSync(join(cwd,'demo.txt'),'unexpected');
    body=JSON.stringify({
      kind:readonly?'regression':'fix',repository:text.includes('其他仓库示例')?'another':'current',
      reproduce:'复核原始文件与返回值',acceptance:'校验文件内容和重复操作',
      command:text.includes('echo existing; exit 1')?'echo existing; exit 1':readonly?'cat demo.txt':(tests?'test -f regression.test.ts && ':'')+'cat demo.txt && ! grep -q original demo.txt',
      stages:text.includes('分阶段验收')?[{name:'比较',mode:'compare',command:'cat demo.txt'},{name:'静态检查',mode:'candidate',command:'echo verified'}]:undefined,
      tests,scope:readonly?'':tests?'demo.txt\nregression.test.ts':'demo.txt',
      external:text.includes('集群回归')?'核对三节点切主和恢复耗时':'',
    });
  }
  if (text.startsWith('只读规划实机回归')) {
    const wrong=text.includes('错误版本演练');
    body=JSON.stringify({steps:[
      {name:'部署候选',kind:'deploy',impact:'替换模拟版本',command:'printf %s "$MAESTRO_CANDIDATE" > "$HOME/version"; echo deployed',proof:'deployed'},
      {name:'检查版本',kind:'verify',impact:'读取模拟记录',command:wrong?'echo MAESTRO_OBSERVED_VERSION stale':'echo MAESTRO_OBSERVED_VERSION "$(cat "$HOME/version")"',proof:'MAESTRO_OBSERVED_VERSION'}
    ],restore:'echo restored > "$HOME/version"'});
  }
  if (text.startsWith('调查并修复缺陷')) {
    const autonomous = text.includes('AI 自主验收。');
    const before = autonomous && !text.includes('已核对的初次复现输出') ? checkDemo('before') : '';
    const content = text.includes('远端返修样例') ? 'ci-fixed' : text.includes('审阅要求返修') ? 'reviewed' : text.includes('验收命令退出码') || text.includes('用户决策') ? 'fixed' : 'first';
    if (text.includes('集成样例首行') || text.includes('集成样例末行')) {
      const first=text.includes('集成样例首行');
      const base=readFileSync(join(cwd,'demo.txt'),'utf8');
      writeFileSync(join(cwd,'demo.txt'),first ? base.replace('first-line','changed-first') : base.replace('last-line','changed-last'));
      writeFileSync(join(cwd,first?'first.txt':'last.txt'),first?'one':'two');
    } else writeFileSync(join(cwd, 'demo.txt'), content);
    if (text.includes('添加测试样例')) writeFileSync(join(cwd,'regression.test.ts'),'assert.ok(result)');
    body = text.includes('根因提取示例') ? '根因：缺少次键\n预防：增加稳定排序测试\n关键词：分页,排序\nMAESTRO_READY' : '已复现并修改 demo.txt\nMAESTRO_READY';
    if (autonomous && !text.includes('省略方案')) {
      const after = checkDemo('after');
      body = '验收方案：测试 demo.txt 的内容是否已经更新\n' + (before ? '修复前输出：'+before+'\n' : '') +
        '修复后输出：'+(text.includes('错误证据') ? 'demo.txt = other' : after)+'\nMAESTRO_READY';
    }
  }
  if (text.startsWith('独立审阅缺陷修复')) {
    if (text.includes('审阅改动文件')) writeFileSync(join(cwd, 'demo.txt'), 'tampered');
    body = text.includes('要求复审') && readFileSync(join(cwd, 'demo.txt'), 'utf8') !== 'reviewed'
      ? '请修复遗漏的分支\nMAESTRO_REWORK' : '已核对复现和修复\nMAESTRO_PASS';
    if (text.includes('AI 自主验收。') && body.endsWith('MAESTRO_PASS')) {
      const result = text.includes('省略复验') ? 'demo.txt = first' : checkDemo('review');
      body = '复核方法：独立检查 demo.txt 的内容\n复核输出：'+result+'\nMAESTRO_PASS';
    }
    const criteria=text.match(/^MAESTRO_CRITERIA (.+)$/m);
    if(criteria&&!text.includes('模拟遗漏覆盖')){
      const evidence=JSON.parse(criteria[1]).map(({index}:{index:number})=>({index,state:'passed',evidence:'已核对 demo.txt 和测试输出'}));
      body='MAESTRO_COVERAGE '+JSON.stringify(evidence)+'\n'+body;
    }
    if (text.includes('缺少结论')) body = '暂未发现问题';
  }
  if (text.startsWith('读取测试附件\n附件（开发机路径）\n')) {
    const attachment = text.split('\n')[2];
    if (attachment.startsWith(join(cwd, '.maestro-uploads') + '/')) body = '附件大小 ' + readFileSync(attachment).length;
  }
  if (text.startsWith('记住 ')) body = history.value = text.slice(3);
  if (text === '取回') body = history.value ?? '';
  const t = history.turns.at(-1)!;
  t.status = stopped ? 'interrupted' : 'completed';
  if (!stopped) t.items.push({ type: 'agentMessage', id: 'ai', text: body });
  persist();
  if (agent === 'agy') {
    if (!stopped)
      update({
        sessionUpdate: 'agent_message_chunk',
        messageId: 'ai',
        content: { type: 'text', text: body },
      });
    const reason = text.match(/模拟 agy 结束 (\w+)/)?.[1];
    send({ id: promptId, result: { stopReason: stopped ? 'cancelled' : reason === 'missing' ? undefined : reason || 'end_turn' } });
  } else {
    if (!stopped) {
      codex('item/agentMessage/delta', { itemId: 'ai', delta: body });
      codex('item/completed', { item: { type: 'agentMessage', id: 'ai', text: body } });
    }
    codex('turn/completed', { turn: { id: turn, status: text.includes('模拟 Codex 异常结束') ? 'unknown' : t.status } });
  }
}
function onMarker(name: string, action: () => void) {
  const poll = setInterval(() => {
    if (!existsSync(join(cwd, name))) return;
    clearInterval(poll);
    action();
  }, 20);
}
function goalTurn(step: number) {
  const objective = history.goal!.objective;
  turn = randomUUID();
  text = objective;
  history.turns.push({ id: turn, status: 'inProgress', items: [] });
  codex('turn/started', { turn: { id: turn } });
  timer = setTimeout(() => {
    const path = step === 1 ? 'first.txt' : 'second.txt';
    const diff = '@@ -0,0 +1 @@\n+ready';
    const patch = {id:'patch', type:'fileChange', status:'completed', changes:[{path, diff}]};
    const current = history.turns.at(-1)!;
    current.items.push(patch);
    codex('item/completed', {item: patch});
    codex('turn/diff/updated', {diff: `diff --git a/${path} b/${path}\n--- /dev/null\n+++ b/${path}\n${diff}`});
    const answer = { type: 'agentMessage', id: 'goal-answer', text: '目标步骤 ' + step };
    current.items.push(answer);
    codex('item/completed', { item: answer });
    if (objective === '核对多轮目标') {
      if (step === 1) {
        const question = {id:'call_goal', type:'agentMessage', text:'如何继续？', questions:[{title:'如何继续？', options:['继续']}]};
        current.items.push(question);
        codex('item/completed', {item:question});
      } else {
        onMarker('.disconnect-goal', () => {
          current.status = 'completed';
          persist();
          process.exit(1);
        });
        return;
      }
    }
    current.status = 'completed';
    codex('turn/completed', { turn: { id: turn, status: 'completed' } });
    if ((objective === '轮次交界' || objective === '位置已过期') && step === 1) {
      if (objective === '位置已过期') history.turns.pop();
      history.turns.push({ id: randomUUID(), status: 'completed', items: [
        { type: 'agentMessage', id: answer.id, text: '历史中的最终回复' },
        { ...patch, changes: [{ path: 'second.txt', diff }] },
      ] });
      history.goal!.status = 'complete';
      persist();
      process.exitCode = 1;
      process.stdin.destroy();
      return;
    }
    if (objective === '预算检查' && step === 1) {
      onMarker('.reach-budget', () => {
        history.goal!.status = 'budgetLimited';
        persist();
        codex('thread/goal/updated', { goal: history.goal });
      });
      return;
    }
    if (history.goal?.status === 'active') {
      if (step === 1) { goalTurn(2); return; }
      history.goal.status = 'complete';
      codex('thread/goal/updated', { goal: history.goal });
    }
    persist();
  }, objective === '可暂停' && step === 1 ? 1400 : 60);
}
function ask() {
  if (agent === 'agy')
    send({
      method: 'session/request_permission',
      id: 92,
      params: {
        sessionId: nativeId,
        toolCall: { title: '允许读取？', rawInput: { command: 'pwd' } },
        options: [
          { optionId: 'allow', name: '允许本次' },
          { optionId: 'deny', name: '拒绝' },
        ],
      },
    });
  else
    send({
      method: 'item/commandExecution/requestApproval',
      id: 92,
      params: { threadId: nativeId, turnId: turn, command: 'pwd' },
    });
}
for await (const line of jsonLines(process.stdin)) {
  const { id, method, params: p, result: answer } = JSON.parse(line);
  const reply = (result: unknown) => send({ id, result });
  const error = (message: string) => send({ id, error: { code: -32602, message } });
  if (method === 'initialize') {
    reply(
      agent === 'agy'
        ? {
            protocolVersion: 1,
            agentInfo: {name: 'Antigravity ACP Server', version: '1.5.22'},
            agentCapabilities: {
              promptCapabilities: { image: true },
              loadSession: true,
              sessionCapabilities: { list: {}, ...(args.includes('load') && !combinedModels ? {} : { resume: {} }) },
            },
          }
        : { userAgent: 'maestro/1.2.3 (fixture)' },
    );
  } else if (method === 'initialized') continue;
  else if (method === 'thread/list' || method === 'session/list') {
    if (method === 'session/list' && !p.cursor) {
      reply({
        sessions: [{ sessionId: 'another-session', cwd: join(cwd, 'other-project'), title: '其他项目' }],
        nextCursor: 'current-directory',
      });
      continue;
    }
    const rows = readdirSync(cwd)
      .filter((n) => n.startsWith('.maestro-fixture-' + agent + '-') && n.endsWith('.json'))
      .map((n) => JSON.parse(readFileSync(join(cwd, n), 'utf8')));
    reply(
      agent === 'agy'
        ? {
            sessions: rows.map((h) => ({
              cwd,
              sessionId: h.id,
              title: h.name,
              updatedAt: new Date().toISOString(),
            })),
          }
        : { data: rows.map((h) => ({ id: h.id, cwd, name: h.name, updatedAt: Date.now() / 1000 })) },
    );
  } else if (method === 'model/list') {
    if (existsSync(join(cwd, '.delay-live-model-list'))) {
      const delayed = setInterval(() => {
        if (!existsSync(join(cwd, '.release-model-list'))) return;
        clearInterval(delayed);
        reply({data: [], nextCursor: null});
        writeFileSync(join(cwd, '.late-model-reply'), '');
      }, 40).unref();
      continue;
    }
    if (!p.cursor) appendFileSync(join(cwd, '.catalog-reads'), 'codex\n');
    reply({ data: [{ model: p.cursor ? 'second-model' : model, displayName: p.cursor ? 'Second' : 'First',
      isDefault: !p.cursor, serviceTiers: p.cursor ? [] : [{id:'priority', name:'Fast'}], supportedReasoningEfforts: p.cursor ? [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] : [],
      defaultReasoningEffort: p.cursor ? 'low' : null }], nextCursor: p.cursor ? null : 'next' });
  } else if (method === 'config/read') {
    reply({config: {model: 'fixture-model'}});
  } else if (method === 'turn/settings/update') {
    if (p.threadId !== nativeId || !turn || p.turnId !== turn) { error('wrong active turn'); continue; }
    appendFileSync(join(cwd, '.turn-settings'), JSON.stringify(p) + '\n');
    if (text === '未开启切换审批') { error('turn settings updates require the step_model_switching feature'); continue; }
    if (text === '旧版审批') { send({ id, error: { code: -32601, message: 'method not found' } }); continue; }
    reply({status: text === '目标失效审批' ? 'targetUnavailable' : 'applied'});
  } else if (method === 'thread/settings/update') {
    if (p.threadId !== nativeId) { error('wrong thread settings'); continue; }
    if (p.model) appendFileSync(join(cwd, '.thread-settings'), JSON.stringify(p) + '\n');
    if (p.serviceTier !== undefined) serviceTier = p.serviceTier;
    applyCodexSettings(p);
    reply({});
  } else if (method === 'skills/list') {
    reply({ data: [{ cwd, skills: [{ name: 'demo', enabled: true, path: join(cwd, 'SKILL.md') }, { name: 'hidden', enabled: false, path: '/disabled' }] }] });
  } else if (method === 'session/set_model') {
    if (!legacyModels || p.sessionId !== nativeId || !variants.some(o => o.modelId === p.modelId)) {
      error('invalid model ID'); continue;
    }
    model = p.modelId;
    reply({});
  } else if (method === 'session/set_config_option') {
    if (p.sessionId !== nativeId || !['agent-model', 'thinking'].includes(p.configId)) { error('invalid model settings'); continue; }
    if (combinedModels && !variants.some(o => o.modelId === p.value)) { error('expected full model ID'); continue; }
    if (p.configId === 'thinking') effort = p.value;
    else model = p.value;
    if (p.configId === 'thinking' && existsSync(join(cwd, '.agy-reset-model'))) model = 'fixture-model';
    reply({ configOptions: configOptions() });
  } else if (method === 'account/rateLimits/read') {
    reply({ rateLimits: { limitId: 'codex', secondary: { usedPercent: 18, windowDurationMins: 10080, resetsAt: 1900000000 } } });
  } else if (method === 'thread/read') {
    if (p.includeTurns && existsSync(join(cwd, '.history-unavailable'))) {
      error('暂时无法读取轮次历史');
      continue;
    }
    if (existsSync(join(cwd,'.lost-create-ack')) && !existsSync(join(cwd,'.allow-create-read')) && !existsSync(join(cwd,'.read-candidate-metadata'))) {
      error('暂时无法核对新目标');
      continue;
    }
    if (!existsSync(record(p.threadId))) {
      if (existsSync(join(cwd,'.unpersisted-thread'))) {
        send({ id, error: { code: -32600, message: 'thread not loaded: ' + p.threadId } });
        continue;
      }
      error('原生历史不存在');
      continue;
    }
    const thread = JSON.parse(readFileSync(record(p.threadId), 'utf8'));
    if (existsSync(join(cwd, '.paginated-goals'))) {
      thread.historyMode = 'paginated';
      thread.turns = [];
    }
    if (resumed && p.includeTurns && existsSync(join(cwd, '.hold-resume-history'))) {
      writeFileSync(join(cwd, '.reading-resume-history'), '');
      onMarker('.release-resume-history', () => reply({ thread }));
    } else reply({ thread });
  } else if (method === 'thread/turns/list') {
    const { turns } = JSON.parse(readFileSync(record(p.threadId), 'utf8'));
    if (p.sortDirection === 'desc') turns.reverse();
    const index = Number(p.cursor ?? 0);
    reply({ data: turns.slice(index, index + 1), nextCursor: index + 1 < turns.length ? String(index + 1) : null });
  } else if (
    ['session/new', 'session/load', 'session/resume', 'thread/start', 'thread/resume'].includes(method)
  ) {
    if (p.cwd !== cwd) {
      error('wrong working directory');
      continue;
    }
    resumed = !['session/new', 'thread/start'].includes(method);
    nativeId = p.sessionId || p.threadId || randomUUID();
    if (resumed && !existsSync(record(nativeId))) {
      error('原生历史不存在');
      continue;
    }
    history = resumed
      ? JSON.parse(readFileSync(record(nativeId), 'utf8'))
      : { id: nativeId, cwd, name: '终端会话', turns: [] };
    persist();
    if (method === 'session/new' && existsSync(join(cwd, '.delay-command-catalog'))) {
      writeFileSync(join(cwd, '.opening-session'), nativeId);
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (method === 'session/new' && existsSync(join(cwd,'.maestro-fixture-hold-catalog'))) {
      writeFileSync(join(cwd,'.maestro-fixture-catalog-open'), nativeId);
      const deadline=Date.now()+8000;
      while (existsSync(join(cwd,'.maestro-fixture-hold-catalog')) && Date.now()<deadline)
        await new Promise(resolve => setTimeout(resolve,25));
    }
    if (method === 'session/load')
      for (const t of history.turns)
        for (const item of t.items) {
          const user = item.type === 'userMessage';
          update({
            sessionUpdate: user ? 'user_message_chunk' : 'agent_message_chunk',
            messageId: t.id + item.id,
            content: { type: 'text', text: user ? item.content?.[0].text : item.text },
          });
        }
    if (agent === 'agy') {
      if (method === 'session/load') update({sessionUpdate: 'usage_update', used: 0, size: 100000});
      const availableCommands = [{ name: 'demo', description: 'Demo' }];
      if (existsSync(join(cwd, '.goal-available'))) availableCommands.push({ name: 'goal', description: 'Start a goal' });
      if (existsSync(join(cwd, '.compact-available'))) availableCommands.push({ name: 'compact', description: 'Compact context' });
      update({ sessionUpdate: 'available_commands_update', availableCommands });
    }
    if (method === 'thread/resume' && history.goal && ['active','paused'].includes(history.goal.status) && existsSync(join(cwd, '.complete-before-resume'))) {
      history.goal.status = 'complete';
      history.turns.push({ id: 'external-final', status: 'completed', items: [
        { type: 'agentMessage', id: 'goal-answer', text: '另一客户端的最终回复' },
        { type: 'fileChange', id: 'patch', status: 'completed', changes: [{path:'external.txt',diff:'@@ -0,0 +1 @@\n+done'}] },
      ] });
      persist();
    }
    if (method === 'thread/resume' && history.goal?.status === 'active') {
      appendFileSync(join(cwd, '.resumed-active-goal'), nativeId + '\n');
      goalTurn(1);
    }
    serviceTier = p.serviceTier ?? history.serviceTier ?? null;
    if (agent === 'codex') {
      model = history.model ?? p.model ?? model;
      effort = history.reasoningEffort ?? p.config?.model_reasoning_effort ?? effort;
    }
    if (agent === 'agy' && legacyModels) {
      reply({ sessionId: nativeId, models: { currentModelId: model, availableModels: variants } });
      continue;
    }
    const opened = agent === 'agy' ? { sessionId: nativeId, configOptions: configOptions() } : { model, serviceTier, reasoningEffort: effort,
      thread: { id: nativeId, cwd, gitInfo: existsSync(join(cwd, '.git')) ? null : { branch: 'test-branch' } } };
    if (method === 'thread/resume' && existsSync(join(cwd, '.hold-resume-response'))) {
      writeFileSync(join(cwd, '.awaiting-resume-response'), '');
      onMarker('.release-resume-response', () => reply(opened));
    } else reply(opened);
  } else if (method?.startsWith('thread/goal/')) {
    if (!existsSync(record(p.threadId)) && existsSync(join(cwd,'.unpersisted-thread'))) {
      if (method === 'thread/goal/get' && existsSync(join(cwd, '.transient-goal-read'))) error('暂时无法核对目标');
      else send({ id, error: { code: -32600, message: 'thread not found: ' + p.threadId } });
      continue;
    }
    if (!nativeId) { nativeId = p.threadId; history = JSON.parse(readFileSync(record(nativeId), 'utf8')); }
    if (nativeId !== p.threadId) { error('wrong thread for goal'); continue; }
    if (method === 'thread/goal/get') {
      if (existsSync(join(cwd, '.external-goal-edit'))) history = JSON.parse(readFileSync(record(nativeId), 'utf8'));
      if (existsSync(join(cwd,'.lost-create-ack')) && !existsSync(join(cwd,'.allow-create-read'))) {
        error('暂时无法核对新目标');
        continue;
      }
      if (history.goal?.objective === '状态读取失败' && (!existsSync(join(cwd,'.goal-read-failed')) || existsSync(join(cwd,'.hold-goal-reads')))) {
        writeFileSync(join(cwd,'.goal-read-failed'),'');
        error('temporary goal read error');
      } else if (existsSync(join(cwd,'.delay-goal-status'))) {
        writeFileSync(join(cwd,'.reading-goal-status'),'');
        onMarker('.release-goal-status', () => reply({ goal: history.goal ?? null }));
      } else reply({ goal: history.goal ?? null });
      continue;
    }
    if (p.origin !== 'user') { error('missing user origin'); continue; }
    if (method === 'thread/goal/clear') {
      const cleared = !!history.goal;
      delete history.goal;
      persist(); reply({cleared}); codex('thread/goal/cleared', {});
      continue;
    }
    if (p.objective && existsSync(join(cwd, '.reject-goal-edit'))) {
      error('thread already has an active writer');
      continue;
    }
    if (p.status === 'paused' && existsSync(join(cwd, '.reject-goal-pause'))) {
      error('暂停目标失败');
      continue;
    }
    const objective = p.objective ?? history.goal?.objective;
    if (!objective) { error('no current goal'); continue; }
    if (objective === '目标请求未送达' && !existsSync(join(cwd,'.unpersisted-thread'))) {
      writeFileSync(join(cwd,'.unpersisted-thread'),nativeId);
      rmSync(record(nativeId));
      process.exit(1);
    }
    if (objective.length > 4000) { error('objective exceeds 4000 characters'); continue; }
    history.goal = { tokensUsed: 10, tokenBudget: null, ...history.goal, objective, status: p.status ?? history.goal?.status ?? 'active' };
    if (p.status === 'active' && objective === '创建回执中断' && !existsSync(join(cwd,'.lost-create-ack'))) {
      persist();
      writeFileSync(join(cwd,'.lost-create-ack'),nativeId);
      process.exit(1);
    }
    if (p.status === 'active' && objective === '清除后启动') {
      persist();
      codex('thread/goal/cleared', {});
      reply({ goal: history.goal });
      timer = setTimeout(() => {
        codex('thread/goal/updated', { goal: history.goal });
        goalTurn(1);
      }, 200);
      continue;
    }
    persist(); reply({ goal: history.goal }); codex('thread/goal/updated', { goal: history.goal });
    if (p.status === 'active' && objective === '开始事件前断开') {
      history.turns.push({ id: randomUUID(), status: 'completed', items: [
        { type: 'agentMessage', id: 'goal-answer', text: '离线完成的第一轮' },
      ] });
      history.goal.status = 'complete';
      persist();
      process.exitCode = 1;
      process.stdin.destroy();
    } else if (p.status === 'active' && objective !== '状态读取失败') {
      goalTurn(1);
    }
  } else if (method === 'thread/compact/start') {
    if (nativeId !== p.threadId || !resumed) { error('wrong thread for compact'); continue; }
    turn = randomUUID();
    history.turns.push({ id: turn, status: 'inProgress', items: [{ id: 'compact', type: 'contextCompaction' }] });
    persist();
    codex('turn/started', { turn: { id: turn } });
    reply({});
    timer = setTimeout(() => {
      history.turns.at(-1)!.status = 'completed';
      persist();
      codex('item/completed', { item: { id: 'compact', type: 'contextCompaction' } });
      codex('turn/completed', { turn: { id: turn, status: 'completed' } });
    }, 350);
  } else if (method === 'turn/start' || method === 'session/prompt') {
    if ((p.sessionId || p.threadId) !== nativeId) {
      error('wrong prompt session');
      continue;
    }
    if (method === 'turn/start') applyCodexSettings(p);
    if (method === 'session/prompt' && (combinedModels || legacyModels)) {
      appendFileSync(join(cwd, '.agy-prompt-models'), model + '\n');
    }
    const parts: InputBlock[] = p.input || p.prompt;
    text = parts.find((v) => v.type === 'text')?.text || '';
    if (text.includes('$demo') || text.startsWith('/demo '))
      writeFileSync(join(cwd,'.maestro-fixture-input'),JSON.stringify(parts));
    if (text === '比较两张图片') {
      const formats = parts.filter(part => part.type === 'image')
        .map(part => agent === 'agy' ? part.mimeType : part.url?.slice(5).split(';')[0]);
      if (formats.join(',') !== 'image/png,image/gif') { error('incorrect image order or count'); continue; }
    }
    if (text.startsWith('check tier ') && serviceTier !== text.slice(11)) { error('incorrect native service tier'); continue; }
    if (text === 'check parameters' && (model !== 'second-model' || effort !== 'high' || (agent === 'codex' && p.effort !== 'high'))) {
      error('incorrect native model or reasoning effort'); continue;
    }
    if (text === '$demo check' || text === '/demo check' || text.startsWith('please use $demo')) {
      const skills = parts.filter(v => v.type === 'skill');
      if (model !== 'second-model' || (agent === 'codex' && (skills.length !== 1 || skills[0].name !== 'demo' || skills[0].path !== join(cwd, 'SKILL.md')))) {
        error('missing native model or skill');
        continue;
      }
    }
    if (!text || text.includes('图片')) {
      const img = parts.find((v) => v.type === 'image');
      if (
        !(agent === 'agy'
          ? img?.mimeType === 'image/png' && img.data
          : img?.url?.startsWith('data:image/png;base64,'))
      ) {
        error('missing native image block');
        continue;
      }
    }
    if (text.includes('断线')) {
      process.stderr.write('测试连接中断\n');
      process.exit(1);
    }
    turn = randomUUID();
    promptId = id;
    history.turns.push({
      id: turn,
      status: 'inProgress',
      items: [{ type: 'userMessage', id: 'user', content: [{ type: 'text', text }] }],
    });
    persist();
    appendFileSync(join(cwd, '.maestro-fixture-starts'), nativeId + '\n');
    if (agent === 'codex' && text === '任务进度') {
      codex('turn/plan/updated', {plan:[{step:'检查日志', status:'completed'}, {step:'复核', status:'inProgress'}]});
      codex('turn/plan/updated', {turnId:'other',plan:[{step:'无关', status:'completed'}]});
    }
    if (agent === 'codex') reply({ turn: { id: turn } });
    if (agent === 'agy' && text === '底栏') {
      effort = 'high';
      update({ sessionUpdate: 'config_option_update', configOptions: configOptions() });
      update({ sessionUpdate: 'usage_update', used: 12345, size: 100000 });
      update({ sessionUpdate: 'usage_update', used: -1, size: 100000 });
      event('session/update', {sessionId: 'other', update: {sessionUpdate: 'usage_update', used: 99999, size: 100000}});
    }
    if (agent === 'codex' && text.includes('这是独立回放')) {
      codex('thread/tokenUsage/updated', {tokenUsage:{last:{totalTokens:20},total:{totalTokens:240},modelContextWindow:2000}});
    }
    if (agent === 'codex' && text === '底栏') {
      codex('thread/settings/updated', { threadSettings: { model: 'fixture-model', effort: 'high', cwd } });
      codex('model/rerouted', { toModel: 'routed-model' });
      const tokenUsage = { last: { totalTokens: 21000 }, total: { totalTokens: 999000 }, modelContextWindow: 120000 };
      codex('thread/tokenUsage/updated', { tokenUsage });
      for (const scope of [{ threadId: 'other-thread' }, { turnId: 'other-turn' }])
        codex('thread/tokenUsage/updated', { ...scope, tokenUsage: { ...tokenUsage, last: { totalTokens: 1 } } });
      for (const [limitId, windowDurationMins, usedPercent] of [['codex', 10080, 23], ['other', 10080, 88], ['codex', 300, 75]])
        event('account/rateLimits/updated', { rateLimits: { limitId, primary: { windowDurationMins, usedPercent, resetsAt: 1900000000 } } });
    }
    if (agent === 'codex' && text === '路由重试') {
      for (const message of ['连接重试 1', '连接重试 2']) codex('error', { error: { message }, willRetry: true });
      const failed = { id: turn, status: 'failed', error: { message: 'workspace routing discovery failed' } };
      Object.assign(history.turns.at(-1)!, failed);
      persist();
      codex('turn/completed', { turn: failed });
      continue;
    }
    if (text === '异步选择') {
      const item = { type: 'agentMessage', id: 'call_choices', delivery: 'async', text: '如何测试？\n- 跳过\n- 启用',
        questions: [{ title: '如何测试？', options: ['跳过', '启用'] }] };
      history.turns.at(-1)!.items.push(item);
      persist();
      codex('item/completed', { item });
      continue;
    }
    if (text === '任务进度') {
      if (agent === 'agy') {
        update({sessionUpdate:'plan', entries:[{content:'检查日志', status:'pending'}]});
        update({sessionUpdate:'plan', entries:[{content:'检查日志', status:'completed'}, {content:'复核', status:'in_progress'}]});
      } else {
        const items = [
          {type:'subAgentActivity', id:'a', agentThreadId:'one', agentPath:'/one', kind:'started'},
          {type:'collabAgentToolCall', id:'b', tool:'spawnAgent', receiverThreadIds:['two'], prompt:'调查失败',
            agentsStates:{two:{status:'running'}}},
          {type:'subAgentActivity', id:'c', agentThreadId:'one', agentPath:'/one', kind:'completed'},
          {type:'collabAgentToolCall', id:'d', tool:'wait', receiverThreadIds:['two'],
            agentsStates:{two:{status:'errored',message:'任务超时'}}},
        ];
        for (const item of items) {
          history.turns.at(-1)!.items.push(item);
          codex('item/completed',{item});
        }
      }
    }
    if (text === '审阅变更') {
      if (agent === 'agy') update({sessionUpdate:'tool_call',toolCallId:'edit',status:'completed',content:[{type:'diff',path:'demo.txt',oldText:'first\nbase\n',newText:'first\nchanged\n'}]});
      else {
        const diff='@@ -2 +2 @@\n-base\n+changed';
        const item={type:'fileChange',id:'edit',status:'completed',changes:[{path:'demo.txt',diff}]};
        history.turns.at(-1)!.items.push(item);
        codex('item/completed',{item});
        codex('turn/diff/updated',{diff:'diff --git a/demo.txt b/demo.txt\n--- a/demo.txt\n+++ b/demo.txt\n'+diff});
      }
    }
    if (agent === 'agy' && text.startsWith('/goal ')) {
      appendFileSync(join(cwd, '.agy-goal-prompts'), JSON.stringify({nativeId,text}) + '\n');
      const reason = text.match(/^\/goal (max_tokens|max_turn_requests|refusal)$/u)?.[1];
      if (reason) {
        onMarker('.stop-' + reason, () => reply({stopReason: reason}));
        continue;
      }
      if (text.includes('等待')) continue;
    }
    if (text === '等待') continue;
    if (agent === 'agy') {
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool', title: '读取文件', status: 'in_progress' });
      update({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool',
        status: 'completed',
        rawInput: { command: 'pwd' },
      });
    } else {
      codex('item/started', { item: { type: 'commandExecution', id: 'tool', command: 'pwd' } });
      codex('item/commandExecution/outputDelta', { itemId: 'tool', delta: cwd });
      codex('item/completed', {
        item: {
          type: 'commandExecution',
          id: 'tool',
          command: 'pwd',
          aggregatedOutput: cwd,
          status: 'completed',
        },
      });
    }
    if (text === '延迟' || text === '离线审批') {
      if (agent === 'agy')
        update({
          sessionUpdate: 'agent_message_chunk',
          messageId: 'first',
          content: { type: 'text', text: 'A' },
        });
      else codex('item/completed', { item: { type: 'agentMessage', id: 'first', text: 'A' } });
      timer = setTimeout(text === '延迟' ? finish : ask, 1800);
    } else if (text.includes('审批')) ask();
    else finish();
  } else if (method === 'turn/steer') {
    if (!turn || p.expectedTurnId !== turn || p.threadId !== nativeId || !p.clientUserMessageId) { error('wrong active turn'); continue; }
    if (p.input[0]?.text === '拒绝追加') { error('turn not steerable'); continue; }
    appendFileSync(join(cwd, '.maestro-fixture-steers'), JSON.stringify(p) + '\n');
    history.turns.at(-1)!.items.push({ type: 'userMessage', id: p.clientUserMessageId, content: p.input });
    persist();
    reply({ turnId: turn });
  } else if (!method && id === 92)
    finish(!(answer?.decision === 'accept' || answer?.outcome?.optionId === 'allow'));
  else if (method === 'turn/interrupt' || method === 'session/cancel') {
    if (id != null) reply({});
    if (method === 'turn/interrupt' && existsSync(join(cwd, '.hold-interrupt-completion'))) {
      clearTimeout(timer);
      writeFileSync(join(cwd, '.interrupted-turn'), p.turnId);
      onMarker('.release-interrupt-completion', () => finish(true));
    } else finish(true);
  } else if (id != null) error('unexpected method ' + method);
}
