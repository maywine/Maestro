import {DatabaseSync} from 'node:sqlite';
import type { TestContext } from 'node:test';
import type { ChildProcess } from 'node:child_process';
import type { Message, Session } from '../src/core/types.ts';
import type { Connection } from '../src/core/rpc.ts';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { localMac } from '../src/core/types.ts';
import { Store } from '../src/core/store.ts';
import {efficiencySummary} from '../src/core/automation.ts';
import { checkEvidenceURL, turnReports } from '../src/ui/reviewNotes.ts';
import { Workspace } from '../src/core/workspace.ts';
import { messageInput, projectInput } from '../src/core/input.ts';
import { Rpc } from '../src/core/rpc.ts';
import {defaultBase,endpoint,glabFixture,mrData,mrUrl,repoPath,saveResponses} from './gitlabFixture.ts';

const png = {
  name: '截图.png',
  mime: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jLc8AAAAASUVORK5CYII=',
};
const dir = mkdtempSync(join(tmpdir(), 'maestro-test-'));
const service = join(dir, 'maestro');
const fixture = fileURLToPath(new URL('fixture-agent.ts', import.meta.url));
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
const script = (name: string, body: string) => writeFileSync(join(dir, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
before(() => {
  execFileSync('go', ['build', '-o', service, './service']);
  glabFixture(dir);
  script('gh', 'touch .unexpected-gh-call; exit 1');
  script('ssh', 'test "$MAESTRO_HOST" != "local:mac" || exit 1\nfor arg do last=$arg; done\nexec sh -c "$last"');
  for (const agent of ['codex', 'agy'] as const)
    script(agent, 'if [ "$*" = "app-server daemon version" ]; then cat .daemon.json; exit; fi\n' +
      'exec ' + quote(process.execPath) + ' --experimental-strip-types ' + quote(fixture) + ' load "$@"');
});
after(() => rmSync(dir, { recursive: true, force: true }));
async function until<T>(check: () => T | Promise<T>): Promise<Exclude<T, false | null | undefined | ''>> {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result as Exclude<T, false | null | undefined | ''>;
    await sleep(35);
  }
  assert.fail('等待测试状态超时');
}
async function setup(t: TestContext, target = 'test-host') {
  const root = mkdtempSync(join(dir, 'case-'));
  const project = {
    name: '项目',
    target,
    cwd: join(root, "A 'quoted"),
    codexBin: join(dir, 'codex'),
    agyBin: join(dir, 'agy'),
  };
  mkdirSync(project.cwd);
  const db = join(root, 'desktop.sqlite');
  const env = { ...process.env,JENKINS_URL:'',JENKINS_AUTH:'', HOME: root, CODEX_HOME: join(root,'.codex'), MAESTRO_DATA: root, ...(target === localMac ? { MAESTRO_HOST: localMac, MAESTRO_HELPER: service } : {}), PATH: dir + ':' + process.env.PATH };
  const connect = () =>
    new Rpc(
      spawn(service, ['bridge'], { env }),
      () => {},
      () => {
        throw new Error('unexpected callback');
      },
    );
  let daemon: ChildProcess, workspace!: Workspace;
  async function start() {
    daemon = spawn(service, ['serve'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
    await until(async () => {
      const rpc = connect();
      try {
        return await rpc.request('hello', {});
      } catch {
        return false;
      } finally {
        rpc.close();
      }
    });
  }
  async function stopService() {
    const done = once(daemon, 'exit');
    daemon.kill();
    await done;
  }
  const attach = () => (workspace = new Workspace(new Store(db), connect));
  const detach = async () => {
    await workspace.shutdown();
    workspace.store.close();
  };
  await start();
  attach();
  t.after(async () => {
    await detach();
    await stopService();
  });
  const id = workspace.addProject(project);
  return {
    project,
    id,
    connect,
    attach,
    detach,
    start,
    stopService,
    get w() {
      return workspace;
    },
    async matches<T>(sid: string, predicate: (session: Session, messages: Message[]) => T) {
      return until(async () => {
        await workspace.update(sid);
        return predicate(
          workspace.index().sessions.find((s) => s.id === sid)!,
          workspace.store.history(sid).messages,
        );
      });
    },
  };
}

for (const agent of ['codex', 'agy'] as const) {
  test(agent + ' 原生图片、离线审批、按序回放和原生续聊', async (t) => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent });
    await h.w.send({ id, text: '离线审批', images: [png] });
    await h.matches(id, (s, ms) => s.state === 'running' && ms.some((m) => m.body === 'A'));
    const native = h.w.store.session(id).nativeId;
    const cursor = h.w.store.replica(id)!.cursor;
    await h.detach();
    await sleep(1900);
    h.attach();
    const q = await h.matches(id, (s) => s.state === 'waiting' && s.requests[0]);
    await assert.rejects(h.w.answer({ id, key: q.key, answer: 'invalid' }), /有效回答/);
    await h.w.answer({ id, key: q.key, answer: agent === 'agy' ? 'allow' : 'yes' });
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.some((m) => m.body === 'B'));
    assert.ok(h.w.store.replica(id)!.cursor > cursor);
    const messages = h.w.store.history(id).messages;
    assert.equal(messages.filter((m) => m.body === 'B').length, 1);
    assert.equal(h.w.store.image(messages[0].images[0].id), 'data:image/png;base64,' + png.data);
    assert.equal(messages.filter((m) => m.kind === 'tool').length, 1);
    await h.w.send({ id, text: '', images: [png] });
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '续聊完成');
    assert.equal(h.w.store.session(id).nativeId, native);
    assert.equal(
      readFileSync(join(h.project.cwd, '.maestro-fixture-starts'), 'utf8').trim().split('\n').length,
      2,
    );
  });

  test(agent + ' 发送多张图片时保留原生图片块及历史中的顺序', async t => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent });
    const gif = { name: '第二张.gif', mime: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' };
    await h.w.send({ id, text: '比较两张图片', images: [png, gif] });
    const pair = await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '首轮完成' &&
      ms.find(m => m.kind === 'user' && m.body === '比较两张图片'));
    assert.deepEqual(pair.images.map(image => h.w.store.image(image.id)), [png, gif].map(image => 'data:' + image.mime + ';base64,' + image.data));
  });
}

test('上传文件保留二进制内容、同名文件及部分成功的结果，两个 Agent 可读取开发机路径', async t => {
  const h = await setup(t);
  const previousPath = process.env.PATH;
  process.env.PATH = dir + ':' + previousPath;
  t.after(() => { process.env.PATH = previousPath; });
  const local = mkdtempSync(join(dir, 'upload-'));
  const name = "报告 ' $1.bin";
  const first = join(local, name);
  mkdirSync(join(local, 'more'));
  const second = join(local, 'more', name);
  const bytes = Buffer.alloc(512 * 1024);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
  writeFileSync(first, bytes);
  writeFileSync(second, '');
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const { paths, errors } = await h.w.uploadFiles(id, [first, join(local, 'missing'), second]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /missing/);
  assert.equal(paths.length, 2);
  assert.notEqual(paths[0], paths[1]);
  execFileSync('git', ['init', '-q'], { cwd: h.project.cwd });
  execFileSync('git', ['check-ignore', ...paths], { cwd: h.project.cwd });
  for (const path of paths) {
    assert.ok(path.startsWith(join(h.project.cwd, '.maestro-uploads') + '/'));
    assert.ok(path.endsWith('/' + name));
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  assert.deepEqual(readFileSync(paths[0]), bytes);
  assert.equal(statSync(paths[1]).size, 0);
  for (const session of [id, h.w.createSession({ projectId: h.id, agent: 'agy' })]) {
    await h.w.send({ id: session, text: '读取测试附件\n附件（开发机路径）\n' + paths[0] });
    await h.matches(session, (s, ms) => s.state === 'idle' && ms.some(m => m.body === '附件大小 ' + bytes.length));
  }
  renameSync(join(h.project.cwd, '.maestro-uploads'), join(h.project.cwd, 'moved'));
  symlinkSync(local, join(h.project.cwd, '.maestro-uploads'));
  const blocked = await h.w.uploadFiles(id, [first]);
  assert.deepEqual(blocked.paths, []);
  assert.match(blocked.errors[0], /符号链接/);
});

test('上传中断后清理不完整的文件，再次选择可以完成上传', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const bin = mkdtempSync(join(dir, 'short-upload-'));
  const source = join(bin, 'data.txt');
  writeFileSync(source, 'abcdef');
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh
for arg do last=$arg; done
{ IFS= read -r cwd; IFS= read -r name; IFS= read -r size
  printf '%s\\n' "$cwd" "$name" "$size"; printf a
} | sh -c "$last"
`, { mode: 0o700 });
  const previousPath = process.env.PATH;
  t.after(() => { process.env.PATH = previousPath; });
  process.env.PATH = bin + ':' + previousPath;
  const incomplete = await h.w.uploadFiles(id, [source]);
  assert.deepEqual(incomplete.paths, []);
  assert.match(incomplete.errors[0], /传输中断/);
  assert.deepEqual(readdirSync(join(h.project.cwd, '.maestro-uploads')), ['.gitignore']);
  process.env.PATH = dir + ':' + previousPath;
  const retry = await h.w.uploadFiles(id, [source]);
  assert.deepEqual(retry.errors, []);
  assert.equal(readFileSync(retry.paths[0], 'utf8'), 'abcdef');
});

test('Mac 本机项目在所选目录运行两个 Agent 并恢复原生会话', {skip: process.platform !== 'darwin'}, async t => {
  const h = await setup(t, localMac);
  assert.equal((await h.w.listDirectories({target: localMac, path: h.project.cwd})).path, h.project.cwd);
  const probe = await h.w.probe(h.project);
  assert.ok(probe.codex && probe.agy);
  for (const agent of ['codex', 'agy'] as const) {
    const id = h.w.createSession({projectId: h.id, agent});
    await h.w.send({id, text: 'pwd'});
    await h.matches(id, (s, messages) => s.state === 'idle' && messages.some(m => m.body === h.project.cwd));
    const nativeId = h.w.store.session(id).nativeId;
    assert.ok(nativeId);
    await h.detach();
    h.attach();
    await h.w.send({id, text: '继续'});
    await h.matches(id, (s, messages) => s.state === 'idle' && messages.at(-1)?.body === '续聊完成');
    assert.equal(h.w.store.session(id).nativeId, nativeId);
  }
});

test('Mac 默认 Codex 复用守护进程，只有初始化失败时才回退到 CLI', {skip: process.platform !== 'darwin'}, async t => {
  const h = await setup(t, localMac);
  const project = { ...h.project, codexBin: 'codex' };
  const socketPath = join(project.cwd, 'codex.sock');
  const server = createServer();
  const daemon = new WebSocketServer({server});
  t.after(() => {
    for (const socket of daemon.clients) socket.terminate();
    daemon.close();
    server.close();
  });
  let model = 'shared-model', active = false, disconnect = false, rejectInit = false;
  const methods: string[] = [];
  daemon.on('connection', socket => socket.on('message', data => {
    const {id, method, params} = JSON.parse(data.toString());
    methods.push(method);
    const reply = (result: object) => socket.send(JSON.stringify({ id, result }));
    if (method === 'initialize') {
      if (rejectInit) return socket.close();
      reply({userAgent: 'codex-tui/9.8.7'});
    } else if (method === 'model/list') {
      if (disconnect) return socket.terminate();
      reply({data: [{model, isDefault: true}]});
    } else if (method === 'thread/read') {
      reply({thread: {id: 'shared-thread', cwd: project.cwd, status: {type: active ? 'active' : 'idle'}}});
    } else if (method === 'thread/start' || method === 'thread/resume') {
      assert.equal(params.cwd, project.cwd);
      if (method === 'thread/resume') assert.equal(params.threadId, 'shared-thread');
      reply({model: 'shared-model', thread: {id: 'shared-thread', cwd: params.cwd, status: {type: 'idle'}}});
    } else if (method === 'thread/settings/update') {
      assert.equal(params.model, 'updated-model');
      reply({});
    } else if (method === 'account/rateLimits/read') reply({});
    else if (method === 'turn/start') {
      assert.equal(params.threadId, 'shared-thread');
      reply({turn: {id: 'turn'}});
      for (const threadId of ['other-thread', 'shared-thread'])
        socket.send(JSON.stringify({method: 'item/completed', params: {threadId, turnId: 'turn', item: {id: threadId, type: 'agentMessage', text: threadId}}}));
      socket.send(JSON.stringify({method: 'turn/completed', params: {threadId: 'shared-thread', turn: {id: 'turn', status: 'completed'}}}));
    } else if (method !== 'initialized') assert.fail(method);
  }));
  server.listen(socketPath);
  await once(server, 'listening');
  writeFileSync(join(project.cwd, '.daemon.json'), JSON.stringify({status: 'running', socketPath, appServerVersion: '9.8.7'}));
  assert.doesNotMatch((await h.w.probe(h.project)).details!.codex, /守护进程/);
  assert.match((await h.w.probe(project)).details!.codex, /fixture 1.2.3 · 守护进程 9.8.7/);
  h.w.editProject({...project, id: h.id});
  const id = h.w.createSession({projectId: h.id, agent: 'codex'});
  assert.equal((await h.w.refreshModels(id))[0].id, model);
  model = 'updated-model';
  assert.equal((await h.w.refreshModels(id))[0].id, model);
  await h.w.send({id, text: '测试'});
  await h.matches(id, (s, ms) => s.outcome === 'completed' && s.codexStatus?.version === '9.8.7' && ms.at(-1)?.body === 'shared-thread');
  assert.ok(!h.w.store.history(id).messages.some(m => m.body === 'other-thread'));
  h.w.selectModel({id, model, effort: ''});
  await h.w.send({id, text: '更换模型'});
  await h.matches(id, s => s.outcome === 'completed' && s.codexStatus?.model === model);
  assert.equal(methods.filter(m => m === 'thread/settings/update').length, 1);
  active = true;
  await h.w.send({id, text: '不打断终端'});
  await h.matches(id, s => s.outcome === 'failed');
  assert.equal(methods.filter(m => m === 'turn/start').length, 2);
  disconnect = true;
  await assert.rejects(h.w.refreshModels(id), /守护进程连接已结束/);
  assert.equal(existsSync(join(project.cwd, '.catalog-reads')), false);
  rejectInit = true;
  assert.equal((await h.w.refreshModels(id))[0].id, 'fixture-model');
  rmSync(join(project.cwd, '.daemon.json'));
  assert.equal((await h.w.refreshModels(id))[0].id, 'fixture-model');
});

test('侧栏中靠后的会话收到新消息仍保持原位', async t => {
  const h = await setup(t);
  const first = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const second = h.w.createSession({ projectId: h.id, agent: 'codex' });
  h.w.moveSession(second, first, 'before');
  await h.w.send({ id: first, text: '继续' });
  await h.matches(first, (session, messages) => session.state === 'idle' && messages.some(m => m.kind === 'assistant'));
  assert.deepEqual(h.w.index().sessions.map(s => s.id), [second, first]);
});

test('项目隔离、操作回执、服务替换和待检查的轮次', async (t) => {
  const h = await setup(t);
  const a = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const b = h.w.createSession({ projectId: h.id, agent: 'agy' });
  await Promise.all([h.w.send({ id: a, text: '等待' }), h.w.send({ id: b, text: '审批' })]);
  await h.matches(b, (s) => s.state === 'waiting');
  await h.matches(a, (s) => s.state === 'running');
  const turn = h.w.index().sessions.find((s) => s.id === a)!.turn;
  const p = { id: a, turn, agent: 'codex', project: h.project, operation: randomUUID() };
  const rpc = h.connect();
  try {
    await rpc.request('stop', p);
    await rpc.request('stop', p);
    assert.deepEqual(await rpc.request('operation', { operation: p.operation }), { id: a, method: 'stop' });
  } finally {
    rpc.close();
  }
  await h.matches(a, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '已停止。');
  assert.equal(h.w.index().sessions.find((s) => s.id === b)?.state, 'waiting');
  const cursor = h.w.store.replica(b)!.cursor;
  await h.stopService();
  await h.start();
  await h.matches(
    b,
    (s, ms) =>
      s.state === 'unknown' && !s.requests.length && ms.some((m) => m.body.includes('重启前的待处理请求')),
  );
  assert.ok(h.w.store.replica(b)!.cursor > cursor);
  await assert.rejects(async () => h.w.send({ id: b, text: '取回' }), /检查/);
  await h.w.send({ id: b, text: '记住 random', confirmed: true });
  await h.matches(b, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === 'random');
});

test('终端历史由用户打开，按目录加载，重复打开沿用原生 ID', async (t) => {
  const h = await setup(t);
  for (const agent of ['codex', 'agy'] as const) {
    const nativeId = randomUUID();
    const item = {
      id: nativeId,
      cwd: h.project.cwd,
      name: '终端记录',
      model: 'history-model',
      reasoningEffort: 'low',
      value: 'token',
      turns: [
        {
          id: 'old',
          status: 'completed',
          items: [
            { type: 'userMessage', id: 'u', content: [{ type: 'text', text: '原始问题' }] },
            { type: 'agentMessage', id: 'a', text: '原始回答' },
          ],
        },
      ],
    };
    writeFileSync(
      join(h.project.cwd, '.maestro-fixture-' + agent + '-' + nativeId + '.json'),
      JSON.stringify(item),
    );
    assert.ok(!h.w.index().sessions.some((s) => s.nativeId === nativeId));
    const found = await h.w.listHistory({ projectId: h.id, agent });
    assert.equal(found.sessions[0].nativeId, nativeId);
    const other = { ...h.project, cwd: mkdtempSync(join(dir, 'other-')) };
    const otherId = h.w.addProject(other);
    assert.deepEqual((await h.w.listHistory({ projectId: otherId, agent })).sessions, []);
    const selection = { projectId: h.id, agent, nativeId, title: item.name };
    const { id } = await h.w.openHistory(selection);
    const status = h.w.index().sessions.find(s => s.id === id)?.codexStatus;
    if (agent === 'codex') {
      assert.equal(status?.model, 'history-model');
      assert.equal(status?.weekly?.remaining, 82);
    } else {
      assert.equal(status, undefined);
      const imported = h.w.index().sessions.find(s => s.id === id)?.agyStatus;
      assert.equal(imported?.model, 'fixture-model');
      assert.deepEqual(imported?.context, {tokens: 0, window: 100000});
    }
    assert.deepEqual((await h.w.openHistory(selection)).id, id);
    assert.deepEqual(
      h.w.store.history(id).messages.map((m) => m.body),
      ['原始问题', '原始回答'],
    );
    await h.w.send({ id, text: '取回', confirmed: true });
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === 'token');
    assert.equal(h.w.store.session(id).nativeId, nativeId);
  }
});

test('丢失发送回执后重开桌面，以原请求 ID 查回结果', async (t) => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const p = {
    id,
    operation: randomUUID(),
    project: h.project,
    agent: 'codex',
    turn: '',
    message: { text: '延迟', images: [] },
  };
  const rpc = h.connect();
  try {
    h.w.store.bind(id, id, await rpc.request('hello', {}));
    h.w.store.db.prepare('INSERT INTO outbox VALUES(?,?,?)').run(id, 'send', JSON.stringify(p));
    await rpc.request('send', p);
    await h.detach();
    await rpc.request('send', p);
    rpc.close();
    await sleep(2200);
    h.attach();
    await h.matches(id, (s, ms) => s.state === 'idle' && !s.pending && ms.at(-1)?.body === 'B');
    assert.equal(h.w.store.history(id).messages.filter((m) => m.kind === 'user').length, 1);
    assert.equal(
      readFileSync(join(h.project.cwd, '.maestro-fixture-starts'), 'utf8').trim().split('\n').length,
      1,
    );
  } finally {
    rpc.close();
  }
});

test('输入检查', () => {
  const p = { name: '测试', target: 'dev-host', cwd: '/tmp' };
  assert.throws(() => projectInput({ ...p, target: '-oProxyCommand=foo' }), /SSH/);
  assert.throws(() => projectInput({ ...p, cwd: '~/repo' }), /绝对路径/);
  assert.throws(() => projectInput({ ...p, agyBin: 'agy --other' }), /CLI/);
  assert.throws(() => messageInput({ text: '', images: [] }), /消息/);
  assert.throws(() => messageInput({ text: '', images: Array(5).fill(png) }), /4/);
  assert.throws(() => messageInput({ images: [{ ...png, data: 'not a base64 image' }] }), /图片/);
});

test('Codex 和 agy 发送和接收含 Unicode 分隔符的文本后可继续对话', async t => {
  const h = await setup(t);
  const content = '首行\u2028第二行\u2029下一段\n末行';
  for (const agent of ['codex', 'agy'] as const) {
    const id = h.w.createSession({ projectId: h.id, agent });
    await h.w.send({ id, text: '记住 ' + content });
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === content);
    await h.w.send({ id, text: '取回' });
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.filter(m => m.body === content).length === 2);
  }
});

test('CLI 异常退出后保留原因，核对后才允许重试', async (t) => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'agy' });
  await h.w.send({ id, text: '断线' });
  await h.matches(
    id,
    (session, messages) =>
      session.state === 'unknown' && messages.some((message) => message.body.includes('测试连接中断')),
  );
  await h.w.send({ id, text: '继续', confirmed: true });
  await h.matches(id, (session, messages) => session.state === 'idle' && messages.at(-1)?.body === '续聊完成');
});

for (const [status, completedAt, expected] of [
  ['completed', 1000, 'completed'],
  ['interrupted', 1000, 'interrupted'],
  ['interrupted', null, 'unknown'],
]) {
  test(`重启后补读原生输出，轮次结果为 ${expected}`, async (t) => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
    await h.w.send({ id, text: '等待' });
    const file = await h.matches(id, (session) => {
      if (!session.nativeId) return false;
      const path = join(h.project.cwd, '.maestro-fixture-codex-' + session.nativeId + '.json');
      try {
        return JSON.parse(readFileSync(path, 'utf8')).turns.length && path;
      } catch {
        return false;
      }
    });
    const rpc = h.connect();
    try {
      await until(async () => {
        const page = await rpc.request('sync', { id, after: 0 });
        return !page.missing && page.session.nativeTurn;
      });
    } finally {
      rpc.close();
    }
    await h.stopService();
    const record = JSON.parse(readFileSync(file, 'utf8'));
    record.turns[0].status = status;
    record.turns[0].completedAt = completedAt;
    if (status === 'interrupted') writeFileSync(join(h.project.cwd, '.paginated-goals'), '');
    const output = '第一条\u2028第二条\u2029第三条';
    record.turns[0].items.push({ type: 'commandExecution', id: 'tool', command: 'query', aggregatedOutput: output });
    record.turns[0].items.push({ type: 'agentMessage', id: 'result', text: '已保存的原生输出' });
    writeFileSync(file, JSON.stringify(record));
    await h.start();
    await h.matches(id, (s, ms) => s.outcome === expected && ms.some((m) => m.body === '已保存的原生输出'));
    const ms = h.w.store.history(id).messages;
    assert.deepEqual(ms.filter(m => m.kind === 'tool').map(m => m.body), ['query\n' + output]);
    assert.equal(ms.filter((m) => m.kind === 'user').length, 1);
    assert.equal(ms.filter((m) => m.kind === 'assistant').length, 1);
    assert.equal(
      readFileSync(join(h.project.cwd, '.maestro-fixture-starts'), 'utf8').trim().split('\n').length,
      1,
    );
  });
}

test('旧缓存导入原生历史时保留本地记录与截图', async (t) => {
  const h = await setup(t);
  const nativeId = randomUUID();
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  h.w.store.saveNativeId(id, nativeId);
  const msg = h.w.store.entry(id, { kind: 'user', body: '旧消息' });
  h.w.store.db
    .prepare('INSERT INTO images VALUES(?,?,?,?,?)')
    .run('legacy-image', msg, png.name, png.mime, Buffer.from(png.data, 'base64'));
  h.w.store.entry(id, { kind: 'notice', body: '本地记录' });
  const thread = {
    id: nativeId,
    cwd: h.project.cwd,
    name: '历史',
    turns: [
      {
        id: 'turn',
        status: 'completed',
        items: [
          { type: 'userMessage', id: 'user', content: [{ type: 'text', text: '旧消息' }] },
          { type: 'agentMessage', id: 'assistant', text: '终端结果' },
        ],
      },
    ],
  };
  writeFileSync(join(h.project.cwd, '.maestro-fixture-codex-' + nativeId + '.json'), JSON.stringify(thread));
  const selection = await h.w.openHistory({ projectId: h.id, agent: 'codex', nativeId });
  assert.equal(selection.id, id);
  assert.deepEqual(
    h.w.store.history(id).messages.map((m) => m.body),
    ['旧消息', '本地记录', '终端结果'],
  );
  assert.equal(h.w.store.image('legacy-image'), 'data:image/png;base64,' + png.data);
});

test('拒绝审批只影响对应请求，过期请求无法影响下一轮', async (t) => {
  const h = await setup(t);
  for (const agent of ['codex', 'agy'] as const) {
    const id = h.w.createSession({ projectId: h.id, agent });
    await h.w.send({ id, text: '审批' });
    const first = await h.matches(id, (s) => s.state === 'waiting' && s.requests[0]);
    const answer = agent === 'agy' ? 'deny' : 'no';
    await h.w.answer({ id, key: first.key, answer });
    await h.matches(id, (s) => s.outcome === 'interrupted');
    await h.w.send({ id, text: '审批' });
    const next = await h.matches(id, (s) => s.state === 'waiting' && s.requests[0]);
    assert.notEqual(first.key, next.key);
    await assert.rejects(h.w.answer({ id, key: first.key, answer }), /已经处理/);
    assert.equal(h.w.index().sessions.find((s) => s.id === id)?.requests[0].key, next.key);
    await h.w.answer({ id, key: next.key, answer });
    await h.matches(id, (s) => s.outcome === 'interrupted');
  }
});

test('非交互启动和原生续聊均按原文加载账号的代理变量', async t => {
  const h = await setup(t);
  const config = join(h.project.cwd, '..', '.config', 'maestro');
  mkdirSync(config, { recursive: true });
  const proxy = "http://proxy.example:8080/test?label='two words'&name=$USER";
  writeFileSync(join(config, 'agent-proxy.env'), [
    'HTTPS_PROXY=' + proxy,
    'MAESTRO_TEST_UNLISTED=unexpected',
    'no_proxy=localhost,127.0.0.1',
  ].join('\n'));
  const cli = 'check-proxy';
  script(cli, [
    '[ "$HTTPS_PROXY" = ' + quote(proxy) + ' ] || exit 2',
    '[ "$no_proxy" = "localhost,127.0.0.1" ] || exit 3',
    '[ -z "${MAESTRO_TEST_UNLISTED:-}" ] || exit 4',
    'exec ' + quote(process.execPath) + ' --experimental-strip-types ' + quote(fixture) + ' "$@"',
  ].join('\n'));
  const projectId = h.w.addProject({ ...h.project, agyBin: join(dir, cli), codexBin: join(dir, cli) });
  for (const agent of ['codex', 'agy'] as const) {
    const id = h.w.createSession({ projectId, agent });
    for (const expected of ['首轮完成', '续聊完成']) {
      await h.w.send({ id, text: '代理检查' });
      await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === expected);
    }
  }
});

for (const agent of ['codex', 'agy'] as const) {
  test(agent + ' 在审批期间升级程序，结束后用新版恢复原生会话', async t => {
    const h = await setup(t);
    const bin = join(h.project.cwd, 'agent'), log = join(h.project.cwd, 'launches');
    const install = (version: string) => {
      writeFileSync(bin + '.next', '#!/bin/sh\necho ' + version + ' >> ' + quote(log) + '\nexec ' +
        quote(process.execPath) + ' --experimental-strip-types ' + quote(fixture) + ' "$@"\n', { mode: 0o700 });
      renameSync(bin + '.next', bin);
    };
    install('v1');
    h.w.editProject({ ...h.project, id: h.id, [agent + 'Bin']: bin });
    const id = h.w.createSession({ projectId: h.id, agent });
    const memory = '审批-' + randomUUID();
    await h.w.send({ id, text: '记住 ' + memory });
    const waiting = await h.matches(id, s => s.state === 'waiting' && s);
    install('v2');
    await h.w.answer({ id, key: waiting.requests[0].key, answer: agent === 'agy' ? 'allow' : 'yes' });
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === memory);
    await h.w.send({ id, text: '取回' });
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.filter(m => m.body === memory).length === 2);
    assert.equal(h.w.store.session(id).nativeId, waiting.nativeId);
    assert.equal(readFileSync(log, 'utf8'), 'v1\nv2\n');
  });
}

test('Codex 网络重试保留一条进度，路由失败显示网络诊断', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  await h.w.send({ id, text: '路由重试' });
  const failed = await h.matches(id, s => s.outcome === 'failed' && s);
  const messages = h.w.store.history(id).messages;
  const notices = messages.filter(m => m.kind === 'notice');
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /正在重试.*连接重试 2/);
  assert.match(messages.at(-1)?.body ?? '', /网络和代理.*workspace routing discovery failed/);
  assert.equal(messages.at(-1)?.originTurn, failed.turn);
});

test('Codex 底栏按会话保存有效用量，打开旧会话能补读状态', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  await h.w.send({ id, text: '底栏' });
  const status = await h.matches(id, s => s.state === 'idle' && s.codexStatus);
  assert.deepEqual(status, { model: 'routed-model', effort: 'high', serviceTier: 'default', cwd: h.project.cwd, branch: 'test-branch', version: '1.2.3',
    context: { tokens: 21000, window: 120000 }, weekly: { remaining: 77, resetsAt: 1900000000 } });
  assert.deepEqual(h.w.store.history(id).messages.map(m => m.kind), ['user', 'tool', 'assistant']);
  execFileSync('git', ['init', '--quiet', '--initial-branch=actual-branch', h.project.cwd]);
  const other = h.w.createSession({ projectId: h.id, agent: 'codex' });
  await h.w.send({ id: other, text: '等待' });
  await h.matches(other, s => s.codexStatus?.weekly?.remaining === 82 && !s.codexStatus.context && s.codexStatus.branch === 'actual-branch');
  await h.w.stop(other);
  await h.matches(other, s => s.state === 'idle');
  await h.detach();
  h.attach();
  assert.deepEqual(h.w.index().sessions.find(s => s.id === id)?.codexStatus, status);
  const { DatabaseSync } = await import('node:sqlite');
  const remote = new DatabaseSync(join(h.project.cwd, '..', 'sessions.db'));
  try { remote.prepare("UPDATE sessions SET meta=json_remove(meta,'$.codexStatus') WHERE id=?").run(id); }
  finally { remote.close(); }
  await h.w.readCodexStatus(id);
  const backfilled = await h.matches(id, s => s.codexStatus?.version && s.codexStatus);
  assert.equal(backfilled.cwd, h.project.cwd);
  assert.equal(backfilled.weekly?.remaining, 82);
  assert.equal(backfilled.context, undefined);
  assert.equal(backfilled.serviceTier, undefined);
  assert.equal(h.w.store.history(id).messages.length, 3);
});

test('Antigravity 底栏显示 ACP 实际设置和用量，重连、旧记录补读和按需查询额度', async t => {
  const h = await setup(t);
  execFileSync('git', ['init', '--quiet', '--initial-branch=agy-branch', h.project.cwd]);
  const id = h.w.createSession({ projectId: h.id, agent: 'agy' });
  assert.deepEqual(await h.w.agyQuota(id), [
    {group: 'Gemini', window: '周额度', remaining: 0, resetsAt: '2030-01-01T00:00:00Z'},
    {group: 'Gemini', window: '5 小时额度', remaining: 62.5},
  ]);
  assert.equal(h.w.store.session(id).nativeId, null);
  await h.w.send({id, text: '底栏'});
  const status = await h.matches(id, s => s.state === 'idle' && s.agyStatus);
  assert.deepEqual(status, {cwd: h.project.cwd, branch: 'agy-branch', model: 'fixture-model', effort: 'high',
    version: '1.5.22', context: {tokens: 12345, window: 100000}});
  await h.detach();
  h.attach();
  assert.deepEqual(h.w.index().sessions.find(s => s.id === id)?.agyStatus, status);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(h.project.cwd, '..', 'sessions.db'));
  try { db.prepare("UPDATE sessions SET meta=json_remove(meta,'$.agyStatus') WHERE id=?").run(id); }
  finally { db.close(); }
  const messages = h.w.store.history(id).messages;
  await h.w.readAgyStatus(id);
  assert.equal(h.w.index().sessions.find(s => s.id === id)?.agyStatus?.effort, 'medium');
  assert.deepEqual(h.w.store.history(id).messages, messages);
});

for (const agent of ['codex', 'agy'] as const) {
  test(agent + ' 命令选择模型并在同一会话用原生技能发送', async t => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent });
    const send = (text: string) => h.w.send({ id, text });
    const waiting = () => h.matches(id, s => s.state === 'waiting' && s.requests[0]);
    await send('/model');
    const picker = await waiting();
    assert.equal(picker.picker, true);
    assert.ok(picker.options.some(o => o.id === 'second-model'));
    await h.w.answer({ id, key: picker.key, answer: 'second-model' });
    await h.matches(id, s => s.state === 'idle' && s.model === 'second-model');
    await h.detach();
    h.attach();
    await send('/skills');
    const skills = await waiting();
    assert.deepEqual(skills.options.map(o => o.label), [agent === 'codex' ? '$demo' : '/demo']);
    await h.w.answer({ id, key: skills.key, answer: skills.options[0].id });
    const task = await waiting();
    await h.w.answer({ id, key: task.key, answer: 'check' });
    const native = await h.matches(id, s => s.outcome === 'completed' && s.nativeId);
    await send(agent === 'codex' ? '$demo check' : '/demo check');
    await h.matches(id, s => s.outcome === 'completed');
    if (agent === 'codex') {
      await send('please use $demo and $demo with $HOME and $hidden');
      await h.matches(id, s => s.outcome === 'completed');
    }
    await send('/skills');
    const again = await waiting();
    await h.w.answer({ id, key: again.key, answer: again.options[0].id });
    const optional = await waiting();
    await h.w.answer({ id, key: optional.key, answer: '' });
    await h.matches(id, s => s.outcome === 'completed');
    await send('/unavailable-command');
    await h.matches(id, s => s.outcome === 'failed');
    await send('/model');
    await waiting();
    await h.w.stop(id);
    await h.matches(id, s => s.outcome === 'interrupted');
    assert.equal(h.w.store.session(id).nativeId, native);
    const starts = readFileSync(join(h.project.cwd, '.maestro-fixture-starts'), 'utf8').trim().split('\n');
    assert.deepEqual(starts, Array(agent === 'codex' ? 4 : 3).fill(native));
  });
}

for (const agent of ['codex', 'agy'] as const) {
  test(agent + ' 缓存模型及推理等级，选择时不启动轮次', async t => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent });
    const other = h.w.createSession({ projectId: h.id, agent: agent === 'agy' ? 'codex' : 'agy' });
    const [models] = await Promise.all([h.w.refreshModels(id), h.w.refreshModels(id)]);
    assert.deepEqual(models.find(m => m.id === 'second-model')?.efforts, ['low', 'high']);
    assert.deepEqual(h.w.cachedModels(id), models);
    assert.deepEqual(h.w.cachedModels(other), []);
    await h.w.refreshModels(id);
    assert.equal(readFileSync(join(h.project.cwd, '.catalog-reads'), 'utf8'), agent + '\n');
    assert.throws(() => h.w.selectModel({ id, model: 'second-model', effort: 'unavailable' }), /列表/);
    h.w.selectModel({ id, model: 'second-model', effort: 'high' });
    assert.equal(h.w.store.replica(id), undefined);
    await h.detach(); h.attach();
    assert.deepEqual(h.w.cachedModels(id), models);
    assert.equal(h.w.index().sessions.find(s => s.id === id)?.effort, 'high');
    await h.w.send({ id, text: 'check parameters' });
    await h.matches(id, s => s.outcome === 'completed' && s.effort === 'high');
    assert.equal(h.w.store.modelPreference(id), undefined);
    await h.w.send({ id, text: 'check parameters' });
    await h.matches(id, s => s.outcome === 'completed');
    assert.equal(readFileSync(join(h.project.cwd, '.catalog-reads'), 'utf8'), agent + '\n');
  });
}

test('agy 可用完整模型 ID 切换同一会话的模型和推理等级', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'agy' });
  await h.w.refreshModels(id);
  await h.w.send({ id, text: '记住 会话编号' });
  const native = await h.matches(id, s => s.outcome === 'completed' && s.nativeId);
  const preference = h.w.selectModel({ id, model: 'second-model-high' });
  assert.deepEqual(preference, { model: 'second-model', effort: 'high' });
  assert.throws(() => h.w.selectModel({ id, model: 'second-model-high', effort: 'low' }), /列表/);
  await h.w.send({ id, text: 'check parameters' });
  const switched = await h.matches(id, s => s.state === 'idle' && s);
  assert.equal(switched.outcome, 'completed');
  assert.equal(switched.agyStatus?.model, 'second-model');
  assert.equal(switched.agyStatus?.effort, 'high');
  await h.detach();
  h.attach();
  h.w.selectModel({ id, model: 'second-model', effort: 'low' });
  await h.w.send({ id, text: '取回' });
  const resumed = await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '会话编号' && s);
  assert.equal(resumed.nativeId, native);
  assert.equal(resumed.agyStatus?.effort, 'low');
});

for (const mode of ['combined', 'legacy']) {
  test('agy 排队消息和目标使用完整模型 ID 并保留上下文 · ' + mode, async t => {
    const h = await setup(t);
    writeFileSync(join(h.project.cwd, '.agy-' + mode + '-models'), '');
    writeFileSync(join(h.project.cwd, '.goal-available'), '');
    const id = h.w.createSession({ projectId: h.id, agent: 'agy' });
    await h.w.refreshModels(id);
    await h.w.send({ id, text: '记住 同一会话' });
    const native = await h.matches(id, s => s.outcome === 'completed' && s.nativeId);
    await h.w.send({ id, text: '审批' });
    const waiting = await h.matches(id, s => s.state === 'waiting' && s);
    h.w.selectModel({ id, model: 'second-model', effort: 'high' });
    await h.w.enqueue({ id, expectedTurn: waiting.turn, text: '取回' });
    const pending = h.w.index().sessions.find(s => s.id === id)!;
    assert.equal(pending.modelPending, true);
    assert.equal(pending.agyStatus?.model, 'fixture-model');
    await h.w.answer({ id, key: waiting.requests[0].key, answer: 'allow' });
    const queued = await h.matches(id, s => s.state === 'idle' && s.turn !== waiting.turn && s);
    assert.equal(queued.outcome, 'completed');
    assert.equal(h.w.store.history(id).messages.at(-1)?.body, '同一会话');
    assert.equal(queued.modelPending, false);
    assert.equal(queued.agyStatus?.model, 'second-model');
    assert.equal(queued.agyStatus?.effort, 'high');
    h.w.selectModel({ id, model: 'second-model', effort: 'low' });
    await h.w.send({ id, text: '/goal 检查项目' });
    const goal = await h.matches(id, s => s.state === 'idle' && s);
    assert.equal(goal.nativeId, native);
    assert.equal(goal.agyStatus?.effort, 'low');
    assert.deepEqual(readFileSync(join(h.project.cwd, '.agy-prompt-models'), 'utf8').trim().split('\n'),
      ['fixture-model', 'fixture-model', 'second-model-high', 'second-model-low']);
  });
}

test('agy 更改推理等级时如果模型被重置，停止发送并报告失败', async t => {
  const h = await setup(t);
  writeFileSync(join(h.project.cwd, '.agy-reset-model'), '');
  const id = h.w.createSession({ projectId: h.id, agent: 'agy' });
  await h.w.refreshModels(id);
  h.w.selectModel({ id, model: 'second-model', effort: 'high' });
  await h.w.send({ id, text: '检查模型' });
  const finished = await h.matches(id, s => s.state === 'idle' && s);
  assert.equal(finished.outcome, 'failed');
  assert.match(h.w.store.history(id).messages.at(-1)?.body ?? '', /未确认模型/);
  assert.ok(!existsSync(join(h.project.cwd, '.maestro-fixture-starts')));
});

test('Codex 本轮切换模型和推理等级，保留审批与原生轮次，下一轮沿用设置', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  await h.w.refreshModels(id);
  await h.w.send({ id, text: '审批' });
  const initial = await h.matches(id, s => s.state === 'waiting' && s.nativeTurn && s);
  const {turn, nativeTurn, nativeId} = initial;
  for (const effort of ['low', 'high']) {
    await h.w.selectModel({ id, turn, nativeTurn, model: 'second-model', effort });
    const s = h.w.index().sessions.find(s => s.id === id)!;
    assert.equal(s.codexStatus?.model, 'second-model');
    assert.equal(s.codexStatus?.effort, effort);
    assert.equal(s.modelPending, false);
    assert.equal(s.nativeTurn, nativeTurn);
    assert.equal(s.turn, turn);
    assert.deepEqual(s.requests, initial.requests);
  }
  const settings = (name: string) => readFileSync(join(h.project.cwd, name), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const expected = ['low','high'].map(effort => ({threadId: nativeId, model: 'second-model', effort}));
  assert.deepEqual(settings('.turn-settings'), expected.map(s => ({...s, turnId: nativeTurn})));
  assert.deepEqual(settings('.thread-settings'), expected);
  assert.deepEqual(h.w.store.history(id).messages.filter(m => m.kind === 'user').map(m => m.body), ['审批']);
  await h.w.send({id, steerTurn: turn, text: '继续'});
  await h.w.answer({id, key: initial.requests[0].key, answer: 'yes'});
  await h.matches(id, s => s.state === 'idle');
  await h.w.send({id, text: 'check parameters'});
  const next = await h.matches(id, s => s.state === 'idle' && s);
  assert.equal(next.outcome, 'completed');
  assert.equal(next.nativeId, nativeId);
  assert.equal(next.codexStatus?.effort, 'high');
});

for (const [text, reason] of [['未开启切换审批','step_model_switching'], ['旧版审批','版本不支持'], ['目标失效审批','未确认本轮切换'], ['轮次变化审批','原生轮次已变化']]) {
  test('Codex 本轮未切换时只保留下一轮设置 · ' + text, async t => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
    await h.w.refreshModels(id);
    await h.w.send({id, text});
    const initial = await h.matches(id, s => s.state === 'waiting' && s.nativeTurn && s);
    const stale = text === '轮次变化审批';
    await h.w.selectModel({id, turn: initial.turn, nativeTurn: stale ? 'obsolete' : initial.nativeTurn, model: 'second-model', effort: 'high'});
    const s = h.w.index().sessions.find(s => s.id === id)!;
    assert.equal(s.modelPending, true);
    assert.equal(s.codexStatus?.model, initial.codexStatus?.model);
    assert.equal(s.codexStatus?.effort, initial.codexStatus?.effort);
    assert.equal(existsSync(join(h.project.cwd, '.turn-settings')), !stale);
    assert.equal(existsSync(join(h.project.cwd, '.thread-settings')), false);
    assert.ok(h.w.store.history(id).messages.some(m => m.kind === 'notice' && m.body.includes(reason)));
    await h.w.answer({id, key: initial.requests[0].key, answer: 'yes'});
    await h.matches(id, s => s.state === 'idle');
    await h.w.send({id, text: 'check parameters'});
    await h.matches(id, s => s.outcome === 'completed' && s.codexStatus?.model === 'second-model' && !s.modelPending);
  });
}

test('Codex 恢复已加载的会话后，普通消息和排队消息使用新模型并保留上下文', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  await h.w.refreshModels(id);
  await h.w.send({ id, text: '记住 会话编号' });
  const native = await h.matches(id, s => s.outcome === 'completed' && s.nativeId);
  h.w.selectModel({ id, model: 'second-model', effort: 'high' });
  await h.w.send({ id, text: 'check parameters' });
  const switched = await h.matches(id, s => s.state === 'idle' && s);
  assert.equal(switched.outcome, 'completed');
  assert.equal(switched.codexStatus?.model, 'second-model');
  assert.equal(switched.codexStatus?.effort, 'high');
  assert.equal(switched.nativeId, native);

  await h.w.send({ id, text: '审批' });
  const waiting = await h.matches(id, s => s.state === 'waiting' && s);
  h.w.selectModel({ id, model: 'fixture-model' });
  await h.w.enqueue({ id, expectedTurn: waiting.turn, text: '取回' });
  const pending = h.w.index().sessions.find(s => s.id === id)!;
  assert.equal(pending.modelPending, true);
  assert.equal(pending.model, 'fixture-model');
  assert.equal(pending.codexStatus?.model, 'second-model');
  await h.w.answer({ id, key: waiting.requests[0].key, answer: 'yes' });
  const queued = await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '会话编号' && s);
  assert.equal(queued.nativeId, native);
  assert.equal(queued.codexStatus?.model, 'fixture-model');
  assert.equal(queued.modelPending, false);
});

for (const text of ['/compact', '/goal 检查项目']) {
  test('Codex 在已加载的会话中应用新模型后执行 ' + text, async t => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
    await h.w.refreshModels(id);
    await h.w.send({ id, text: '开始' });
    const native = await h.matches(id, s => s.outcome === 'completed' && s.nativeId);
    h.w.selectModel({ id, model: 'second-model', effort: 'low' });
    await h.w.send({ id, text });
    const finished = await h.matches(id, s => s.state === 'idle' && s);
    assert.equal(finished.outcome, 'completed');
    assert.equal(finished.nativeId, native);
    assert.equal(finished.codexStatus?.model, 'second-model');
    assert.equal(finished.codexStatus?.effort, 'low');
  });
}

test('Codex 生成时可选择和追加原生技能，排队消息也能带技能追加到当前轮次', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId: h.id, agent: 'codex'});
  await h.w.send({id, text: '异步选择'});
  const live = await h.matches(id, s => s.state === 'running' && s.nativeTurn && s);
  assert.deepEqual((await h.w.refreshCommands(id)).map(c => c.name), ['demo']);
  const steer = (text: string) => h.w.send({id, text, steerTurn: live.turn});
  await steer('/skill demo 检查当前修改');
  await h.w.send({id, text: '请用$demo 和 $demo，忽略 $hidden 和 $HOME', images: [png], steerTurn: live.turn});
  await h.w.enqueue({id, text: '/skills demo 排队', expectedTurn: live.turn});
  const item = await h.matches(id, s => s.queue?.[0]);
  await h.w.editQueued(id, item.id, item.text, '/skill demo 提前执行');
  await h.w.promoteQueued(id, item.id, live.turn!);
  await assert.rejects(steer('/skill hidden 不可用'), /没有名为 hidden/);
  await assert.rejects(async () => steer('/compact'), /本轮结束/);
  await assert.rejects(async () => h.w.enqueue({id, text: '/fast on', expectedTurn: live.turn}), /单独使用会话命令/);
  const records = readFileSync(join(h.project.cwd, '.maestro-fixture-steers'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(r => r.input[0].text), ['$demo 检查当前修改', '请用$demo 和 $demo，忽略 $hidden 和 $HOME', '$demo 提前执行']);
  assert.equal(records[1].input[1].type, 'image');
  for (const record of records) {
    assert.equal(record.expectedTurnId, live.nativeTurn);
    assert.deepEqual(record.input.filter((item: {type: string}) => item.type === 'skill'),
      [{type: 'skill', name: 'demo', path: join(h.project.cwd, 'SKILL.md')}]);
  }
  await h.w.stop(id, live.turn);
  await h.matches(id, s => s.state === 'idle' && !s.queue?.length);
});

test('追加使用原生轮次和回执；异步提问保留原生选项并可补读', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  await h.w.send({ id, text: '异步选择' });
  const live = await h.matches(id, (s, ms) => s.nativeTurn && ms.some(m => m.questions?.length) && s);
  const question = h.w.store.history(id).messages.find(m => m.itemId === 'call_choices');
  assert.ok(question?.questions);
  assert.deepEqual(question.questions[0].options, ['跳过','启用']);
  assert.equal(live.state, 'running');
  assert.equal(question.originTurn, live.turn);
  const args = { id, turn: live.turn, agent: 'codex', project: h.project, operation: randomUUID(), message: {text: '补充', images: [png]} };
  const rpc = h.connect();
  try {
    await Promise.all([rpc.request('steer', args), rpc.request('steer', args)]);
    await h.matches(id, (s, ms) => s.turn === live.turn && ms.some(m => m.body === '补充' && m.images.length === 1));
    const records = readFileSync(join(h.project.cwd, '.maestro-fixture-steers'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(records.length, 1);
    assert.equal(records[0].expectedTurnId, live.nativeTurn);
    assert.equal(records[0].input[1].type, 'image');
    const refused = {...args, operation: randomUUID(), message:{text:'拒绝追加',images:[]}};
    await assert.rejects(rpc.request('steer', refused), /turn not steerable/);
    assert.match((await rpc.request('operation',{operation:refused.operation})).error ?? '', /turn not steerable/);
    await h.w.send({id,steerTurn: live.turn,text:'接着执行'});
    assert.equal(h.w.store.history(id).messages.filter(m => m.body==='接着执行').length,1);
    await assert.rejects(h.w.stop(id, 'previous-turn'), /轮次已变化/);
    assert.equal((await h.matches(id, s => s.state === 'running' && s)).turn, live.turn);
    await h.w.stop(id, live.turn);
    await h.matches(id, s => s.state==='idle');
    await assert.rejects(async () => h.w.send({id,steerTurn:live.turn,text:'过期追加'}), /结束|轮次/);
    assert.equal(readFileSync(join(h.project.cwd,'.maestro-fixture-starts'),'utf8').trim().split('\n').length,1);
    await h.w.send({ id, expectedTurn: live.turn, text: '下一轮' });
    await h.matches(id, s => s.state === 'idle' && s.turn !== live.turn);
    await assert.rejects(async () => h.w.send({ id, expectedTurn: live.turn, text: '过期回答' }), /轮次已变化/);
    h.w.store.db.prepare('DELETE FROM message_questions').run();
    await h.w.readQuestionChoices(id);
    const restoredQuestion = h.w.store.history(id).messages.find(m=>m.id===question.id);
    assert.deepEqual(restoredQuestion?.questions,question.questions);
    assert.equal(restoredQuestion?.originNativeTurn,live.nativeTurn);
  } finally { rpc.close(); }
});

for (const agent of ['codex', 'agy'] as const) {
  test(agent + ' 运行期间排队的技能在下一轮使用原生调用', async t => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent });
    await h.w.send({ id, text: '审批' });
    const waiting = await h.matches(id, s => s.state === 'waiting' && s.requests.length > 0 && s);
    await h.w.enqueue({ id, expectedTurn: waiting.turn, text: '/skill demo 检查' });
    await h.w.answer({ id, key: waiting.requests[0].key, answer: agent === 'agy' ? 'allow' : 'yes' });
    const done = await h.matches(id, s => s.turn !== waiting.turn && s.state === 'idle' && s);
    assert.equal(done.outcome, 'completed');
    assert.equal(done.nativeId, waiting.nativeId);
    const input = JSON.parse(readFileSync(join(h.project.cwd, '.maestro-fixture-input'), 'utf8'));
    assert.equal(input[0].text, agent === 'agy' ? '/demo 检查' : '$demo 检查');
    if (agent === 'codex') assert.deepEqual(input[1], { type: 'skill', name: 'demo', path: join(h.project.cwd, 'SKILL.md') });
  });

  test(agent + ' 输入命令前可读取和缓存当前项目的候选项', async t => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent });
    const other = h.w.createSession({ projectId: h.id, agent });
    const reading = h.w.refreshCommands(id);
    assert.equal(h.w.refreshCommands(id), reading);
    const commands = await reading;
    assert.deepEqual(commands.map(c => c.name), ['demo']);
    assert.deepEqual(h.w.cachedCommands(other), agent === 'codex' ? commands : []);
    const native = h.w.store.session(id).nativeId;
    if (agent === 'agy') assert.ok(native);
    assert.equal(h.w.store.history(id).messages.length, 0);
    await h.detach(); h.attach();
    assert.deepEqual(h.w.cachedCommands(id), commands);
    await h.w.refreshCommands(id);
    await h.w.send({ id, text: agent === 'codex' ? '/skill demo 查目录' : '/demo 查目录' });
    const used = await h.matches(id, s => s.outcome === 'completed' && s.nativeId);
    if (agent === 'agy') assert.equal(used, native);
    assert.deepEqual(readFileSync(join(h.project.cwd, '.maestro-fixture-starts'), 'utf8').trim().split('\n'), [used]);
  });
}

test('agy 首次读取命令时发送消息，共用一个原生会话', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'agy' });
  writeFileSync(join(h.project.cwd, '.delay-command-catalog'), '');
  const commands = h.w.refreshCommands(id);
  const marker = join(h.project.cwd, '.opening-session');
  await until(() => existsSync(marker));
  await Promise.all([commands, h.w.send({ id, text: '开始' })]);
  const native = await h.matches(id, s => s.outcome === 'completed' && s.nativeId);
  assert.equal(readFileSync(marker, 'utf8'), native);
  assert.deepEqual(readdirSync(h.project.cwd).filter(f => f.startsWith('.maestro-fixture-agy-')), ['.maestro-fixture-agy-' + native + '.json']);
});

test('从开发机删除会话后可以手动重新导入原生历史', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const kept = h.w.createSession({ projectId: h.id, agent: 'agy' });
  await h.w.send({ id, text: '异步选择', images: [png] });
  const running = await h.matches(id, (s, messages) => messages.some(m => m.questions?.length) && s);
  await assert.rejects(h.w.deleteSession(id), /结束当前轮次/);
  await h.w.stop(id);
  await h.matches(id, s => s.state === 'idle');
  const attachment = h.w.store.history(id).messages.find(m => m.images.length)?.images[0];
  assert.ok(attachment);
  const models = await h.w.refreshModels(id);
  h.w.selectModel({ id, model: models[0].id });
  await h.w.deleteSession(id);
  await h.w.deleteSession(id);
  assert.throws(() => h.w.store.image(attachment.id), /图片不存在/);
  assert.deepEqual(h.w.index().sessions.map(s => s.id), [kept]);
  assert.deepEqual(h.w.store.db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(h.w.store.modelPreference(id), undefined);
  await h.detach(); h.attach();
  assert.deepEqual(h.w.index().deletedDrafts, [id]);
  h.w.clearedDrafts([id]);
  assert.deepEqual(h.w.index().deletedDrafts, []);
  assert.ok(running.nativeId);
  const reopened = await h.w.openHistory({ projectId: h.id, agent: 'codex', nativeId: running.nativeId });
  assert.notEqual(reopened.id, id);
  assert.equal(h.w.store.session(reopened.id).nativeId, running.nativeId);
  assert.notEqual(h.w.store.replica(reopened.id)?.remoteId,id);
  assert.ok(h.w.store.history(reopened.id).messages.some(m => m.body === '异步选择'));
  const rpc = h.connect();
  t.after(() => rpc.close());
  const legacy = { id:randomUUID(), agent:'codex', project:h.project, nativeId:running.nativeId };
  await assert.rejects(rpc.request('open',legacy),/已从开发机删除/);
  await rpc.request('deleteSession',legacy);
  const imported = await rpc.request('sync',{id:h.w.store.replica(reopened.id)!.remoteId,after:0});
  assert.ok(!imported.missing && imported.session.nativeId===running.nativeId);
  const { DatabaseSync } = await import('node:sqlite');
  const journal = new DatabaseSync(join(h.project.cwd,'..','sessions.db'),{readOnly:true});
  try {
    for (const table of ['events','sessions','session_directory']) assert.equal(journal.prepare('SELECT 1 FROM '+table+' WHERE id=?').get(id), undefined);
  } finally { journal.close(); }
});

test('删除需要开发机确认，断线和未获回执的消息都保留本机记录', async t => {
  const db = new Store(':memory:');
  const sync = Promise.withResolvers(), began = Promise.withResolvers<void>();
  const w = new Workspace(db, () => ({ request(method: string) {
    if (method === 'hello') return Promise.resolve('service');
    if (method === 'deleteSession') throw Error('SSH 已断开');
    assert.equal(method, 'sync'); began.resolve(); return sync.promise;
  }, close() {} } as Connection));
  t.after(async () => { await w.shutdown(); db.close(); });
  const projectId = w.addProject({ target: 'offline', cwd: '/test', name: '测试' });
  const id = w.createSession({ projectId, agent: 'agy' });
  db.bind(id, id, 'service');
  const work = w.update(id);
  await began.promise;
  db.db.prepare('INSERT INTO outbox VALUES(?,?,?)').run(id, 'send', '{}');
  await assert.rejects(w.deleteSession(id), /操作回执/);
  assert.throws(() => w.deleteProject(projectId), /操作回执/);
  db.db.prepare('DELETE FROM outbox WHERE sessionId=?').run(id);
  await assert.rejects(w.deleteSession(id), /SSH 已断开/);
  sync.reject(Error('SSH 已断开'));
  await work;
  assert.ok(db.hasSession(id));
});

test('删除项目只清除该项目的本机数据，可重新打开开发机上的历史', async t => {
  const h = await setup(t);
  const other = h.w.addProject({...h.project, name: '共用目录的项目'});
  const kept = h.w.createSession({projectId: other, agent: 'codex'});
  const source = h.w.createSession({projectId: h.id, agent: 'codex', title: '审阅'});
  const handoff = h.w.createHandoff(source, '交接草稿');
  h.w.saveAction(h.id, {id: '', name: '检查', command: 'pwd'});
  h.w.saveAction(other, {id: '', name: '保留', command: 'pwd'});
  await h.w.send({id: source, text: '异步选择', images: [png]});
  const running = await h.matches(source, (s, messages) => messages.some(m => m.questions?.length) && s);
  const attachment = h.w.store.history(source).messages.flatMap(m => m.images)[0];
  assert.throws(() => h.w.deleteProject(h.id), /审阅.*结束当前轮次/);
  await h.w.enqueue({id: source, text: '稍后处理', expectedTurn: running.turn});
  const queued = await h.matches(source, s => s.queue?.[0]);
  assert.throws(() => h.w.deleteProject(h.id), /队列/);
  assert.equal(h.w.handoffDraft(handoff), '交接草稿');
  assert.deepEqual(h.w.index().deletedDrafts, []);
  await h.w.withdraw(source, queued.id);
  await h.w.stop(source);
  await h.matches(source, s => s.state === 'idle');
  for (const id of [source, kept]) {
    await h.w.refreshModels(id);
    await h.w.refreshCommands(id);
  }
  await h.w.refreshCommands(handoff);
  h.w.deleteProject(h.id);
  h.w.deleteProject(h.id);
  await h.detach(); h.attach();
  const index = h.w.index();
  assert.deepEqual(index.projects.map(p => p.id), [other]);
  assert.deepEqual(index.sessions.map(s => s.id), [kept]);
  assert.deepEqual(index.deletedDrafts, [source, handoff].sort());
  assert.deepEqual(index.inbox, []);
  assert.throws(() => h.w.store.image(attachment.id), /图片不存在/);
  assert.deepEqual(h.w.projectActions(h.id), []);
  assert.equal(h.w.projectActions(other)[0].name, '保留');
  for (const table of ['command_catalogs', 'model_catalogs']) {
    const scopes = h.w.store.db.prepare('SELECT scope FROM ' + table).all();
    assert.deepEqual(scopes.map(row => JSON.parse(String(row.scope))[0]), [other]);
  }
  assert.deepEqual(h.w.store.db.prepare('PRAGMA foreign_key_check').all(), []);
  h.w.deleteProject(other);
  const empty = h.w.addProject(h.project);
  h.w.deleteProject(empty);
  assert.deepEqual(h.w.index().projects, []);
  assert.deepEqual(h.w.index().hosts, [h.project.target]);
  const projectId = h.w.addProject(h.project);
  const restored = await h.w.openHistory({projectId, agent: 'codex', nativeId: running.nativeId!});
  assert.ok(h.w.store.history(restored.id).messages.some(m => m.questions?.length));
});

for (const agent of ['codex', 'agy'] as const) {
  test(agent + ' 压缩保留原生上下文，clear 只重置原生上下文并保留 Maestro 历史', async t => {
    const h = await setup(t);
    writeFileSync(join(h.project.cwd, '.compact-available'), '');
    const id = h.w.createSession({ projectId: h.id, agent });
    await h.w.refreshModels(id);
    h.w.selectModel({ id, model: 'second-model', effort: 'high' });
    await h.w.send({ id, text: '记住 测试编号' });
    const native = await h.matches(id, s => s.outcome === 'completed' && s.nativeId);
    assert.throws(() => h.w.send({ id, text: '/clear', images: [png] }), /移除图片/);
    assert.throws(() => h.w.send({ id, text: '/clear 新任务', images: [png] }), /移除图片/);
    if (agent === 'codex') assert.throws(() => h.w.send({ id, text: '/compact 附加文字' }), /单独发送/);
    await h.w.send({ id, text: '/compact' });
    if (agent === 'codex') {
      const active = await h.matches(id, s => s.compacting && s.nativeTurn && s);
      await assert.rejects(async () => h.w.send({ id, steerTurn: active.turn, text: '补充' }), /不能追加/);
    }
    await h.matches(id, s => s.outcome === 'completed');
    assert.equal(h.w.store.session(id).nativeId, native);
    const nativeHistory = JSON.parse(readFileSync(join(h.project.cwd, '.maestro-fixture-' + agent + '-' + native + '.json'), 'utf8'));
    const last = nativeHistory.turns.at(-1).items[0];
    if (agent === 'codex') assert.equal(last.type, 'contextCompaction');
    else {
      assert.equal(last.content[0].text, '/compact');
      assert.ok(h.w.store.history(id).messages.some(m => m.body === 'agy 已处理上下文压缩命令。'));
    }
    await h.w.send({ id, text: '取回' });
    await h.matches(id, (s, ms) => s.outcome === 'completed' && ms.some(m => m.kind === 'assistant' && m.body === '测试编号'));
    const original = h.w.store.session(id);
    const before = h.w.store.history(id).messages;
    await h.w.send({ id, text: '/clear' });
    const [blank] = h.w.index().sessions;
    assert.deepEqual(h.w.index().sessions.map(s => s.id), [id]);
    assert.deepEqual([blank.title, blank.sidebarPosition, blank.nativeId, blank.model, blank.effort],
      [original.title, original.sidebarPosition, null, 'second-model', 'high']);
    const reset = h.w.store.history(id).messages;
    assert.deepEqual(reset.slice(0, -1), before);
    assert.match(reset.at(-1)!.body, /已重置上下文/);
    assert.deepEqual(h.w.store.history(id, 0, 'current').messages, []);
    await h.detach();
    h.attach();
    await h.w.send({ id, text: '取回' });
    const freshNative = await h.matches(id, s => s.outcome === 'completed' && s.nativeId);
    assert.notEqual(freshNative, native);
    const messages = h.w.store.history(id).messages;
    assert.deepEqual(messages.slice(0, reset.length), reset);
    const current = h.w.store.history(id, 0, 'current').messages;
    assert.deepEqual(current.filter(m => m.kind === 'user').map(m => m.body), ['取回']);
    assert.ok(!current.some(m => m.body.includes('测试编号')));
    const fresh = JSON.parse(readFileSync(join(h.project.cwd, '.maestro-fixture-' + agent + '-' + freshNative + '.json'), 'utf8'));
    assert.equal(fresh.turns.length, 1);
    assert.equal(fresh.turns[0].items[0].content[0].text, '取回');
    await h.w.send({ id, text: '/clear 新任务' });
    assert.equal(h.w.store.session(id).title, '新任务');
    assert.equal(h.w.store.session(id).nativeId, null);
    assert.deepEqual(h.w.store.history(id).messages.slice(0, -1), messages);
    const restored = await h.w.openHistory({projectId:h.id,agent,nativeId:native});
    assert.notEqual(restored.id,id);
    assert.ok(h.w.store.history(restored.id).messages.some(m => m.body.includes('测试编号')));
  });
}

for (const agent of ['codex','agy'] as const) {
  test(agent + ' 下一轮队列在桌面关闭后继续按顺序执行，撤回和重试不会重复发送', async t => {
    const h = await setup(t);
    const id = h.w.createSession({projectId:h.id,agent});
    await h.w.send({id,text:'审批'});
    const session = await h.matches(id,s=>s.state==='waiting' && s);
    const rpc = h.connect();
    t.after(()=>rpc.close());
    const p={id,agent,project:h.project,turn:session.turn,operation:randomUUID(),message:{text:'第一条',images:[]}};
    await rpc.request('enqueue',p);
    await rpc.request('enqueue',p);
    await h.w.enqueue({id,text:'撤回我',expectedTurn:session.turn});
    await h.w.enqueue({id,text:'最后一条',expectedTurn:session.turn});
    const queue = await h.matches(id,s=>s.queue?.length===3 && s.queue);
    assert.match(h.w.index().sessions[0].deletionBlock,/队列/);
    await h.w.withdraw(id,queue[1].id);
    const q=session.requests[0];
    assert.ok(h.w.index().inbox.some(item=>item.anchor==='request-'+q.key));
    await h.detach();
    await rpc.request('answer',{id,project:h.project,agent,turn:session.turn,key:q.key,answer:agent==='codex'?'yes':'allow',operation:randomUUID()});
    try {await until(async()=>{
      const page=await rpc.request('sync',{id,after:0});
      return !page.missing && page.session.turn===queue[2].id && page.session.state==='idle';
    });} finally {h.attach();}
    await h.matches(id,(s,ms)=>s.state==='idle' && ms.some(m=>m.body==='最后一条'));
    assert.deepEqual(h.w.store.history(id).messages.filter(m=>m.kind==='user').map(m=>m.body),['审批','第一条','最后一条']);
    assert.equal(h.w.index().inbox.length,0);
  });
}
test('重连后保留旧消息和图片，重复回执和旧轮次请求不会重复重置上下文', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id, agent:'codex'});
  await h.w.send({id, text:'记住 旧消息', images:[png]});
  const old = await h.matches(id, s => s.outcome === 'completed' && s);
  const image = h.w.store.history(id).messages.find(m=>m.images.length)!.images[0];
  const rpc = h.connect();
  t.after(() => rpc.close());
  const clear = {id, agent:'codex', project:h.project, operation:randomUUID(), turn:old.turn, message:{text:'新上下文'}};
  await h.detach();
  try {
    await rpc.request('clear', clear);
    await rpc.request('send', {...clear, operation:randomUUID(), turn:clear.operation, message:{text:'新消息'}});
    await rpc.request('clear', clear);
    await assert.rejects(rpc.request('clear', {...clear, operation:randomUUID()}), /轮次已变化/);
  } finally { h.attach(); }
  const current = await h.matches(id, (s, ms) => s.outcome === 'completed' && ms.some(m=>m.body==='新消息') && s);
  assert.equal(current.title, '新上下文');
  assert.notEqual(current.nativeId, old.nativeId);
  const messages = h.w.store.history(id).messages;
  assert.deepEqual(messages.filter(m=>m.kind==='user').map(m=>m.body), ['记住 旧消息','新消息']);
  assert.equal(messages.filter(m=>m.body.includes('已重置上下文')).length, 1);
  assert.equal(h.w.store.image(image.id), 'data:image/png;base64,' + png.data);
  assert.equal(h.w.index().sessions.length, 1);
});

test('另一台桌面首次同步长会话时逐页读取 clear 之前的全部消息', async t => {
  const h = await setup(t);
  const nativeId = randomUUID();
  const turns = Array.from({ length: 120 }, (_, i) => ({
    id: 'turn-' + i, status: 'completed', items: [
      { type: 'userMessage', id: 'user', content: [{ type: 'text', text: '输入 ' + i }] },
      { type: 'agentMessage', id: 'reply', text: '回复 ' + i },
    ],
  }));
  writeFileSync(join(h.project.cwd, '.maestro-fixture-codex-' + nativeId + '.json'), JSON.stringify({ id: nativeId, cwd: h.project.cwd, turns }));
  const { id } = await h.w.openHistory({ projectId: h.id, agent: 'codex', nativeId });
  await h.w.send({ id, text: '/clear', confirmed: true });
  await h.w.send({ id, text: '新任务' });
  await h.matches(id, s => s.outcome === 'completed');
  const original = h.w.store.history(id).messages.map(m => m.body);
  assert.ok(original.includes('输入 0') && original.includes('回复 119') && original.includes('新任务'));
  const store = new Store(':memory:');
  const other = new Workspace(store, h.connect);
  t.after(async () => { await other.shutdown(); store.close(); });
  const copy = store.createSession(store.addProject(h.project), 'codex');
  const { remoteId, service } = h.w.store.replica(id)!;
  store.bind(copy, remoteId, service);
  await other.update(copy);
  assert.deepEqual(store.history(copy).messages.map(m => m.body), original);
  assert.deepEqual(store.history(copy, 0, 'current').messages.filter(m => m.kind === 'user').map(m => m.body), ['新任务']);
});

test('中止后队列保持暂停，服务重启后可手动继续', async t => {
  const h=await setup(t);
  const id=h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'等待'});
  const turn=await h.matches(id,s=>s.nativeTurn && s.turn);
  await assert.rejects(h.w.send({id,text:'/clear'}),/结束或核对/);
  await h.w.enqueue({id,text:'下一项',expectedTurn:turn});
  await h.w.stop(id,turn);
  await h.matches(id,s=>s.queuePaused && s.state==='idle');
  await assert.rejects(h.w.send({id,text:'/clear'}),/排队消息/);
  await h.stopService();
  await h.start();
  await h.matches(id,s=>s.queuePaused && s.queue?.length===1);
  await h.w.resumeQueue(id,true);
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.some(m=>m.kind==='user' && m.body==='下一项') && !s.queue?.length);
});
test('工作树与项目历史隔离，清空、重新打开、删除本机会话后保留工作文件', async t=>{
  const h=await setup(t);
  const oldPath=process.env.PATH, oldHome=process.env.MAESTRO_TEST_TREE_HOME;
  const hostBin=mkdtempSync(join(dir,'tree-bin-'));
  writeFileSync(join(hostBin,'ssh'),'#!/bin/sh\nfor arg do cmd=$arg; done\nexport HOME="$MAESTRO_TEST_TREE_HOME"\nexec sh -c "$cmd"\n',{mode:0o700});
  process.env.PATH=hostBin+':'+oldPath;
  process.env.MAESTRO_TEST_TREE_HOME=hostBin;
  t.after(()=>{process.env.PATH=oldPath;if(oldHome===undefined)delete process.env.MAESTRO_TEST_TREE_HOME;else process.env.MAESTRO_TEST_TREE_HOME=oldHome;});
  const git=(...args:string[])=>execFileSync('git',['-C',h.project.cwd,...args]);
  git('init','-q','-b','main');
  writeFileSync(join(h.project.cwd,'source.txt'),'base\n');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','base');
  const operation=randomUUID(), spec={projectId:h.id,agent:'codex' as const,operation};
  const creation = h.w.createTreeSession(spec);
  assert.throws(() => h.w.deleteProject(h.id), /工作树创建/);
  const id=await creation;
  assert.equal(await h.w.createTreeSession(spec),id);
  const tree=h.w.store.tree(id)!;
  assert.notEqual(tree.cwd,h.project.cwd);
  writeFileSync(join(tree.cwd,'source.txt'),'new\n');
  const fileName="未跟踪 '文件'.txt";
  writeFileSync(join(tree.cwd,fileName),'local\n');
  assert.deepEqual((await h.w.reviewFiles(id)).files.sort(),['source.txt',fileName].sort());
  assert.match(await h.w.reviewDiff(id,'',fileName),/\+local/u);
  assert.match(await h.w.reviewDiff(id,'','source.txt'),/-base\n\+new/u);
  assert.deepEqual((await h.w.reviewFiles(id,'refs/heads/main')).files,[]);
  execFileSync('git',['-C',tree.cwd,'add','source.txt']);
  execFileSync('git',['-C',tree.cwd,'-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','change']);
  assert.match(await h.w.reviewDiff(id,'refs/heads/main','source.txt'),/\+new/u);
  assert.equal(readFileSync(join(h.project.cwd,'source.txt'),'utf8'),'base\n');
  await h.w.send({id,text:'pwd'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.some(m=>m.kind==='assistant' && m.body===tree.cwd));
  const nativeId=h.w.store.session(id).nativeId!;
  await h.w.send({id,text:'/clear'});
  assert.equal(h.w.store.tree(id)?.id,operation);
  await h.w.deleteSession(id);
  assert.equal(readFileSync(join(tree.cwd,fileName),'utf8'),'local\n');
  assert.ok((await h.w.listHistory({projectId:h.id,agent:'codex',treeId:operation})).sessions.some(s=>s.nativeId===nativeId));
  const restored=await h.w.openHistory({projectId:h.id,agent:'codex',nativeId,treeId:operation});
  assert.equal(h.w.store.tree(restored.id)?.cwd,tree.cwd);
  h.w.deleteProject(h.id);
  assert.deepEqual(h.w.index().worktrees, []);
  assert.equal(readFileSync(join(tree.cwd,fileName),'utf8'),'local\n');
  assert.ok(git('worktree','list','--porcelain').toString().includes('worktree ' + tree.cwd));
});

test('关闭提问只更新对应卡片，重开工作区和补读选项后仍保持关闭', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId: h.id, agent: 'codex'});
  const other = h.w.createSession({projectId: h.id, agent: 'codex'});
  const key = 'remote/previous/ai:call_shared';
  const questions = [{title: '是否继续？', options: ['继续', '结束']}];
  for (const sid of [id, other]) {
    const message = h.w.store.entry(sid, {key, kind: 'assistant'});
    h.w.store.saveQuestions(message, questions);
  }
  const before = h.w.store.history(id);
  assert.equal(h.w.index().inbox.length, 2);
  h.w.dismissQuestion(id, key);
  const change = h.w.store.history(id, before.revision);
  assert.equal(change.messages.length, 1);
  assert.equal(change.messages[0].questionsClosed, true);
  assert.deepEqual(change.messages[0].questions, questions);
  assert.deepEqual(h.w.index().inbox.map(i => i.sessionId), [other]);
  h.w.dismissQuestion(id, key);
  assert.deepEqual(h.w.store.history(id, change.revision).messages, []);
  await h.detach();
  h.attach();
  h.w.store.restoreQuestions(id, [{itemId: 'call_shared', nativeTurn: 'previous', questions}]);
  const history = h.w.store.history(id).messages;
  assert.equal(history.length, 1);
  assert.equal(history[0].questionsClosed, true);
  assert.deepEqual(h.w.index().inbox.map(i => i.sessionId), [other]);
});

test('跨项目待处理列表区分技能、授权及异步回答，过期选择不能停止新任务',async t=>{
  const h=await setup(t);
  const second=h.w.addProject({...h.project,name:'另一个项目'});
  const a=h.w.createSession({projectId:h.id,agent:'codex'}), b=h.w.createSession({projectId:second,agent:'agy'});
  await Promise.all([h.w.send({id:a,text:'/skills'}),h.w.send({id:b,text:'审批'})]);
  const s=await h.matches(a,s=>s.state==='waiting' && s);
  await h.matches(b,s=>s.state==='waiting');
  assert.equal(h.w.index().inbox.length,2);
  assert.equal(s.requests[0].picker,true);
  await h.w.endChoice(a,s.turn!,s.requests[0].key);
  await h.matches(a,s=>s.state==='idle');
  await h.w.send({id:a,text:'异步选择'});
  const m=await h.matches(a,(_,ms)=>ms.find(m=>m.questions?.length));
  assert.ok(h.w.index().inbox.some(v=>v.sessionId===a && v.anchor==='question-'+m.id));
  await assert.rejects(h.w.endChoice(a,s.turn!,s.requests[0].key),/轮次/);
  const turn=h.w.index().sessions.find(s=>s.id===a)!.turn;
  const questionItemId=JSON.stringify(['request_user_input_async',m.itemId,0]);
  const text='<send_user_message_question_reply>\n'+JSON.stringify([{questionItemId,question:m.questions![0].title,answer:'启用'}])+'\n</send_user_message_question_reply>';
  await h.w.send({id:a,steerTurn:turn,text});
  await h.matches(a,(_,ms)=>ms.some(m=>m.kind==='user' && m.body===text));
  assert.deepEqual(h.w.index().inbox.map(i=>i.sessionId),[b]);
});

for (const agent of ['codex','agy'] as const) {
  test(agent+' 同步任务进度，合并更新并保留重开后的执行记录', async t => {
    const h = await setup(t);
    const id = h.w.createSession({projectId:h.id,agent});
    await h.w.send({id,text:'任务进度'});
    await h.matches(id,s=>s.state==='idle' && s.outcome==='completed');
    const entries = () => h.w.store.historyPage(id,'latest').messages.filter(m=>m.progress);
    const items = entries();
    assert.equal(items.length,agent==='agy' ? 1 : 2);
    assert.deepEqual(items[0].progress,[{title:'检查日志',state:'completed'},{title:'复核',state:'running'}]);
    if (agent==='codex') {
      assert.deepEqual(items[1].progress,[{title:'/one',state:'completed'},{title:'调查失败',state:'failed',detail:'任务超时'}]);
      assert.equal((await h.w.store.searchHistory(id,{text:'任务超时'})).hits[0].id, items[1].id);
    }
    await h.detach();
    h.attach();
    assert.deepEqual(entries(),items);
  });

  test(agent+' 按轮次保存文件变更和差异行号',async t=>{
    const h=await setup(t);
    const id=h.w.createSession({projectId:h.id,agent});
    await h.w.send({id,text:'审阅变更'});
    const s=await h.matches(id,s=>s.state==='idle' && s);
    const items=h.w.store.history(id).messages.filter(m=>m.fileChanges?.length);
    assert.ok(items.length>0);
    assert.ok(items.every(m=>m.originTurn===s.turn));
    const file=items.at(-1)!.fileChanges![0];
    const {filePatch,numberedDiff}=await import('../src/core/diffs.ts');
    assert.equal(file.path,'demo.txt');
    assert.ok(numberedDiff(filePatch(file)).some(l=>l.text==='+changed' && l.next===2));
    await h.detach();h.attach();
    assert.deepEqual(h.w.store.history(id).messages.filter(m=>m.fileChanges?.length),items);
  });
}

test('从开发机管理打开其他桌面的等待会话，保留原生请求并复用本地项目',async t=>{
  const h=await setup(t);
  const rpc=h.connect();
  const id=randomUUID(), turn=randomUUID();
  try {
    await rpc.request('send',{id,project:h.project,agent:'codex',turn:'',operation:turn,message:{text:'审批',images:[]}});
    await until(async()=>{const s=await rpc.request('sync',{id,after:0});return !s.missing && s.session.state==='waiting';});
    assert.equal(h.w.index().sessions.length,0);
    const local=await h.w.viewHostSession(h.project.target,id);
    assert.equal(local.projectId,h.id);
    assert.deepEqual(await h.w.viewHostSession(h.project.target,id),local);
    const q=h.w.index().sessions[0].requests[0];
    assert.equal(h.w.index().inbox[0].anchor,'request-'+q.key);
    await h.w.answer({id:local.id,key:q.key,answer:'yes'});
    await h.matches(local.id,s=>s.state==='idle' && s.outcome==='completed');
  } finally {rpc.close();}
});

test('开发机诊断只检测 Agent 账号和项目 CLI',async t=>{
  const h=await setup(t);
  const rpc=h.connect();
  try {
    assert.equal(await rpc.request('version',{}),'dev');
    const info=await rpc.request('agentDiagnostics',{project:h.project});
    assert.ok(info.user);
    assert.ok(info.home);
    assert.equal(info.codex,h.project.codexBin+' fixture 1.2.3');
    assert.equal(info.agy,h.project.agyBin+' fixture 1.2.3');
    assert.deepEqual(Object.keys(info).sort(), ['agy','codex','home','user']);
    assert.deepEqual(await rpc.request('diagnostics',{project:h.project}), info);
    assert.deepEqual(await h.w.probe(h.project), {
      codex: true, agy: true, details: { codex: info.codex, agy: info.agy },
    });
    const unavailable = await h.w.probe({...h.project, agyBin: h.project.cwd});
    assert.equal(unavailable.agy, false);
    assert.equal(unavailable.details?.codex, info.codex);
    assert.equal(existsSync(join(h.project.cwd,'.unexpected-gh-call')), false);
  } finally {rpc.close();}
});

test('排队编辑保留图片和顺序，追加按回执消费，失败保留原项', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id, agent:'codex'});
  await h.w.send({id,text:'异步选择'});
  const live = await h.matches(id,(s,ms)=>s.nativeTurn && ms.some(m=>m.questions?.length) && s);
  const original = '完整的文字'.repeat(100);
  await h.w.enqueue({id,text:original,images:[png],expectedTurn:live.turn});
  await h.w.enqueue({id,text:'拒绝追加',expectedTurn:live.turn});
  const [first,second] = (await h.matches(id,s=>s.queue?.length === 2 && s.queue));
  assert.equal(await h.w.queuedText(id,first.id),original);
  await h.w.editQueued(id,first.id,original,'修改后的说明');
  await assert.rejects(h.w.editQueued(id,first.id,original,'过期编辑'),/已被修改/);
  assert.deepEqual((await h.matches(id,s=>s.queue?.length === 2 && s.queue)).map(q=>q.id),[first.id,second.id]);
  await assert.rejects(h.w.promoteQueued(id,second.id,live.turn!),/turn not steerable/);
  await h.matches(id,s=>s.queuePaused && s.queue?.length === 2);
  const rpc = h.connect(); t.after(()=>rpc.close());
  const promotion = {id,agent:'codex',project:h.project,key:first.id,turn:live.turn,operation:randomUUID()};
  await Promise.all([rpc.request('promoteQueued',promotion),rpc.request('promoteQueued',promotion)]);
  const messages = await h.matches(id,(s,ms)=>s.queue?.length === 1 && ms.filter(m=>m.body==='修改后的说明'));
  assert.equal(messages.length,1);
  assert.equal(messages[0].images.length,1);
  assert.equal(await h.w.queuedText(id,second.id),'拒绝追加');
  await assert.rejects(h.w.editQueued(id,first.id,'修改后的说明','调用过期'),/已开始或已撤回/);
  await h.w.stop(id,live.turn);
  await h.matches(id,s=>s.state==='idle');
});

test('交接使用同一工作树、独立原生 ID 和可恢复的草稿', async t => {
  const h = await setup(t);
  const source = h.w.createSession({projectId:h.id,agent:'agy'});
  h.w.store.db.prepare('INSERT INTO worktrees VALUES(?,?,?,?)').run('tree',h.id,h.project.cwd+'/tree','topic');
  h.w.store.db.prepare('INSERT INTO session_trees VALUES(?,?)').run(source,'tree');
  h.w.store.saveNativeId(source,'source-native');
  const target = h.w.createHandoff(source,'请检查失败的断言');
  await h.detach(); h.attach();
  const session = h.w.index().sessions.find(s=>s.id===target)!;
  assert.equal(session.agent,'codex');
  assert.equal(session.nativeId,null);
  assert.equal(session.handoff?.sourceId,source);
  assert.equal(h.w.store.tree(target)?.id,'tree');
  assert.equal(h.w.handoffDraft(target),'请检查失败的断言');
  assert.equal(h.w.store.history(target).messages.length,0);
  const back = h.w.createHandoff(target,'复查结果');
  assert.equal(h.w.store.session(back).agent,'agy');
  await h.w.deleteSession(source);
  assert.equal(h.w.index().sessions.find(s=>s.id===target)?.handoff?.sourceId,null);
  assert.equal(h.w.handoffDraft(target),'请检查失败的断言');
});

test('归档工作树后复查改动、基准和运行状态，清理后保留分支和会话', async t => {
  const h = await setup(t);
  const root = join(h.project.cwd,'..');
  const bin = mkdtempSync(join(dir,'tree-client-'));
  const previousPath = process.env.PATH;
  writeFileSync(join(bin,'ssh'),'#!/bin/sh\nfor arg do cmd=$arg; done\nexport HOME=' + quote(root) + '\nexec sh -c "$cmd"\n',{mode:0o700});
  process.env.PATH = bin + ':' + previousPath;
  t.after(() => { process.env.PATH = previousPath; });
  const git = (cwd: string,...args: string[]) => execFileSync('git',['-C',cwd,...args],{encoding:'utf8'}).trim();
  git(h.project.cwd,'init','-q','-b','main');
  writeFileSync(join(h.project.cwd,'.gitignore'),'ignored\n');
  git(h.project.cwd,'add','.');
  const commit = (cwd: string) => git(cwd,'-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','test');
  commit(h.project.cwd);
  const id = randomUUID();
  const session = await h.w.createTreeSession({projectId:h.id,agent:'agy',operation:id});
  const tree = h.w.store.tree(session)!;
  const clean = await h.w.inspectTree(id);
  assert.equal(clean.base,'refs/heads/main');
  assert.equal(clean.merged,'merged');
  await assert.rejects(h.w.cleanTree(id,clean),/归档/);
  h.w.archiveTree(id,true);
  h.w.archiveTree(id,false);
  h.w.archiveTree(id,true);
  writeFileSync(join(tree.cwd,'ignored'),'keep');
  assert.deepEqual((await h.w.inspectTree(id)).changes,['!! ignored']);
  await assert.rejects(h.w.cleanTree(id,clean),/尚有文件/);
  assert.equal(readFileSync(join(tree.cwd,'ignored'),'utf8'),'keep');
  rmSync(join(tree.cwd,'ignored'));
  writeFileSync(join(tree.cwd,'work'),'task');
  git(tree.cwd,'add','work');
  commit(tree.cwd);
  assert.equal((await h.w.inspectTree(id)).merged,'unmerged');
  await assert.rejects(h.w.cleanTree(id,clean),/尚未合并/);
  git(h.project.cwd,'merge','--ff-only',tree.branch);
  await assert.rejects(h.w.cleanTree(id,clean),/提交已改变/);
  const merged = await h.w.inspectTree(id);
  const linked = h.w.addProject({...h.project,name:'任务',cwd:tree.cwd});
  const routine = {id:randomUUID(),agent:'codex' as const,name:'检查',prompt:'pwd',minutes:60};
  await h.w.routineSave(linked,routine);
  await assert.rejects(h.w.cleanTree(id,merged),/定时任务/);
  await h.w.routineDelete(linked,routine.id);
  await h.w.cleanTree(id,merged);
  assert.equal(h.w.store.tree(session)?.status,'cleaned');
  assert.equal(existsSync(tree.cwd),false);
  assert.equal(git(h.project.cwd,'rev-parse',tree.branch),merged.head);
  await assert.rejects(async () => h.w.send({id:session,text:'pwd'}),/已清理/);
});

test('项目任务在桌面离线时定时运行，合并重复触发并跳过服务停机期间的执行', async t => {
  const h = await setup(t);
  const { DatabaseSync } = await import('node:sqlite');
  const journal = new DatabaseSync(join(h.project.cwd,'..','sessions.db'));
  t.after(() => journal.close());
  const task = {id:randomUUID(),name:'核对目录',prompt:'审批',agent:'codex' as const,minutes:1};
  await h.w.routineSave(h.id,task);
  assert.equal((await h.w.routineList(h.id))[0].name,task.name);
  const other = h.w.addProject({...h.project,cwd:dir});
  assert.deepEqual(await h.w.routineList(other),[]);
  await assert.rejects(h.w.routineSave(other,task),/其他项目/);
  await h.detach();
  journal.prepare('UPDATE routines SET next=? WHERE id=?').run(Date.now()-50,task.id);
  await until(() => journal.prepare('SELECT session FROM routine_runs WHERE routine=?').get(task.id));
  h.attach();
  const scheduled = (await h.w.routineHistory(h.id,task.id))[0];
  const key = randomUUID();
  const repeated = await Promise.all([h.w.routineRun(h.id,task.id,key),h.w.routineRun(h.id,task.id,randomUUID())]);
  assert.deepEqual(repeated,[scheduled.id,scheduled.id]);
  const {id} = await h.w.viewHostSession(h.project.target,scheduled.id);
  const q = await h.matches(id,s => s.state === 'waiting' && s.requests[0]);
  await h.w.answer({id,key:q.key,answer:'yes'});
  await h.matches(id,s => s.outcome === 'completed');
  assert.equal(await h.w.routineRun(h.id,task.id,key),scheduled.id);
  await h.stopService();
  journal.prepare('UPDATE routines SET next=? WHERE id=?').run(Date.now()-600000,task.id);
  await h.start();
  assert.ok((await h.w.routineList(h.id))[0].next > Date.now());
  assert.equal((await h.w.routineHistory(h.id,task.id)).length,1);
  await h.w.routineSave(h.id,{...task,minutes:0,prompt:'pwd',agent:'agy'});
  const next = await h.w.routineRun(h.id,task.id,randomUUID());
  assert.notEqual(next,scheduled.id);
  const reopened = await h.w.viewHostSession(h.project.target,next);
  await h.matches(reopened.id,(s,ms) => s.outcome === 'completed' && ms.some(m => m.body === h.project.cwd));
  assert.equal((await h.w.routineList(h.id))[0].next,0);
  await h.w.routineDelete(h.id,task.id);
  assert.deepEqual(await h.w.routineList(h.id),[]);
});

test('Codex 目标按原生会话保存，支持运行中查询、暂停、继续多轮和清除', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const send = (text: string) => h.w.send({ id, text });
  assert.throws(() => h.w.send({id, text:'/goal 测试', images:[png]}), /移除图片/);
  await send('/goal');
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '此会话没有目标。');
  assert.equal(h.w.store.session(id).nativeId, null);
  await send('/goal 可暂停');
  const active = await h.matches(id, s => s.nativeTurn && s.state === 'running' && s);
  await h.w.send({id, text:'/goal', steerTurn: active.turn});
  await h.w.send({id, text:'/goal pause', steerTurn: active.turn});
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('目标已暂停'));
  await h.detach(); h.attach();
  await send('/goal edit 继续验证');
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('目标已暂停 · 继续验证'));
  await send('/goal resume');
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('目标已完成') && ms.some(m => m.body === '目标步骤 2'));
  const maestroTurn = h.w.index().sessions.find(session => session.id === id)!.turn;
  const reports = turnReports(h.w.store.history(id).messages.filter(m => m.originTurn === maestroTurn));
  assert.deepEqual(reports.map(([, group]) => group.files.map(f => f.path)), [['second.txt'], ['first.txt']]);
  assert.equal(new Set(reports.map(([native]) => native)).size, 2);
  await send('/goal clear');
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '目标已清除。');
  assert.equal(h.w.store.session(id).nativeId, active.nativeId);
  await send('/goal');
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '此会话没有目标。');
});

test('Codex 快速模式按会话切换并在重连后作用于原生轮次', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const session = () => h.w.index().sessions.find(s => s.id === id)!;
  async function command(text: string, result: string) {
    await h.w.send({id, text});
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes(result));
  }
  await command('/fast status', '快速模式已关闭');
  assert.equal(session().codexStatus?.serviceTier, 'default');
  assert.equal(session().serviceTier, undefined);
  await command('/fast', '快速模式已开启');
  assert.equal(session().serviceTier, 'priority');
  assert.equal(h.w.store.session(id).nativeId, null);
  await h.detach(); await h.stopService(); await h.start(); h.attach();
  assert.equal(session().serviceTier, 'priority');
  await command('check tier priority', '首轮完成');
  assert.equal(session().codexStatus?.serviceTier, 'priority');
  await command('/fast status', '快速模式已开启');
  await h.w.send({id, text:'等待'});
  const running = await h.matches(id, s => s.state === 'running' && s.nativeTurn && s);
  await h.w.send({id, text:'/fast off', steerTurn:running.turn});
  assert.equal(session().serviceTier, 'default');
  assert.equal(session().codexStatus?.serviceTier, 'default');
  await h.w.stop(id, running.turn);
  await h.matches(id, s => s.state === 'idle');
  await command('check tier default', '续聊完成');
  await command('/fast on', '快速模式已开启');
  assert.equal(session().serviceTier, 'priority');
  await command('/fast off', '快速模式已关闭');
  assert.equal(session().serviceTier, 'default');
  await command('/fast invalid', '用法为 /fast');
  await h.w.refreshModels(id);
  h.w.selectModel({ id, model: 'second-model', effort: 'low' });
  await command('/fast on', '不支持快速模式');
  await command('/fast status', '不支持快速模式');
});


test('停止 Codex 目标会暂停原生目标和排队消息', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  await h.w.send({ id, text: '/goal 可暂停' });
  const running = await h.matches(id, s => s.state === 'running' && s.nativeTurn && s);
  await h.w.enqueue({id, text:'稍后再执行', expectedTurn:running.turn});
  await h.w.stop(id, running.turn);
  await h.matches(id, s => s.state === 'idle' && s.outcome === 'interrupted' && s.queuePaused && s.queue?.length === 1);
  const native = JSON.parse(readFileSync(join(h.project.cwd, '.maestro-fixture-codex-' + running.nativeId + '.json'), 'utf8'));
  assert.equal(native.goal.status, 'paused');
});

test('已有活动目标拒绝替换，恢复时保留早到的轮次直到原生完成', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId: h.id, agent: 'codex'});
  await h.w.send({id, text:'准备'});
  const nativeId = await h.matches(id, s => s.state === 'idle' && s.nativeId);
  const file = join(h.project.cwd, '.maestro-fixture-codex-' + nativeId + '.json');
  const native = JSON.parse(readFileSync(file, 'utf8'));
  native.goal = {objective:'可暂停', status:'active', tokensUsed:10};
  writeFileSync(file, JSON.stringify(native));
  await h.w.send({id, text:'/goal 另一个目标'});
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('已有目标'));
  assert.equal(existsSync(join(h.project.cwd, '.resumed-active-goal')), false);
  await h.w.send({id, text:'/goal resume'});
  const turn = await h.matches(id, s => s.state === 'running' && s.nativeTurn && s.turn);
  await h.w.send({id, text:'/goal pause', steerTurn:turn});
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('目标已暂停'));
  assert.equal(h.w.store.history(id).messages.filter(m => m.body === '目标步骤 1').length, 1);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).turns.at(-1).status, 'completed');
});

test('首条目标被拒绝后仍能创建原生聊天', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id, agent:'codex'});
  await h.w.send({id, text:'/goal ' + 'a'.repeat(4001)});
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('4000'));
  assert.equal(h.w.store.session(id).nativeId, null);
  await h.w.send({id, text:'继续聊天'});
  await h.matches(id, (s, ms) => s.state === 'idle' && s.nativeId && ms.at(-1)?.body === '首轮完成');
});

test('导入会话的未知档位需要明确设置，恢复后的原生档位可直接查询和切换', async t => {
  const h = await setup(t);
  const nativeId = randomUUID();
  const record = join(h.project.cwd, '.maestro-fixture-codex-' + nativeId + '.json');
  writeFileSync(record, JSON.stringify({id:nativeId, name:'终端', cwd:h.project.cwd, turns:[], serviceTier:'priority'}));
  const {id} = await h.w.openHistory({projectId:h.id, nativeId, agent:'codex'});
  for (const text of ['/fast status','/fast']) {
    await h.w.send({id, text, confirmed:true});
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('/fast on 或 /fast off'));
  }
  await h.w.send({id, text:'check tier priority', confirmed:true});
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '续聊完成');
  await h.w.send({id, text:'/fast status', confirmed:true});
  await h.matches(id, (s,ms) => s.state === 'idle' && ms.at(-1)?.body === '快速模式已开启。');
  await h.w.send({id, text:'/fast', confirmed:true});
  await h.matches(id, (s,ms) => s.state === 'idle' && ms.at(-1)?.body.startsWith('快速模式已关闭'));
  await h.w.send({id, text:'check tier default', confirmed:true});
  await h.matches(id, (s,ms) => s.state === 'idle' && ms.at(-1)?.body === '续聊完成');
});

test('快速模式查询超时后原生轮次仍可接收审批并完成回复', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id, agent:'codex'});
  await h.w.send({id, text:'审批'});
  const waiting = await h.matches(id, s => s.state === 'waiting' && s.requests.length > 0 && s);
  writeFileSync(join(h.project.cwd, '.delay-live-model-list'), '');
  await assert.rejects(h.w.send({id, text:'/fast status', steerTurn:waiting.turn}), /model\/list 超时/);
  writeFileSync(join(h.project.cwd, '.release-model-list'), '');
  await until(() => existsSync(join(h.project.cwd, '.late-model-reply')));
  await h.w.answer({id, key:waiting.requests[0].key, answer:'yes'});
  await h.matches(id, (s,ms) => s.state === 'idle' && s.outcome === 'completed' && ms.some(m => m.body === '首轮完成'));
});

test('Antigravity 目标通过 ACP 执行，状态命令不发给模型，暂停后可在同一原生会话恢复', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id, agent:'agy'});
  const file = join(h.project.cwd, '.agy-goal-prompts');
  const prompts = () => readFileSync(file,'utf8').trim().split('\n').map(line => JSON.parse(line) as {nativeId:string; text:string});
  const send = (text: string) => h.w.send({id, text});
  const last = () => h.w.store.history(id).messages.at(-1)?.body;
  writeFileSync(join(h.project.cwd, '.goal-available'), '');
  await send('/goal');
  assert.match(last()!, /没有 Maestro 保存的/);
  assert.equal(h.w.store.session(id).nativeId,null);
  assert.throws(() => h.w.send({id,text:'/goal 新目标',images:[png]}), /移除图片/);
  await send('/goal 等待用户');
  await until(() => existsSync(file));
  const run = await h.matches(id, s => s.nativeId && s.state === 'running' && s);
  await h.w.send({id,text:'/goal status',steerTurn:run.turn});
  assert.match(last()!, /执行中 · 等待用户/);
  await assert.rejects(send('/goal 替换目标'), /已有目标/);
  await h.w.enqueue({id,text:'排队文字',expectedTurn:run.turn});
  await h.w.send({id,text:'/goal pause',steerTurn:run.turn});
  const paused = await h.matches(id, s => s.state === 'idle' && s.queuePaused && s);
  assert.equal(paused.outcome, 'interrupted');
  await h.w.withdraw(id,paused.queue![0].id);
  await h.detach(); await h.stopService(); await h.start(); h.attach();
  await send('/goal');
  assert.match(last()!, /已暂停 · 等待用户/);
  await send('/goal edit 确认检查通过');
  assert.match(last()!, /已暂停 · 确认检查通过/);
  await send('/goal resume');
  await h.matches(id,(s,ms) => s.state === 'idle' && ms.at(-1)?.body === 'Antigravity 目标轮次已完成。');
  await send('/goal status');
  assert.match(last()!, /已完成 · 确认检查通过/);
  assert.deepEqual(prompts(), ['/goal 等待用户','/goal 确认检查通过'].map(text => ({nativeId:run.nativeId,text})));
  await send('等待');
  const other = await h.matches(id,s => s.state === 'running' && s);
  await h.w.send({id,text:'/goal clear',steerTurn:other.turn});
  assert.equal(h.w.index().sessions[0].state,'running');
  assert.equal(last(),'目标已清除。');
  await h.w.stop(id,other.turn);
  await h.matches(id,s => s.state === 'idle');
  await send('/goal 等待清除');
  await until(() => prompts().length === 3);
  await send('/goal clear');
  await h.matches(id,(s,ms) => s.state === 'idle' && ms.at(-1)?.body === '目标已清除。');
  await send('/goal resume');
  assert.match(last()!, /没有 Maestro 保存的/);
  assert.equal(prompts().length,3);
});

test('Antigravity 未声明目标能力时拒绝创建，仍可继续普通会话', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id, agent:'agy'});
  await h.w.send({id,text:'/goal 检查'});
  await h.matches(id,(s,ms) => s.state === 'idle' && ms.at(-1)?.body.includes('未声明原生 /goal'));
  assert.equal(existsSync(join(h.project.cwd,'.agy-goal-prompts')), false);
  assert.equal(h.w.store.session(id).nativeId,null);
  await h.w.send({id,text:'/goal status'});
  assert.match(h.w.store.history(id).messages.at(-1)!.body,/没有 Maestro 保存的/);
  await h.w.send({id,text:'继续聊天'});
  await h.matches(id,(s,ms) => s.state === 'idle' && ms.some(m => m.body === '首轮完成'));
});

test('服务重启后的 Antigravity 目标等待核对，恢复操作不会自动重发', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id, agent:'agy'});
  writeFileSync(join(h.project.cwd,'.goal-available'), '');
  await h.w.send({id,text:'/goal 等待核对'});
  const prompts = join(h.project.cwd,'.agy-goal-prompts');
  await until(() => existsSync(prompts));
  await h.stopService(); await h.start();
  const lost = await h.matches(id,s => s.state === 'unknown' && s);
  await h.w.send({id,text:'/goal status'});
  assert.match(h.w.store.history(id).messages.at(-1)!.body, /执行情况待核对/);
  await assert.rejects(h.w.send({id,text:'/goal resume'}),/先核对/);
  await h.w.acknowledge(id,lost.turn!);
  await h.w.send({id,text:'/goal status'});
  assert.match(h.w.store.history(id).messages.at(-1)!.body, /已暂停/);
  assert.equal(readFileSync(prompts,'utf8').trim().split('\n').length,1);
});

test('Antigravity 目标达到上限或被拒绝时保留目标并暂停队列', async t => {
  const h = await setup(t);
  writeFileSync(join(h.project.cwd,'.goal-available'), '');
  for (const reason of ['max_tokens','max_turn_requests','refusal']) {
    const id = h.w.createSession({projectId:h.id, agent:'agy'});
    await h.w.send({id,text:'/goal ' + reason});
    const active = await h.matches(id,s => s.state === 'running' && s);
    await h.w.enqueue({id,text:'后续检查',expectedTurn:active.turn});
    writeFileSync(join(h.project.cwd,'.stop-' + reason), '');
    const paused = await h.matches(id,(s,ms) => s.state === 'idle' && ms.some(m => m.body.includes('（' + reason + '）')) && s);
    assert.equal(paused.outcome,'failed');
    assert.equal(paused.queuePaused,true);
    assert.equal(paused.queueReason, reason === 'refusal' ? 'blocked' : 'usageLimited');
    assert.deepEqual(paused.queue?.map(q=>q.text),['后续检查']);
    await h.w.send({id,text:'/goal status'});
    assert.match(h.w.store.history(id).messages.at(-1)!.body,/目标已暂停/);
    await h.w.send({id,text:'/goal resume'});
    await h.matches(id,(s,ms)=>s.state==='idle' && s.queuePaused && s.queue?.length===1 && ms.at(-1)?.body.includes('（' + reason + '）'));
    await h.w.send({id,text:'/goal edit 正常执行'});
    await h.w.send({id,text:'/goal resume'});
    await h.matches(id,(s,ms)=>s.state==='idle' && !s.queue?.length && ms.at(-1)?.body==='续聊完成');
    assert.equal(h.w.store.history(id).messages.filter(m=>m.kind==='user' && m.body==='后续检查').length,1);
  }
});

test('项目任务启动的 Antigravity 目标可在运行会话中查询和暂停', async t => {
  const h = await setup(t);
  const routine = {id:randomUUID(), agent:'agy' as const, prompt:'/goal 等待工作', minutes:0, name:'目标任务'};
  writeFileSync(join(h.project.cwd,'.goal-available'), '');
  await h.w.routineSave(h.id,routine);
  const remote = await h.w.routineRun(h.id,routine.id,randomUUID());
  const {id} = await h.w.viewHostSession(h.project.target,remote);
  await until(() => existsSync(join(h.project.cwd,'.agy-goal-prompts')));
  const running = await h.matches(id,s => s.state === 'running' && s);
  await h.w.send({id,text:'/goal status',steerTurn:running.turn});
  assert.match(h.w.store.history(id).messages.at(-1)!.body,/目标执行中 · 等待工作/);
  await h.w.send({id,text:'/goal pause',steerTurn:running.turn});
  await h.matches(id,(s,ms) => s.state === 'idle' && s.outcome === 'interrupted' && ms.at(-1)?.body.includes('目标已暂停'));
});

test('Codex 多轮目标的回答核对原生轮次，断线后按目标状态恢复并去重文件变更', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id, agent:'codex'});
  await h.w.send({id,text:'/goal 核对多轮目标'});
  const running = await h.matches(id,(s,ms) => s.nativeTurn && ms.some(m => m.fileChanges?.some(f=>f.path==='second.txt')) && s);
  const question = h.w.store.history(id).messages.find(m => m.questions?.length)!;
  assert.ok(question.originNativeTurn);
  assert.notEqual(question.originNativeTurn,running.nativeTurn);
  assert.equal(question.originTurn,running.turn);
  await assert.rejects(h.w.send({id,text:'旧轮次回答',steerTurn:running.turn,expectedNativeTurn:question.originNativeTurn}), /原生轮次已变化/);
  assert.equal(existsSync(join(h.project.cwd,'.maestro-fixture-steers')),false);
  await h.w.send({id,text:'确认发到当前轮次',steerTurn:running.turn,expectedNativeTurn:running.nativeTurn});
  const sent = JSON.parse(readFileSync(join(h.project.cwd,'.maestro-fixture-steers'),'utf8').trim());
  assert.equal(sent.expectedTurnId,running.nativeTurn);
  const before = h.w.store.history(id).messages.filter(m=>m.fileChanges?.length);
  await h.w.enqueue({id, text:'队列一', expectedTurn:running.turn});
  await h.w.enqueue({id, text:'队列二', expectedTurn:running.turn});
  writeFileSync(join(h.project.cwd,'.disconnect-goal'), '');
  const recovered = await h.matches(id,(s,ms) => ms.at(-1)?.body.includes('/goal resume') && s);
  assert.equal(recovered.state,'idle');
  assert.equal(recovered.outcome,'goalNeedsResume');
  assert.equal(recovered.queuePaused,true);
  const records = h.w.store.history(id).messages.filter(m=>m.fileChanges?.length);
  assert.deepEqual(records.map(m=>m.id),before.map(m=>m.id));
  assert.deepEqual(turnReports(records).map(([,g])=>g.files.map(f=>f.path)),[['second.txt'],['first.txt']]);
  await h.w.send({id,text:'/goal status'});
  await h.matches(id,(s,ms)=>s.state==='idle' && s.outcome === 'goalNeedsResume' && ms.at(-1)?.body.includes('目标执行中'));
  await h.detach(); await h.stopService(); await h.start(); h.attach();
  await h.w.send({id,text:'/goal'});
  const pending = await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标执行中') && s);
  assert.equal(pending.outcome,'goalNeedsResume');
  assert.equal(pending.queuePaused,true);
  assert.deepEqual(pending.queue?.map(q=>q.text),['队列一','队列二']);
  assert.equal(existsSync(join(h.project.cwd,'.resumed-active-goal')),false);
  await assert.rejects(h.w.send({id,text:'插队'}), /排队/);
  await assert.rejects(h.w.resumeQueue(id,false), /goal pause/);
  await h.w.send({id,text:'/goal pause'});
  await h.matches(id,(s,ms)=>s.state==='idle' && s.outcome==='interrupted' && s.queue?.length===2 && ms.at(-1)?.body.includes('目标已暂停'));
  await h.w.send({id,text:'/goal edit 继续完成'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已暂停 · 继续完成'));
  await h.w.send({id,text:'/goal resume'});
  await h.matches(id,(s,ms)=>s.state==='idle' && !s.queue?.length && ms.at(-1)?.body==='续聊完成');
  assert.deepEqual(h.w.store.history(id).messages.filter(m=>m.kind==='user' && m.body.startsWith('队列')).map(m=>m.body), ['队列一','队列二']);
});

test('Codex 预算用尽后保留队列，清除目标及空目标恢复均不放行消息', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 预算检查'});
  const turn = await h.matches(id,s=>s.state==='running' && s.turn);
  await h.w.enqueue({id,text:'预算后发送',expectedTurn:turn});
  writeFileSync(join(h.project.cwd,'.reach-budget'),'');
  const paused = await h.matches(id,(s,ms)=>s.state==='idle' && s.outcome==='interrupted' && s.queuePaused && s.queue?.length===1 && ms.at(-1)?.body.includes('已达目标预算') && s);
  assert.equal(paused.queueReason,'budgetLimited');
  for (const [text, expected] of [['/goal status','已达目标预算'],['/goal resume','原生目标预算'],['/goal clear','目标已清除'],['/goal resume','此会话没有目标']]) {
    await h.w.send({id,text});
    await h.matches(id,(s,ms)=>s.state==='idle' && s.queuePaused && s.queue?.length===1 && ms.at(-1)?.body.includes(expected));
  }
  assert.equal(h.w.store.history(id).messages.some(m=>m.body==='预算后发送'),false);
  await h.w.resumeQueue(id,false);
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body==='续聊完成');
});

for (const paginated of [false, true]) {
  test('Codex 在轮次交界断线后补回最终回复，历史分页=' + paginated, async t => {
    const h = await setup(t);
    const id = h.w.createSession({projectId:h.id,agent:'codex'});
    if (paginated) writeFileSync(join(h.project.cwd,'.paginated-goals'),'');
    await h.w.send({id,text:'普通消息'});
    await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body==='首轮完成');
    await h.w.send({id,text:'/goal 轮次交界'});
    const recovered = await h.matches(id,(s,ms)=>s.state==='idle' && s.outcome==='completed' && ms.at(-1)?.body.includes('原生目标确认完成') && s);
    const messages = h.w.store.history(id).messages;
    assert.deepEqual(messages.filter(m=>m.kind==='assistant').map(m=>m.body),['首轮完成','目标步骤 1','历史中的最终回复']);
    assert.deepEqual(turnReports(messages.filter(m=>m.originTurn===recovered.turn)).map(([,g])=>g.files.map(f=>f.path)),[['second.txt'],['first.txt']]);
  });
}

test('Codex 在首个轮次通知前断线，只补回本次目标的历史', async t => {
  const h = await setup(t);
  writeFileSync(join(h.project.cwd,'.paginated-goals'),'');
  for (const existing of [false,true]) {
    const id = h.w.createSession({projectId:h.id,agent:'codex'});
    if (existing) {
      await h.w.send({id,text:'准备已有会话'});
      await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body==='首轮完成');
    }
    await h.w.send({id,text:'/goal 开始事件前断开'});
    await h.matches(id,(s,ms)=>s.state==='idle' && s.outcome==='completed' && ms.at(-1)?.body.includes('原生目标确认完成'));
    const replies = h.w.store.history(id).messages.filter(m=>m.kind==='assistant').map(m=>m.body);
    assert.deepEqual(replies,existing ? ['首轮完成','离线完成的第一轮'] : ['离线完成的第一轮']);
  }
});

test('历史缺少上次同步的位置时，Codex 目标保留待核对状态', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 位置已过期'});
  await h.matches(id,(s,ms)=>s.state==='unknown' && s.queuePaused && ms.at(-1)?.body.includes('无法定位'));
  assert.equal(h.w.store.history(id).messages.some(m=>m.body==='历史中的最终回复'),false);
});

test('Codex 创建目标时收到旧的清除通知，会等待新目标完成', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 原目标'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已完成 · 原目标'));
  await h.w.send({id,text:'/goal clear'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body==='目标已清除。');
  await h.w.send({id,text:'/goal 清除后启动'});
  const done = await h.matches(id,(s,ms)=>s.state==='idle' && s.outcome==='completed' && ms.at(-1)?.body.includes('目标已完成 · 清除后启动') && s);
  assert.deepEqual(h.w.store.history(id).messages.filter(m=>m.originTurn===done.turn && m.kind==='assistant').map(m=>m.body),['目标步骤 1','目标步骤 2']);
});

test('项目任务手动和定时触发均复用待恢复的目标，清除后可以再次运行', async t => {
  const h = await setup(t);
  const task = {id:randomUUID(), name:'定时目标', prompt:'/goal 核对多轮目标', agent:'codex' as const, minutes:1};
  const { DatabaseSync } = await import('node:sqlite');
  const journal = new DatabaseSync(join(h.project.cwd,'..','sessions.db'));
  t.after(() => journal.close());
  await h.w.routineSave(h.id,task);
  const remote = await h.w.routineRun(h.id,task.id,randomUUID());
  const { id } = await h.w.viewHostSession(h.project.target,remote);
  writeFileSync(join(h.project.cwd,'.disconnect-goal'),'');
  const pending = await h.matches(id,s=>s.state==='idle' && s.outcome==='goalNeedsResume' && s);
  assert.equal(pending.queue?.length ?? 0,0);
  assert.equal(await h.w.routineRun(h.id,task.id,randomUUID()),remote);
  const due = Date.now()-50;
  journal.prepare('UPDATE routines SET next=? WHERE id=?').run(due,task.id);
  await until(async () => (await h.w.routineList(h.id))[0].next > due);
  assert.deepEqual((await h.w.routineHistory(h.id,task.id)).map(r=>r.id),[remote]);
  await h.w.send({id,text:'/goal clear'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body==='目标已清除。');
  assert.notEqual(await h.w.routineRun(h.id,task.id,randomUUID()),remote);
});

test('恢复线程前由另一客户端完成目标时，恢复命令结束并放行队列', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 核对多轮目标'});
  const turn = await h.matches(id,(s,ms)=>s.nativeTurn && ms.some(m=>m.body==='目标步骤 2') && s.turn);
  await h.w.enqueue({id,text:'取回',expectedTurn:turn});
  writeFileSync(join(h.project.cwd,'.disconnect-goal'),'');
  await h.matches(id,s=>s.state==='idle' && s.outcome==='goalNeedsResume' && s.queue?.length===1);
  writeFileSync(join(h.project.cwd,'.complete-before-resume'),'');
  await h.w.send({id,text:'/goal resume'});
  await h.matches(id,(s,ms)=>s.state==='idle' && !s.queue?.length && ms.some(m=>m.body.includes('目标已完成')) && ms.some(m=>m.kind==='user' && m.body==='取回'));
  const messages = h.w.store.history(id).messages;
  const final = messages.findIndex(m=>m.body==='另一客户端的最终回复');
  assert.ok(final >= 0 && final < messages.findIndex(m=>m.kind==='user' && m.body==='取回'));
  assert.equal(messages.filter(m=>m.body==='目标步骤 2').length,1);
  assert.equal(messages.filter(m=>m.fileChanges?.some(f=>f.path==='external.txt')).length,1);
  assert.equal(existsSync(join(h.project.cwd,'.resumed-active-goal')),false);
});

test('查询已完成的目标保留随后失败的轮次及其待处理提醒', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 检查'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已完成'));
  await h.w.send({id,text:'路由重试'});
  const failed = await h.matches(id,s=>s.state==='idle' && s.outcome==='failed' && s);
  const alerts = () => h.w.index().inbox.filter(item=>item.sessionId===id);
  const before = alerts();
  assert.equal(before.length,1);
  for (const text of ['/goal status','/goal']) {
    await h.w.send({id,text});
    const after = await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已完成') && s);
    assert.equal(after.outcome,failed.outcome);
    assert.equal(after.turn,failed.turn);
    assert.equal(after.queuePaused,failed.queuePaused);
    assert.deepEqual(alerts(),before);
  }
});

test('状态查询重试只记录一次，重置上下文后丢弃旧查询结果', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 检查'});
  const turn = await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已完成') && s.turn);
  const rpc = h.connect();
  t.after(()=>rpc.close());
  const command = {id,agent:'codex',project:h.project,turn,operation:randomUUID(),message:{text:'/goal status'}};
  await Promise.all([rpc.request('send',command),rpc.request('send',command)]);
  await h.w.update(id);
  assert.equal(h.w.store.history(id).messages.filter(m=>m.kind==='user' && m.body==='/goal status').length,1);
  const before = h.w.store.history(id).messages;
  writeFileSync(join(h.project.cwd,'.delay-goal-status'),'');
  const pending = assert.rejects(rpc.request('send',{...command,operation:randomUUID()}), /轮次已变化/);
  await until(()=>existsSync(join(h.project.cwd,'.reading-goal-status')));
  try {
    await h.w.send({id,text:'/clear'});
  } finally {
    writeFileSync(join(h.project.cwd,'.release-goal-status'),'');
  }
  await pending;
  await h.w.update(id);
  assert.deepEqual(h.w.store.history(id).messages.slice(0, -1),before);
  assert.deepEqual(h.w.store.history(id,0,'current').messages,[]);
});

test('首次核对前已从其他客户端完成的目标只回放历史，恢复不启动原生轮次', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 核对多轮目标'});
  const running = await h.matches(id,(s,ms)=>s.nativeTurn && ms.some(m=>m.body==='目标步骤 2') && s);
  await h.w.enqueue({id,text:'排队收尾',expectedTurn:running.turn});
  writeFileSync(join(h.project.cwd,'.disconnect-goal'),'');
  await h.matches(id,s=>s.state==='idle' && s.outcome==='goalNeedsResume');
  await h.detach(); await h.stopService();
  const { DatabaseSync } = await import('node:sqlite');
  const journal = new DatabaseSync(join(h.project.cwd,'..','sessions.db'));
  try {
    journal.prepare("UPDATE sessions SET meta=json_set(json_remove(meta,'$.goalCheckpoint'),'$.turn',?,'$.nativeTurn','','$.goalAction','status') WHERE id=?").run(randomUUID(),id);
  } finally { journal.close(); }
  await h.start(); h.attach(); await h.w.update(id);
  const file = join(h.project.cwd,'.maestro-fixture-codex-' + running.nativeId + '.json');
  const native = JSON.parse(readFileSync(file,'utf8'));
  native.goal.status = 'complete';
  native.turns.push({ id:'external-final',status:'completed',items:[{id:'goal-answer',type:'agentMessage',text:'外部已完成'}] });
  writeFileSync(file,JSON.stringify(native));
  await h.w.send({id,text:'/goal resume'});
  await h.matches(id,s=>s.state==='idle');
  const records = JSON.parse(readFileSync(file,'utf8'));
  assert.equal(records.goal.status,'complete');
  await h.matches(id,(s,ms)=>s.state==='idle' && !s.queue?.length && ms.some(m=>m.body==='外部已完成') && ms.at(-1)?.body==='续聊完成');
  assert.equal(JSON.parse(readFileSync(file,'utf8')).turns.length,native.turns.length+1);
});

test('活动目标的结果读取失败时，核对目标后才能执行其他工作', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 状态读取失败'});
  const checked = await h.matches(id,(s,ms)=>s.state==='idle' && ms.some(m=>m.body.includes('temporary goal read error')) && s);
  assert.equal(checked.outcome,'goalNeedsResume');
  assert.equal(checked.queuePaused,true);
  await assert.rejects(h.w.send({id,text:'普通请求'}),/goal resume/);
  assert.equal(existsSync(join(h.project.cwd,'.resumed-active-goal')),false);
});

test('慢速目标查询在客户端截止前返回，共用开发机连接仍然可用', async t => {
  const h = await setup(t);
  const ids = [0,1].map(()=>h.w.createSession({projectId:h.id,agent:'codex'}));
  for (const id of ids) {
    await h.w.send({id,text:'准备'});
    await h.matches(id,s=>s.state==='idle' && s.nativeId);
  }
  const {rpc} = await h.w.remote(h.project);
  writeFileSync(join(h.project.cwd,'.delay-goal-status'),'');
  const started = Date.now();
  await Promise.all(ids.map(id=>h.w.send({id,text:'/goal status'})));
  assert.ok(Date.now()-started<40000);
  assert.ok(!rpc.error);
  assert.equal((await h.w.remote(h.project)).rpc,rpc);
  for (const id of ids) assert.match(h.w.store.history(id).messages.at(-1)!.body,/查询目标状态超时/);
  assert.ok(await rpc.request('hello',{}));
});

test('客户端提前超时时，另一会话在同一连接上仍能收到回执', async t => {
  const h = await setup(t);
  const ids = [0,1].map(()=>h.w.createSession({projectId:h.id,agent:'codex'}));
  for (const id of ids) {
    await h.w.send({id,text:'准备'});
    await h.matches(id,s=>s.state==='idle' && s.nativeId);
  }
  const {rpc} = await h.w.remote(h.project);
  const request = rpc.request.bind(rpc);
  rpc.request = (method,p,timeout,onTimeout) => request(method,p,method==='send' ? 150 : timeout,onTimeout);
  const otherTurn = h.w.index().sessions.find(s=>s.id===ids[1])!.turn;
  writeFileSync(join(h.project.cwd,'.delay-goal-status'),'');
  const other = request('send',{id:ids[1],agent:'codex',project:h.project,operation:randomUUID(),turn:otherTurn,message:{text:'/goal status'}});
  const received = assert.doesNotReject(other);
  await until(()=>existsSync(join(h.project.cwd,'.reading-goal-status')));
  try {
    await h.w.send({id:ids[0],text:'/goal status'});
    assert.match(h.w.index().sessions.find(s=>s.id===ids[0])!.offline,/send 超时/);
    assert.ok(!rpc.error);
  } finally {
    rpc.request = request;
    writeFileSync(join(h.project.cwd,'.release-goal-status'),'');
  }
  await received;
  await h.matches(ids[0],(s,ms)=>!s.offline && ms.at(-1)?.body==='此会话没有目标。');
  assert.equal((await h.w.remote(h.project)).rpc,rpc);
});

test('恢复期间再次断线仍保留原同步位置和队列', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  writeFileSync(join(h.project.cwd,'.paginated-goals'),'');
  await h.w.send({id,text:'/goal 核对多轮目标'});
  const turn = await h.matches(id,(s,ms)=>s.nativeTurn && ms.some(m=>m.body==='目标步骤 2') && s.turn);
  await h.w.enqueue({id,text:'最终收尾',expectedTurn:turn});
  writeFileSync(join(h.project.cwd,'.disconnect-goal'),'');
  await h.matches(id,s=>s.state==='idle' && s.outcome==='goalNeedsResume');
  await h.w.send({id,text:'/goal resume'});
  await h.matches(id,(s,ms)=>s.state==='idle' && s.outcome==='goalNeedsResume' && s.queue?.length===1 && ms.filter(m=>m.body==='目标步骤 2').length===2);
  await h.detach(); await h.stopService(); await h.start(); h.attach();
  writeFileSync(join(h.project.cwd,'.complete-before-resume'),'');
  await h.w.send({id,text:'/goal resume'});
  await h.matches(id,(s,ms)=>s.state==='idle' && !s.queue?.length && ms.at(-1)?.body==='续聊完成');
  const ms = h.w.store.history(id).messages;
  assert.equal(ms.filter(m=>m.body==='目标步骤 1').length,2);
  assert.equal(ms.filter(m=>m.body==='目标步骤 2').length,2);
  assert.equal(ms.filter(m=>m.body==='另一客户端的最终回复').length,1);
  assert.equal(ms.filter(m=>m.body==='最终收尾').length,1);
  assert.equal(turnReports(ms).length,5);
});

test('连续核对失败时，手动核对也不会放行未确认的原生目标', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  writeFileSync(join(h.project.cwd,'.hold-goal-reads'),'');
  await h.w.send({id,text:'/goal 状态读取失败'});
  const unknown = await h.matches(id,s=>s.state==='unknown' && s.queuePaused && s);
  await h.w.acknowledge(id,unknown.turn!);
  await assert.rejects(h.w.send({id,text:'普通请求',confirmed:true}), /goal resume/);
  await assert.rejects(h.w.resumeQueue(id,true), /goal pause/);
  assert.equal(existsSync(join(h.project.cwd,'.resumed-active-goal')),false);
});

for (const action of ['resume','pause']) {
  test('首次创建失去回执和核对连接后用原生 ID 执行 ' + action, async t => {
    const h = await setup(t);
    const id = h.w.createSession({projectId:h.id,agent:'codex'});
    if (action==='pause') writeFileSync(join(h.project.cwd,'.read-candidate-metadata'),'');
    await h.w.send({id,text:'/goal 创建回执中断'});
    const unknown = await h.matches(id,s=>s.state==='unknown' && s);
    const original = readFileSync(join(h.project.cwd,'.lost-create-ack'),'utf8');
    await h.detach(); await h.stopService();
    if (action==='pause') {
      const {DatabaseSync} = await import('node:sqlite');
      const journal = new DatabaseSync(join(h.project.cwd,'..','sessions.db'));
      try { journal.prepare("UPDATE sessions SET meta=json_remove(meta,'$.goalNeedsResume') WHERE id=?").run(id); }
      finally { journal.close(); }
    }
    await h.start(); h.attach();
    await h.w.acknowledge(id,unknown.turn!);
    await assert.rejects(h.w.send({id,text:'不应创建新会话'}),/goal resume/);
    await assert.rejects(h.w.send({id,text:'/clear'}),/先核对原生目标/);
    writeFileSync(join(h.project.cwd,'.allow-create-read'),'');
    await h.w.send({id,text:'/goal status'});
    assert.match(h.w.store.history(id).messages.at(-1)!.body,/目标执行中 · 创建回执中断/);
    await h.w.send({id,text:'/goal ' + action});
    const result = await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes(action==='resume'?'目标已完成':'目标已暂停') && s);
    assert.equal(result.nativeId,original);
    await h.w.send({id,text:'继续聊天'});
    await h.matches(id,(s,ms)=>s.state==='idle' && s.nativeId===original && ms.at(-1)?.body==='续聊完成');
    assert.equal(readdirSync(h.project.cwd).filter(name=>name.startsWith('.maestro-fixture-codex-')).length,1);
    if (action==='pause') {
      const file=join(h.project.cwd,'.maestro-fixture-codex-'+original+'.json');
      const native=JSON.parse(readFileSync(file,'utf8'));
      native.goal.status='complete';
      native.turns.push({id:'external-after-chat',status:'completed',items:[{type:'agentMessage',id:'ai',text:'外部后续结果'}]});
      writeFileSync(file,JSON.stringify(native));
      await h.w.send({id,text:'/goal resume'});
      await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已完成'));
      const messages=h.w.store.history(id).messages;
      assert.equal(messages.filter(m=>m.body==='外部后续结果').length,1);
      assert.equal(messages.filter(m=>m.body==='续聊完成').length,1);
    }
  });
}

for (const timing of ['查询前','恢复线程时']) test('断线后暂停并重启服务，'+timing+'在外部完成的回复和文件先于队列写入', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 核对多轮目标'});
  const running = await h.matches(id,(s,ms)=>s.nativeTurn && ms.some(m=>m.body==='目标步骤 2') && s);
  await h.w.enqueue({id,text:'排队收尾',expectedTurn:running.turn});
  writeFileSync(join(h.project.cwd,'.disconnect-goal'),'');
  await h.matches(id,s=>s.state==='idle' && s.outcome==='goalNeedsResume');
  await h.w.send({id,text:'/goal pause'});
  await h.matches(id,(s,ms)=>s.state==='idle' && s.queuePaused && ms.at(-1)?.body.includes('目标已暂停'));
  const file = join(h.project.cwd,'.maestro-fixture-codex-'+running.nativeId+'.json');
  const native = JSON.parse(readFileSync(file,'utf8'));
  const previousTurns = native.turns.length;
  if (timing==='查询前') {
    native.goal.status='complete';
    native.turns.push({id:'external-final',status:'completed',items:[
      {type:'agentMessage',id:'goal-answer',text:'暂停后的最终回复'},
      {type:'fileChange',id:'patch',status:'completed',changes:[{path:'external.txt',diff:'@@ -0,0 +1 @@\n+done'}]},
    ]});
    writeFileSync(file,JSON.stringify(native));
  } else writeFileSync(join(h.project.cwd,'.complete-before-resume'),'');
  await h.detach(); await h.stopService(); await h.start(); h.attach();
  await h.w.send({id,text:'/goal resume'});
  await h.matches(id,(s,ms)=>s.state==='idle' && !s.queue?.length && ms.at(-1)?.body==='续聊完成');
  const messages=h.w.store.history(id).messages;
  const queued=messages.findIndex(m=>m.body==='排队收尾');
  for (const body of [timing==='查询前'?'暂停后的最终回复':'另一客户端的最终回复','目标步骤 2']) {
    const hits=messages.filter(m=>m.body===body);
    assert.equal(hits.length,1);
    assert.ok(messages.indexOf(hits[0])<queued);
  }
  assert.equal(JSON.parse(readFileSync(file,'utf8')).turns.length,previousTurns+2);
  assert.deepEqual(turnReports(messages).map(([,g])=>g.files.map(f=>f.path)),[['external.txt'],['second.txt'],['first.txt']]);
});

async function blockedCodexGoal(t: TestContext) {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const send = (text: string) => h.w.send({ id, text });
  await send('准备');
  const nativeId = await h.matches(id, s => s.state === 'idle' && s.nativeId);
  const file = join(h.project.cwd, '.maestro-fixture-codex-' + nativeId + '.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const original = read();
  original.goal = { objective: '检查服务\n记录结果', status: 'blocked', createdAt: 100, tokensUsed: 272588, tokenBudget: 300000 };
  writeFileSync(file, JSON.stringify(original));
  return { h, id, send, read, file, original };
}

test('Codex 受阻目标可取消编辑，保存多行修改后先暂停，恢复时才执行', async t => {
  const { h, id, send, read, original } = await blockedCodexGoal(t);
  await send('/goal status');
  const status = h.w.store.history(id).messages.at(-1)!.body;
  assert.match(status, /目标受阻/);
  assert.match(status, /\/goal resume/);
  assert.match(status, /\/goal edit/);
  await send('/goal edit');
  const editor = await h.matches(id, s => s.requests.find(q => q.freeText));
  assert.equal(editor.details, original.goal.objective);
  assert.ok(editor.goalEdit);
  await h.w.answer({ id, key: editor.key, answer: '' });
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('已取消修改'));
  assert.deepEqual(read(), original);

  const objective = '检查服务\n记录日志并重新验证';
  await send('/goal edit');
  const retry = await h.matches(id, s => s.requests.find(q => q.freeText));
  await h.w.answer({ id, key: retry.key, answer: objective });
  const note = await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body);
  assert.ok(note.includes('目标已暂停 · ' + objective));
  assert.match(note, /\/goal resume/);
  assert.deepEqual(read().goal, { ...original.goal, status: 'paused', objective });
  assert.deepEqual(read().turns, original.turns);
  await send('/goal resume');
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('目标已完成 · ' + objective));
  assert.equal(read().turns.length, original.turns.length + 2);
});

test('Codex 受阻时提交新任务，确认后才替换目标，保留用量和队列', async t => {
  const { h, id, send, read, original } = await blockedCodexGoal(t);
  const objective = '按计划执行测试\n记录每一步的结果';
  for (const answer of ['cancel', 'apply']) {
    await send('/goal ' + objective);
    const waiting = await h.matches(id, s => s.state === 'waiting' && s.requests.length > 0 && s);
    const request = waiting.requests[0];
    assert.ok(request.details?.includes(original.goal.objective) && request.details.includes(objective));
    assert.deepEqual(read(), original);
    if (answer === 'apply') await h.w.enqueue({ id, text: '等待目标完成', expectedTurn: waiting.turn });
    await h.w.answer({ id, key: request.key, answer });
    const state = await h.matches(id, s => s.state === 'idle' && s);
    if (answer === 'cancel') {
      assert.deepEqual(read(), original);
      assert.match(h.w.store.history(id).messages.at(-1)!.body, /已取消替换/);
    } else {
      assert.ok(state.queuePaused && state.queue?.length === 1);
      assert.equal(state.queueReason, 'paused');
      assert.deepEqual(read().goal, { ...original.goal, status: 'paused', objective });
      assert.deepEqual(read().turns, original.turns);
    }
  }
  await send('/goal resume');
  await h.matches(id, (s, ms) => s.state === 'idle' && !s.queue?.length && ms.at(-1)?.body === '续聊完成');
  assert.equal(read().goal.status, 'complete');
  assert.equal(read().goal.objective, objective);
});

test('Codex 替换目标后重发相同文字，保持暂停或确认继续原目标', async t => {
  const { h, id, send, read, original } = await blockedCodexGoal(t);
  const objective = '按计划执行测试\n记录测试结果';
  await send('/goal ' + objective);
  const replacement = await h.matches(id, s => s.requests[0]);
  await h.w.answer({ id, key: replacement.key, answer: 'apply' });
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('目标已暂停'));
  const paused = read();
  for (const answer of ['cancel', 'resume']) {
    await send('/goal ' + objective);
    const waiting = await h.matches(id, s => (s.state === 'waiting' || s.state === 'idle') && s);
    assert.equal(waiting.state, 'waiting', h.w.store.history(id).messages.at(-1)?.body);
    const question = waiting.requests[0];
    assert.deepEqual(question.options.map(o => o.label), ['保持暂停', '继续执行']);
    assert.ok(question.details?.includes(objective) && question.details.includes('272588 / 300000'));
    assert.deepEqual(read(), paused);
    await h.w.answer({ id, key: question.key, answer });
    const result = await h.matches(id, s => s.state === 'idle' && s);
    if (answer === 'cancel') {
      assert.equal(result.queueReason, 'paused');
      assert.deepEqual(read(), paused);
    } else {
      assert.equal(result.outcome, 'completed');
      assert.deepEqual(read().goal, { ...original.goal, objective, status: 'complete' });
      assert.equal(read().turns.length, original.turns.length + 2);
    }
  }
});

test('Codex 确认继续期间目标被替换时不启动其他任务', async t => {
  const { h, id, send, read, file } = await blockedCodexGoal(t);
  await send('/goal edit 原任务');
  await h.matches(id, s => s.state === 'idle');
  writeFileSync(join(h.project.cwd, '.external-goal-edit'), '');
  await send('/goal 原任务');
  const question = await h.matches(id, s => s.requests[0]);
  const updated = read();
  updated.goal.createdAt++;
  writeFileSync(file, JSON.stringify(updated));
  await h.w.answer({ id, key: question.key, answer: 'resume' });
  const note = await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body);
  assert.match(note, /目标已变化/);
  assert.deepEqual(read(), updated);
});

test('Codex 确认继续后其他客户端已完成目标，只补回最终回复', async t => {
  const { h, id, send, read, original } = await blockedCodexGoal(t);
  await send('/goal edit 原任务');
  await h.matches(id, s => s.state === 'idle');
  await send('/goal 原任务');
  const question = await h.matches(id, s => s.requests[0]);
  writeFileSync(join(h.project.cwd, '.complete-before-resume'), '');
  await h.w.answer({ id, key: question.key, answer: 'resume' });
  const messages = await h.matches(id, (s, ms) => s.state === 'idle' && s.outcome === 'completed' && ms);
  assert.equal(messages.filter(m => m.body === '另一客户端的最终回复').length, 1);
  assert.equal(read().turns.length, original.turns.length + 1);
});

test('Codex 有排队消息时只允许重发已暂停的原目标，继续后按序发送', async t => {
  const { h, id, send, read } = await blockedCodexGoal(t);
  await send('/goal edit 原任务');
  await h.matches(id, s => s.state === 'idle');
  const paused = read();
  await send('/goal 原任务');
  const waiting = await h.matches(id, s => s.state === 'waiting' && s);
  await h.w.enqueue({ id, text: '等目标完成', expectedTurn: waiting.turn });
  await h.w.answer({ id, key: waiting.requests[0].key, answer: 'cancel' });
  await h.matches(id, s => s.state === 'idle' && s.queuePaused && s.queue?.length === 1);
  await send('/goal 插队任务');
  await h.matches(id, (s, ms) => s.state === 'idle' && s.queuePaused && ms.at(-1)?.body.includes('已排队'));
  assert.deepEqual(read(), paused);
  await send('/goal 原任务');
  const retry = await h.matches(id, s => s.requests[0]);
  assert.deepEqual(read(), paused);
  await h.w.answer({ id, key: retry.key, answer: 'resume' });
  await h.matches(id, (s, ms) => s.state === 'idle' && !s.queue?.length && ms.at(-1)?.body === '续聊完成');
  assert.equal(read().goal.status, 'complete');
  assert.deepEqual(h.w.store.history(id).messages.filter(m => m.kind === 'assistant').map(m => m.body),
    ['首轮完成', '目标步骤 1', '目标步骤 2', '续聊完成']);
});

test('Codex 已暂停的目标可再次替换，确认前保留原文，确认后仍暂停', async t => {
  const { h, id, send, read, original } = await blockedCodexGoal(t);
  await send('/goal edit 第一次修改');
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('目标已暂停'));
  const paused = read();
  const objective = '第二次修改\n记录测试结果';
  for (const answer of ['cancel', 'apply']) {
    await send('/goal ' + objective);
    const waiting = await h.matches(id, s => (s.state === 'waiting' || s.state === 'idle') && s);
    assert.equal(waiting.state, 'waiting', h.w.store.history(id).messages.at(-1)?.body);
    const request = waiting.requests[0];
    assert.ok(request.details?.includes(paused.goal.objective) && request.details.includes(objective));
    assert.deepEqual(read(), paused);
    await h.w.answer({ id, key: request.key, answer });
    const state = await h.matches(id, s => s.state === 'idle' && s);
    assert.equal(state.queueReason, 'paused');
    assert.deepEqual(read().goal, { ...paused.goal, objective: answer === 'apply' ? objective : paused.goal.objective });
    assert.deepEqual(read().turns, original.turns);
  }
});

test('Codex 受阻目标在替换确认期间发生变化时再次核对', async t => {
  const { h, id, send, read, file, original } = await blockedCodexGoal(t);
  writeFileSync(join(h.project.cwd, '.external-goal-edit'), '');
  await send('/goal 验证新任务');
  const question = await h.matches(id, s => s.requests[0]);
  const updated = { ...original, goal: { ...original.goal, createdAt: 101, objective: '其他客户端的任务' } };
  writeFileSync(file, JSON.stringify(updated));
  await h.w.answer({ id, key: question.key, answer: 'apply' });
  const confirm = await h.matches(id, s => s.requests.find(q => q.key !== question.key));
  assert.ok(confirm.details?.includes(updated.goal.objective) && confirm.details.includes('验证新任务'));
  await h.w.answer({ id, key: confirm.key, answer: 'cancel' });
  await h.matches(id, s => s.state === 'idle');
  assert.deepEqual(read(), updated);
});

test('Codex 目标完成并续聊后可确认替换，恢复前不执行新任务', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  const send = (text: string) => h.w.send({ id, text });
  await send('/goal 修复测试');
  const nativeId = await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('目标已完成') && s.nativeId);
  await send('核对修改');
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body === '续聊完成');
  const read = () => JSON.parse(readFileSync(join(h.project.cwd, '.maestro-fixture-codex-' + nativeId + '.json'), 'utf8'));
  const original = read();
  const objective = '修复测试\n提交修改并创建合并请求';
  for (const answer of ['cancel', 'apply']) {
    await send('/goal ' + objective);
    const waiting = await h.matches(id, s => (s.state === 'waiting' || s.state === 'idle') && s);
    assert.equal(waiting.state, 'waiting', h.w.store.history(id).messages.at(-1)?.body);
    const request = waiting.requests[0];
    assert.ok(request.goalEdit && request.details?.includes('目标已完成 · 修复测试') && request.details.includes(objective));
    assert.doesNotMatch(request.title, /受阻/);
    assert.deepEqual(read(), original);
    await h.w.answer({ id, key: request.key, answer });
    const note = await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body);
    if (answer === 'cancel') {
      assert.match(note, /已取消替换/);
      assert.deepEqual(read(), original);
    } else {
      assert.ok(note.includes('目标已暂停 · ' + objective) && note.includes('/goal resume'));
      assert.deepEqual(read().goal, { ...original.goal, objective, status: 'paused' });
      assert.deepEqual(read().turns, original.turns);
    }
  }
  await send('/goal resume');
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('目标已完成 · ' + objective));
  assert.equal(read().turns.length, original.turns.length + 2);
});

test('修改已完成的目标后先暂停，显式恢复才执行新任务', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 旧任务'});
  const original = await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已完成') && s.nativeId);
  const read = () => JSON.parse(readFileSync(join(h.project.cwd,'.maestro-fixture-codex-'+original+'.json'),'utf8'));
  const count=read().turns.length;
  for (const [objective,status] of [['旧任务','complete'],['完全不同的新任务','paused']]) {
    await h.w.send({id,text:'/goal edit '+objective});
    await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes(' · '+objective));
    assert.equal(read().goal.status,status);
    assert.equal(read().turns.length,count);
  }
  await h.w.send({id,text:'/goal resume'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已完成 · 完全不同的新任务'));
  assert.equal(read().turns.length,count+2);
  await h.w.send({id,text:'/goal edit 交给另一客户端'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已暂停 · 交给另一客户端'));
  const external=read();
  external.goal.status='complete';
  external.turns.push({id:'external-edited-goal',status:'completed',items:[{type:'agentMessage',id:'goal-answer',text:'其他客户端完成了修改后的任务'}]});
  writeFileSync(join(h.project.cwd,'.maestro-fixture-codex-'+original+'.json'),JSON.stringify(external));
  await h.w.send({id,text:'/goal resume'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已完成 · 交给另一客户端') && ms.some(m=>m.body==='其他客户端完成了修改后的任务'));
  assert.equal(read().turns.length,external.turns.length);
});

for (const reset of [false,true]) {
  test('首次目标的线程确实未保存，核对后可以'+(reset?'重置':'继续聊天'), async t => {
    const h = await setup(t);
    const id = h.w.createSession({projectId:h.id,agent:'codex'});
    await h.w.send({id,text:'/goal 目标请求未送达'});
    const lost = await h.matches(id,s=>s.state==='unknown' && s);
    await h.w.acknowledge(id,lost.turn!);
    if (reset) await h.w.send({id,text:'/clear'});
    await h.w.send({id,text:'重新开始'});
    const resumed = await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body==='首轮完成' && s);
    assert.notEqual(resumed.nativeId,readFileSync(join(h.project.cwd,'.unpersisted-thread'),'utf8'));
  });
}

test('继续队列发现外部目标已激活，队首和队尾均保留并能按序重试', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 可暂停'});
  const running = await h.matches(id,s=>s.nativeTurn && s.state==='running' && s);
  for (const text of ['保留队首','保留队尾']) await h.w.enqueue({id,text,expectedTurn:running.turn});
  await h.w.send({id,text:'/goal pause',steerTurn:running.turn});
  const paused = await h.matches(id,s=>s.state==='idle' && s.queuePaused && s);
  const file=join(h.project.cwd,'.maestro-fixture-codex-'+running.nativeId+'.json');
  const external=JSON.parse(readFileSync(file,'utf8'));
  external.goal.status='active';
  writeFileSync(file,JSON.stringify(external));
  await h.w.resumeQueue(id,false);
  const held = await h.matches(id,(s,ms)=>!['running','connecting','recovering'].includes(s.state) && s.queuePaused && ms.some(m=>m.body.includes('原生任务状态已变化')) && s);
  assert.deepEqual(held.queue,paused.queue);
  assert.equal(h.w.store.history(id).messages.some(m=>m.kind==='user' && m.body==='保留队首'),false);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).turns.length,external.turns.length);
  if (held.state==='unknown') await h.w.acknowledge(id,held.turn!);
  await h.w.send({id,text:'/goal pause'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('目标已暂停'));
  await h.w.resumeQueue(id,false);
  await h.matches(id,(s,ms)=>s.state==='idle' && !s.queue?.length && ms.at(-1)?.body==='续聊完成');
  assert.deepEqual(h.w.store.history(id).messages.filter(m=>m.kind==='user' && m.body.startsWith('保留队')).map(m=>m.body),['保留队首','保留队尾']);
});

test('手动核对并清除目标后，失效的历史位置不会阻止原会话续聊', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 位置已过期'});
  const lost = await h.matches(id,(s,ms)=>s.state==='unknown' && ms.at(-1)?.body.includes('无法定位') && s);
  await h.w.acknowledge(id,lost.turn!);
  await h.w.send({id,text:'/goal clear'});
  const cleared = await h.matches(id,s=>s.state==='idle' && s);
  assert.equal(cleared.nativeId,lost.nativeId);
  await h.w.send({id,text:'继续核对后的会话'});
  await h.matches(id,(s,ms)=>s.state==='idle' && s.nativeId===lost.nativeId && ms.at(-1)?.body==='续聊完成');
  assert.ok(h.w.store.history(id).messages.some(m=>m.kind==='notice' && m.body.includes('已清除') && m.body.includes('未回放')));
});

test('清除目标后原生历史暂时不可读，保留同步位置直到用户可以核对', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  await h.w.send({ id, text: '/goal 位置已过期' });
  const lost = await h.matches(id, (s, ms) => s.state === 'unknown' && ms.at(-1)?.body.includes('无法定位') && s);
  await h.w.acknowledge(id, lost.turn!);
  const marker = join(h.project.cwd, '.history-unavailable');
  writeFileSync(marker, '');
  await h.w.send({ id, text: '/goal clear' });
  const waiting = await h.matches(id, (s, ms) => s.state === 'unknown' && ms.at(-1)?.body.includes('暂时无法读取轮次历史') && s);
  const record = JSON.parse(readFileSync(join(h.project.cwd, '.maestro-fixture-codex-' + lost.nativeId + '.json'), 'utf8'));
  assert.equal(record.goal, undefined);
  assert.ok(waiting.queuePaused);
  assert.ok(!h.w.store.history(id).messages.some(m => m.body.includes('未回放的记录')));
  rmSync(marker);
  await h.w.acknowledge(id, waiting.turn!);
  await h.w.send({ id, text: '/goal clear' });
  await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes('未回放的记录'));
  await h.w.send({ id, text: '恢复可读后继续聊天' });
  await h.matches(id, (s, ms) => s.state === 'idle' && s.nativeId === lost.nativeId && ms.at(-1)?.body === '续聊完成');
});

test('手动核对时仍有临时错误，再次清除时只在确认线程不存在后解除关联', async t => {
  const h = await setup(t);
  const id = h.w.createSession({projectId:h.id,agent:'codex'});
  const offline=join(h.project.cwd,'.transient-goal-read');
  writeFileSync(offline,'');
  await h.w.send({id,text:'/goal 目标请求未送达'});
  const lost=await h.matches(id,s=>s.state==='unknown' && s);
  await h.w.acknowledge(id,lost.turn!);
  await assert.rejects(h.w.send({id,text:'仍应等待'}),/goal resume/);
  await assert.rejects(h.w.send({id,text:'/clear'}),/先核对原生目标/);
  rmSync(offline);
  await h.w.send({id,text:'/goal clear'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body.includes('已解除关联'));
  await h.w.send({id,text:'继续聊天'});
  await h.matches(id,(s,ms)=>s.state==='idle' && ms.at(-1)?.body==='首轮完成');
});

test('继续队列在核对阶段重启服务，队首只在重试后写入一次', async t => {
  const h=await setup(t);
  const id=h.w.createSession({projectId:h.id,agent:'codex'});
  await h.w.send({id,text:'/goal 可暂停'});
  const running=await h.matches(id,s=>s.state==='running' && s.nativeTurn && s);
  for (const text of ['未发送一','未发送二']) await h.w.enqueue({id,text,expectedTurn:running.turn});
  await h.w.send({id,text:'/goal pause',steerTurn:running.turn});
  const paused=await h.matches(id,s=>s.state==='idle' && s.queuePaused && s);
  writeFileSync(join(h.project.cwd,'.delay-goal-status'),'');
  await h.w.resumeQueue(id,false);
  await until(()=>existsSync(join(h.project.cwd,'.reading-goal-status')));
  await assert.rejects(h.w.withdraw(id,paused.queue![0].id), /核对这条队首/);
  await h.stopService();
  writeFileSync(join(h.project.cwd,'.release-goal-status'),'');
  await h.start();
  await h.matches(id,s=>s.state==='idle' && s.queuePaused && s.queue?.length===2);
  assert.deepEqual(h.w.index().sessions.find(s=>s.id===id)!.queue,paused.queue);
  assert.equal(h.w.store.history(id).messages.filter(m=>m.body.startsWith('未发送')).length,0);
  await h.w.resumeQueue(id,false);
  await h.matches(id,(s,ms)=>s.state==='idle' && !s.queue?.length && ms.at(-1)?.body==='续聊完成');
  assert.deepEqual(h.w.store.history(id).messages.filter(m=>m.kind==='user' && m.body.startsWith('未发送')).map(m=>m.body),['未发送一','未发送二']);
});

for (const decision of ['apply', 'cancel', 'write-error']) {
  test('编辑期间替换目标会保留输入并再次确认 · ' + decision, async t => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
    await h.w.send({ id, text: '/goal 原目标' });
    const native = await h.matches(id, s => s.state === 'idle' && s.nativeId);
    const file = join(h.project.cwd, '.maestro-fixture-codex-' + native + '.json');
    const read = () => JSON.parse(readFileSync(file, 'utf8'));
    function replace(objective: string, createdAt: number) {
      const record = read();
      record.goal = { ...record.goal, objective, status: 'paused', createdAt };
      writeFileSync(file, JSON.stringify(record));
    }
    writeFileSync(join(h.project.cwd, '.external-goal-edit'), '');
    replace('原目标', 100);
    await h.w.send({ id, text: '/goal edit' });
    const input = await h.matches(id, s => s.requests.find(q => q.freeText));
    assert.equal(input.details, '原目标');
    replace('替换目标', 101);
    await h.w.answer({ id, key: input.key, answer: '我的修改' });
    const confirm = () => h.matches(id, s => s.requests.find(q => q.options.some(o => o.id === 'apply')));
    const first = await confirm();
    assert.ok(first.details?.includes('替换目标') && first.details.includes('我的修改'));
    assert.equal(read().goal.objective, '替换目标');
    replace('替换目标', 102);
    await h.w.answer({ id, key: first.key, answer: 'apply' });
    const second = await confirm();
    assert.notEqual(second.key, first.key);
    assert.equal(read().goal.objective, '替换目标');
    if (decision === 'write-error') writeFileSync(join(h.project.cwd, '.reject-goal-edit'), '');
    await h.w.answer({ id, key: second.key, answer: decision === 'cancel' ? 'cancel' : 'apply' });
    const expected = decision === 'write-error' ? 'active writer' : decision === 'apply' ? '我的修改' : '已取消修改';
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes(expected));
    const drafts = h.w.store.history(id).messages.filter(m => m.body === '待确认的目标修改：\n我的修改');
    assert.equal(drafts.length, 1);
    assert.equal(read().goal.objective, decision === 'apply' ? '我的修改' : '替换目标');
  });
}

for (const phase of ['resume-response', 'resume-history', 'paused-history', 'pause-rejected']) {
  test('恢复目标期间停止会保留队列并等待原生停止 · ' + phase, async t => {
    const h = await setup(t);
    const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
    await h.w.send({ id, text: '/goal 可暂停' });
    const run = await h.matches(id, s => s.state === 'running' && s.nativeTurn && s);
    await h.w.enqueue({ id, expectedTurn: run.turn, text: '等待目标结束' });
    await h.w.send({ id, text: '/goal pause', steerTurn: run.turn });
    await h.matches(id, s => s.state === 'idle' && s.queuePaused);
    const file = join(h.project.cwd, '.maestro-fixture-codex-' + run.nativeId + '.json');
    const read = () => JSON.parse(readFileSync(file, 'utf8'));
    const record = read();
    if (phase !== 'paused-history') record.goal.status = 'active';
    writeFileSync(file, JSON.stringify(record));
    const mark = (name: string) => writeFileSync(join(h.project.cwd, name), '');
    const waitFor = (name: string) => until(() => existsSync(join(h.project.cwd, name)));
    mark(phase === 'resume-response' ? '.hold-resume-response' : '.hold-resume-history');
    mark('.hold-interrupt-completion');
    if (phase === 'pause-rejected') mark('.reject-goal-pause');
    await h.w.send({ id, text: '/goal resume' });
    await waitFor(phase === 'resume-response' ? '.awaiting-resume-response' : '.reading-resume-history');
    await h.w.stop(id);
    if (phase !== 'paused-history') {
      await waitFor('.interrupted-turn');
      assert.equal(read().goal.status, phase === 'pause-rejected' ? 'active' : 'paused');
      await h.matches(id, s => s.state === 'stopping' && s.queue?.length === 1);
    }
    mark('.release-resume-response');
    mark('.release-interrupt-completion');
    const outcome = phase === 'pause-rejected' ? 'goalNeedsResume' : 'interrupted';
    const stopped = await h.matches(id, s => s.state === 'idle' && s.outcome === outcome && s);
    assert.equal(read().goal.status, phase === 'pause-rejected' ? 'active' : 'paused');
    assert.equal(read().turns.length, record.turns.length + (phase === 'paused-history' ? 0 : 1));
    if (phase !== 'paused-history') {
      const stoppedTurn = readFileSync(join(h.project.cwd, '.interrupted-turn'), 'utf8');
      assert.equal(read().turns.at(-1).id, stoppedTurn);
      assert.equal(read().turns.at(-1).status, 'interrupted');
    }
    assert.ok(stopped.queuePaused && stopped.queue?.length === 1);
    mark('.release-resume-history');
    const later = read();
    later.goal.status = 'complete';
    later.turns.push({ id: 'after-stop', status: 'completed', items: [{ type: 'agentMessage', id: 'final', text: '停止后从原生历史补回' }] });
    writeFileSync(file, JSON.stringify(later));
    rmSync(join(h.project.cwd, phase === 'resume-response' ? '.hold-resume-response' : '.hold-resume-history'));
    await h.w.send({ id, text: '/goal resume' });
    await h.matches(id, (s, ms) => s.state === 'idle' && !s.queue?.length && ms.at(-1)?.body === '续聊完成');
    const messages = h.w.store.history(id).messages;
    const replay = messages.findIndex(m => m.body === '停止后从原生历史补回');
    assert.ok(replay >= 0 && replay < messages.findIndex(m => m.kind === 'user' && m.body === '等待目标结束'));
  });
}

test('编辑期间目标被清除会保留草稿，仅用量变化仍可直接提交', async t => {
  const h = await setup(t);
  const id = h.w.createSession({ projectId: h.id, agent: 'codex' });
  await h.w.send({ id, text: '/goal 输入测试' });
  const native = await h.matches(id, s => s.state === 'idle' && s.nativeId);
  const file = join(h.project.cwd, '.maestro-fixture-codex-' + native + '.json');
  writeFileSync(join(h.project.cwd, '.external-goal-edit'), '');
  for (const clear of [false, true]) {
    await h.w.send({ id, text: '/goal edit' });
    const question = await h.matches(id, s => s.requests.find(q => q.freeText));
    const record = JSON.parse(readFileSync(file, 'utf8'));
    if (clear) delete record.goal;
    else record.goal.tokensUsed++;
    writeFileSync(file, JSON.stringify(record));
    const draft = clear ? '待重新使用的文字' : '修改后的原目标';
    await h.w.answer({ id, key: question.key, answer: draft });
    await h.matches(id, (s, ms) => s.state === 'idle' && ms.at(-1)?.body.includes(draft));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).goal?.objective, clear ? undefined : draft);
  }
});

test('两个桌面连接同一开发机后共享空会话、改名和执行记录', async t => {
  const h = await setup(t);
  const original = h.w.createSession({ projectId: h.id, agent: 'codex', title: '源 Mac 的空会话' });
  const store = new Store(':memory:');
  store.db.prepare('INSERT INTO hosts VALUES(?)').run(h.project.target);
  const other = new Workspace(store, h.connect);
  t.after(async () => { await other.shutdown(); store.close(); });

  const visible = await until(() => other.index().sessions.find(s => s.title === '源 Mac 的空会话'));
  assert.equal(store.project(visible.projectId).cwd, h.project.cwd);
  assert.equal(visible.nativeId, null);
  assert.equal(store.replica(visible.id)?.remoteId, original);
  assert.equal(existsSync(join(h.project.cwd, '.maestro-fixture-starts')), false);
  other.renameSession({ id: visible.id, title: '两端看到的新名字' });
  await until(() => h.w.store.session(original).title === '两端看到的新名字');
  await other.send({ id: visible.id, text: '从另一台电脑发送' });
  await h.matches(original, (s, ms) => s.state === 'idle' && s.nativeId && ms.some(m => m.body === '首轮完成'));
  assert.equal(h.w.store.history(original).messages.filter(m => m.body === '从另一台电脑发送').length, 1);
  assert.equal(h.w.store.session(original).title, '两端看到的新名字');
  await h.detach();
  await h.stopService();
  await h.start();
  h.attach();
  assert.equal(h.w.index().sessions.filter(s => s.title === '两端看到的新名字').length, 1);
  await until(() => other.index().sessions.some(s => s.state === 'idle' && s.nativeId));
  await other.deleteSession(visible.id);
  await until(() => !h.w.store.hasSession(original));
  assert.equal(other.index().sessions.length, 0);
});

test('原客户端上线补齐旧标题，离线改名重连后生效', async t => {
  const h = await setup(t);
  const rpc = h.connect();
  t.after(() => rpc.close());
  const remoteId = randomUUID();
  await rpc.request('send', { id: remoteId, project: h.project, agent: 'codex', turn: '', operation: randomUUID(), message: { text: '旧版首条消息' } });
  const old = h.w.store.createSession(h.id, 'codex', '旧 Mac 的项目名称');
  h.w.store.bind(old, remoteId, await rpc.request('hello', {}));
  const otherStore = new Store(':memory:');
  const projectId = otherStore.addProject(h.project);
  const other = new Workspace(otherStore,h.connect);
  t.after(async () => { await other.shutdown(); otherStore.close(); });
  const discovered = await until(() => other.index().sessions.find(s => s.title === '旧 Mac 的项目名称'));
  assert.equal(discovered.projectId,projectId);
  assert.notEqual(discovered.id,old);
  await h.stopService();
  h.w.renameSession({ id:old, title:'离线保存的新标题' });
  await h.detach();
  await h.start();
  h.attach();
  await until(() => otherStore.session(discovered.id).title === '离线保存的新标题');
  assert.equal(other.index().sessions.length,1);
  assert.equal(h.w.index().sessions.length,1);
});

test('工作树内的新会话按原项目分组，第二端使用同一工作目录', async t => {
  const h = await setup(t);
  const bin = mkdtempSync(join(dir,'shared-tree-bin-'));
  writeFileSync(join(bin,'ssh'), '#!/bin/sh\nfor arg do cmd=$arg; done\nHOME=$(dirname "$0"); export HOME\nexec sh -c "$cmd"\n', {mode:0o700});
  const previousPath = process.env.PATH;
  process.env.PATH = bin + ':' + previousPath;
  t.after(() => { process.env.PATH = previousPath; });
  execFileSync('git', ['init','-q'], {cwd:h.project.cwd});
  execFileSync('git', ['-c','user.name=test','-c','user.email=test@example.org','commit','--allow-empty','-qm','base'], {cwd:h.project.cwd});
  const id = await h.w.createTreeSession({projectId:h.id,agent:'agy',title:'独立目录',operation:randomUUID()});
  const tree = h.w.store.tree(id)!;
  const store = new Store(':memory:');
  store.db.prepare('INSERT INTO hosts VALUES(?)').run(h.project.target);
  const other = new Workspace(store,h.connect);
  t.after(async () => { await other.shutdown(); store.close(); });
  const shared = await until(() => other.index().sessions.find(s => s.title === '独立目录'));
  assert.equal(store.project(shared.projectId).cwd,h.project.cwd);
  assert.equal(store.effectiveProject(shared.id).cwd,tree.cwd);
  assert.equal(store.tree(shared.id)?.id,tree.id);
  assert.equal(shared.agent,'agy');
  await other.send({ id:shared.id, text:'pwd' });
  await h.matches(id,(s,ms) => s.state==='idle' && ms.at(-1)?.body===tree.cwd);
});

test('改名丢失回执后重试，保留其他客户端后来提交的名称', async t => {
  const h = await setup(t);
  const rpc = h.connect();
  t.after(() => rpc.close());
  const entry = { id: randomUUID(), agent:'codex', project:h.project, title:'初始目标' };
  const directory = (rows: object[]) => rpc.request('sessionDirectory', {directory:rows});
  await directory([entry]);
  const first = { ...entry,title:'第一次改名',rename:randomUUID() };
  await directory([first]);
  await directory([{ ...entry,title:'后一次改名',rename:randomUUID() }]);
  const retry = await directory([first]);
  assert.equal(retry.sessions?.find(row => row.id === entry.id)?.title,'后一次改名');
  const idle = await rpc.request('sync',{id:entry.id,after:0});
  assert.ok(!idle.missing && idle.session.state === 'idle' && !idle.session.nativeId && idle.events.length === 0);
});

test('新建并改名后立即退出桌面，另一台电脑仍能发现空会话', async t => {
  const h = await setup(t);
  const store = new Store(':memory:');
  const creator = new Workspace(store,h.connect);
  const projectId = creator.addProject(h.project);
  const id = creator.createSession({ projectId,agent:'codex' });
  creator.renameSession({ id,title:'退出前的名称' });
  await creator.shutdown();
  store.close();
  const copy = await until(() => h.w.index().sessions.find(s => s.title === '退出前的名称'));
  assert.equal(h.w.store.replica(copy.id)?.remoteId,id);
  assert.equal(copy.nativeId,null);
});

test('先升级的历史导入端保留原创建端补录名称的机会', async t => {
  const h = await setup(t);
  const rpc = h.connect();
  t.after(() => rpc.close());
  const record = { id:randomUUID(), project:h.project, agent:'codex', title:'历史摘要' };
  const publish = (entry: typeof record & { owner?: boolean; rename?: string }) => rpc.request('sessionDirectory',{directory:[entry]});
  await publish(record);
  const fromCreator = await publish({...record, owner:true, title:'旧桌面设置的名称'});
  assert.equal(fromCreator.sessions?.find(s=>s.id===record.id)?.title,'旧桌面设置的名称');
  const second = {...record,id:randomUUID()};
  await publish(second);
  await publish({...second,rename:randomUUID(),title:'升级后手动改名'});
  const resolved = await publish({...second,owner:true,title:'旧名称'});
  assert.equal(resolved.sessions?.find(s=>s.id===second.id)?.title,'升级后手动改名');
});

test('开发机删除检查实时状态，离线副本和迟到的请求不能恢复已删除会话', async t => {
  const h = await setup(t);
  const rpc = h.connect();
  t.after(() => rpc.close());
  const id = h.w.createSession({projectId:h.id,agent:'codex',title:'同名'});
  const kept = h.w.createSession({projectId:h.id,agent:'codex',title:'同名'});
  const dirEntry = {id, agent:'codex', project:h.project, title:'旧缓存'};
  const remove = () => rpc.request('deleteSession',dirEntry);
  await h.w.send({id,text:'等待'});
  const running = await h.matches(id,s => s.state==='running' && s.nativeTurn && s);
  await assert.rejects(remove(),/结束当前轮次/);
  await h.w.enqueue({id,text:'留在队列',expectedTurn:running.turn});
  await h.w.stop(id);
  await h.matches(id,s=>s.state==='idle' && s.queue?.length===1);
  await assert.rejects(remove(),/队列/);
  await h.w.withdraw(id,h.w.index().sessions.find(s=>s.id===id)!.queue![0].id);
  await h.detach();
  assert.equal(await remove(),true);
  assert.equal(await remove(),true);
  await h.stopService();
  await h.start();
  const fresh = h.connect();
  t.after(()=>fresh.close());
  const stale = await fresh.request('sessionDirectory',{directory:[{...dirEntry,rename:randomUUID()}]});
  assert.ok(stale.deleted?.some(d=>d.id===id));
  assert.ok(!stale.sessions?.some(s=>s.id===id));
  await assert.rejects(fresh.request('send',{...dirEntry,operation:randomUUID(),message:{text:'迟到的操作'}}),/已从开发机删除/);
  const snapshot = await fresh.request('sync',{id,after:0});
  assert.ok(snapshot.missing && snapshot.deleted);
  h.attach();
  await until(()=>!h.w.store.hasSession(id));
  assert.ok(h.w.store.hasSession(kept));
  assert.ok(h.w.index().deletedDrafts.includes(id));
});

function interceptGit(t:TestContext,body:string) {
  const git=execFileSync('sh',['-c','command -v git'],{encoding:'utf8'}).trim();
  script('git',body+'\nexec '+quote(git)+' "$@"');
  t.after(()=>rmSync(join(dir,'git'),{force:true}));
}

async function fixProject(t: TestContext, command: string) {
  const h = await setup(t);
  const cwd = h.project.cwd;
  const git = (...args: string[]) => execFileSync('git', args, { cwd });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(cwd, '.gitignore'), '.maestro-fixture-*\n');
  writeFileSync(join(cwd, 'demo.txt'), 'original');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@invalid', 'commit', '-qm', 'base');
  const action = h.w.saveAction(h.id, {id:'', name:'验收', command})[0];
  const fix = {issue:'TEST-1', agent:'codex' as const, command, limit:2, scope:'demo.txt', acceptance:'回归测试通过'};
  const id = randomUUID();
  return {h, action, fix, id};
}

for(const retry of [false,true]){
  test('工作树在两次验收间变化时不执行'+(retry?'临时故障重试':'第二级命令'),async t=>{
    interceptGit(t,`if test "$3 $4" = "rev-parse --show-prefix" && test -f "$HOME/first-check"; then
      echo modified > "$(cat "$HOME/first-check")/demo.txt"
      rm "$HOME/first-check"
    fi`);
    const record='touch "$HOME/next-command"';
    const command='if test -f "$HOME/checked"; then '+record+'; else touch "$HOME/checked"; echo "$HOME"/.local/share/maestro/worktrees/* > "$HOME/first-check"; exit '+(retry?75:0)+'; fi';
    const {h,id,fix,action}=await fixProject(t,command);
    const extra=retry?undefined:h.w.saveAction(h.id,{id:'',name:'第二级',command:record}).find(a=>a.name==='第二级');
    await h.w.fixStart(h.id,id,{...fix,retryInfra:retry,extra:extra?.command},action.id,[],extra?.id);
    const blocked=await until(async()=>{const row=await h.w.fixReport(h.id,id);return row.phase==='blocked' && row;});
    assert.match(blocked.steps.at(-1)?.detail||'',/变化/);
    assert.equal(readFileSync(join(blocked.tree!.cwd,'demo.txt'),'utf8'),'modified\n');
    assert.ok(!existsSync(join(h.project.cwd,'..','next-command')));
  });
}

test('自动审阅等待 agy 命令读取完成并沿用同一个原生会话',async t=>{
  const {h,id,fix,action}=await fixProject(t,'for i in $(seq 1 150); do test -e "$HOME/catalog-ready" && exit 0; sleep 0.05; done; exit 1');
  await h.w.fixStart(h.id,id,fix,action.id);
  const checking=await until(async()=>{const row=await h.w.fixReport(h.id,id);return row.phase==='checking'&&row;});
  const cwd=checking.tree!.cwd;
  const hold=join(cwd,'.maestro-fixture-hold-catalog');
  const marker=join(cwd,'.maestro-fixture-catalog-open');
  writeFileSync(hold,'');
  const client=h.connect();
  t.after(()=>client.close());
  const commands=client.request('commands',{id:checking.reviewer!,agent:'agy',project:{...h.project,cwd}});
  await until(()=>existsSync(marker));
  const native=readFileSync(marker,'utf8');
  writeFileSync(join(h.project.cwd,'..','catalog-ready'),'');
  await sleep(800);
  rmSync(hold);
  assert.equal((await commands).nativeId,native);
  const final=await until(async()=>{const row=await h.w.fixReport(h.id,id);return (row.phase==='passed'||row.phase==='blocked')&&row;});
  assert.equal(final.phase,'passed',JSON.stringify(final.steps));
  const session=await h.w.viewHostSession(h.project.target,final.reviewer!);
  await h.w.update(session.id);
  assert.equal((await h.matches(session.id,s=>s.outcome==='completed'&&s.nativeId)),native);
  assert.equal(readdirSync(cwd).filter(name=>name.startsWith('.maestro-fixture-agy-')).length,1);
  assert.ok(h.w.store.history(session.id).messages.some(m=>m.body.includes('MAESTRO_PASS')));
});

test('自动审阅将验收输出中的技能名作为普通文本',async t=>{
  const {h,id,fix,action}=await fixProject(t,"echo 'log $demo'");
  await h.w.fixStart(h.id,id,{...fix,agent:'agy'},action.id);
  const run=await until(async()=>{const row=await h.w.fixReport(h.id,id);return row.phase==='passed'&&row;});
  const parts=JSON.parse(readFileSync(join(run.tree!.cwd,'.maestro-fixture-input'),'utf8'));
  assert.deepEqual(parts.map((part:{type:string})=>part.type),['text']);
  assert.match(parts[0].text,/log \$demo/);
});

test('AI 自主验收无需项目命令，保留初次复现证据并独立复验返修结果', async t=>{
  const {h,action,fix,id}=await fixProject(t,'false');
  h.w.deleteAction(h.id,action.id);
  const input={...fix,aiAcceptance:true,command:'',acceptance:'要求复审'};
  const client=h.connect();
  t.after(()=>client.close());
  await assert.rejects(h.w.fixStart(h.id,id,input,action.id),/项目命令/);
  await assert.rejects(h.w.fixStart(h.id,id,{...input,planning:{kind:'fix'}},''),/设置/);
  await assert.rejects(client.request('fixPlanStart',{project:h.project,id,fix:{...input,planning:{kind:'fix'}},confirmed:true}),/验收/);
  await assert.rejects(h.w.fixStart(h.id,id,{...input,extra:'true'},''),/设置/);
  await assert.rejects(h.w.fixStart(h.id,id,{...input,aiAcceptance:false},''),/命令/);
  await assert.rejects(client.request('fixStartAI',{project:h.project,id,fix:input}),/授权/);
  for (const invalid of [{command:'true'},{retryInfra:true},{extra:'true'},{aiAcceptance:false},{scope:'..'}]) {
    await assert.rejects(client.request('fixStartAI',{project:h.project,id,fix:{...input,...invalid},confirmed:true}),/验收/);
  }
  await assert.rejects(client.request('fixStart',{project:h.project,id,fix:input,confirmed:true}),/验收/);
  assert.equal(await h.w.fixStart(h.id,id,input,''),id);
  assert.equal(await h.w.fixStart(h.id,id,input,''),id);
  const run=await until(async()=>{
    const row=await h.w.fixReport(h.id,id);
    return (row.phase==='passed'||row.phase==='blocked') && row;
  });
  assert.equal(run.phase,'passed',JSON.stringify(run.steps));
  assert.equal(run.aiAcceptance,true);
  assert.equal(run.coverage?.[0].state,'passed');
  assert.deepEqual(run.paths,['demo.txt']);
  assert.equal(run.reworks,1);
  assert.equal(run.command,'');
  assert.equal(run.steps.some(step=>step.phase==='checking'||step.exitCode!=null),false);
  assert.equal(run.steps.filter(step=>step.phase==='evidence'&&step.fingerprint).length,2);
  assert.match(run.steps.find(step=>step.phase==='implementing')!.detail!,/修复前输出：demo.txt = original/);
  assert.match(run.steps.findLast(step=>step.phase==='reviewing')!.detail!,/复核输出：demo.txt = reviewed/);
  assert.equal(run.steps.at(-2)?.fingerprint,run.steps.findLast(step=>step.phase==='evidence')?.fingerprint);
  const preview=await h.w.shipPreview(h.id,id,false);
  assert.equal(preview.template.aiAcceptance,true);
  await assert.rejects(h.w.shipStart(h.id,id,false,preview.snapshot.fingerprint,{...preview,archive:true,push:false}),/回放/);
});

test('缺陷修复离线运行、自动返修与复审，重复启动只执行一次', async t => {
  const {h, action, fix, id} = await fixProject(t, 'echo checking; test "$(cat demo.txt)" != first');
  fix.acceptance = '要求复审';
  await Promise.all([h.w.fixStart(h.id,id,fix,action.id), h.w.fixStart(h.id,id,fix,action.id)]);
  const client = h.connect();
  await h.detach();
  const run = await until(async () => {
    const items = await client.request('fixList', {project:h.project});
    assert.equal(items.length,1);
    if (items[0].phase==='blocked') assert.fail(JSON.stringify(await client.request('fixReport',{project:h.project,id})));
    if (items[0].phase!=='passed') return false;
    assert.equal(items[0].firstPass,false);
    assert.ok(!('command' in items[0]));
    return client.request('fixReport',{project:h.project,id});
  }).finally(() => {client.close(); h.attach();});
  assert.equal(run.reworks,2);
  assert.equal(run.interventions,0);
  assert.deepEqual(run.steps.filter(s=>s.phase==='checking').map(s=>s.exitCode),[1,0,0]);
  assert.equal(run.steps.filter(s=>s.phase==='reviewing').length,2);
  assert.equal(readFileSync(join(h.project.cwd,'demo.txt'),'utf8'),'original');
  assert.equal(readFileSync(join(run.tree!.cwd,'demo.txt'),'utf8'),'reviewed');
  const main = await h.w.viewHostSession(h.project.target,run.main!);
  const reviewer = await h.w.viewHostSession(h.project.target,run.reviewer!);
  assert.equal(main.projectId,h.id);
  assert.equal(reviewer.projectId,h.id);
  assert.equal(h.w.store.tree(main.id)?.id,id);
  assert.equal(h.w.store.session(reviewer.id).agent,'agy');
});

test('返修达到上限后进入待处理，人工决策仅执行一次',async t=>{
  const {h, action, fix, id} = await fixProject(t,'test "$(cat demo.txt)" = fixed');
  fix.limit=0;
  await h.w.fixStart(h.id,id,fix,action.id);
  const blocked = await until(async()=>{
    const run=await h.w.fixReport(h.id,id);
    return run.phase==='blocked' && run;
  });
  assert.match(blocked.steps.at(-1)!.detail!,/上限/);
  const main = await h.w.viewHostSession(h.project.target,blocked.main!);
  await h.matches(main.id,() => h.w.index().inbox.some(item => item.anchor==='fix-'+id));
  await assert.rejects(h.w.send({id:main.id,text:'其他工作'}),/缺陷修复/);
  await h.w.fixDecision(h.id,id,blocked.steps.length,'resume','已核对，修复测试失败');
  await assert.rejects(h.w.fixDecision(h.id,id,blocked.steps.length,'resume','重复提交'),/变化/);
  const passed = await until(async()=>{
    const run=await h.w.fixReport(h.id,id);
    return run.phase==='passed' && run;
  });
  assert.equal(passed.interventions,1);
  assert.equal(passed.reworks,0);
  for(const remoteId of [passed.main!,passed.reviewer!]){
    const session=await h.w.viewHostSession(h.project.target,remoteId);
    await h.w.update(session.id);
    const prompt=h.w.store.history(session.id).messages.findLast(m=>m.kind==='user')!.body;
    assert.match(prompt,/已核对，修复测试失败/);
    assert.doesNotMatch(prompt,/重复提交/);
  }
  await h.matches(main.id,() => !h.w.index().inbox.some(item => item.anchor==='fix-'+id));
});

test('自动修复和独立审阅仅接受正常结束的 Agent 轮次',async t=>{
  const {h,action,fix}=await fixProject(t,'true');
  for(const [agent,acceptance,phase] of [
    ['codex','模拟 agy 结束 max_tokens','reviewing'],
    ['agy','模拟 agy 结束 max_turn_requests','implementing'],
    ['codex','模拟 agy 结束 refusal','reviewing'],
    ['codex','模拟 agy 结束 missing','reviewing'],
    ['agy','模拟 Codex 异常结束','reviewing'],
  ] as const){
    const id=randomUUID();
    await h.w.fixStart(h.id,id,{...fix,agent,acceptance},action.id);
    const run=await until(async()=>{
      const item=await h.w.fixReport(h.id,id);
      return (item.phase==='passed'||item.phase==='blocked')&&item;
    });
    assert.equal(run.phase,'blocked',acceptance);
    assert.equal(run.steps.at(-2)?.phase,phase);
    assert.match(run.steps.at(-1)?.detail||'',/未正常完成/);
    assert.ok(!run.steps.some(step=>step.phase==='verifying'));
    await assert.rejects(h.w.shipPreview(h.id,id,false),/通过|验收/);
    await h.w.fixDecision(h.id,id,run.steps.length,'close');
  }
});

test('独立审阅缺少结论、审阅期间改动和超出范围的变更不能通过验收',async t=>{
  const {h, action, fix} = await fixProject(t,'true');
  for (const [acceptance,scope,reason] of [
    ['缺少结论','demo.txt',/结论/],
    ['审阅改动文件','demo.txt',/变化/],
    ['审阅改动文件并要求复审','demo.txt',/变化/],
    ['只允许修改 src','src',/授权路径/],
  ] as const) {
    const id=randomUUID();
    await h.w.fixStart(h.id,id,{...fix,acceptance,scope},action.id);
    const run=await until(async()=>{
      const item=await h.w.fixReport(h.id,id);
      return item.phase==='blocked' && item;
    });
    assert.match(run.steps.at(-1)!.detail!,reason);
    assert.equal(run.reworks,0);
    await h.w.fixDecision(h.id,id,run.steps.length,'close');
  }
});

test('验收期间重启服务只暂停任务，不重复执行命令', async t => {
  const {h, action, fix, id} = await fixProject(t,'echo check >> "$HOME/checks"; sleep 1');
  const counter=join(h.project.cwd,'..','checks');
  await h.w.fixStart(h.id,id,fix,action.id);
  await until(()=>existsSync(counter));
  await h.stopService();
  await h.start();
  const run=await h.w.fixReport(h.id,id);
  assert.equal(run.phase,'blocked');
  assert.match(run.steps.at(-1)!.detail!,/重启/);
  await h.w.fixStart(h.id,id,fix,action.id);
  await sleep(1300);
  assert.equal(readFileSync(counter,'utf8'),'check\n');
  assert.equal((await h.w.fixList(h.id))[0].phase,'blocked');
});

test('缺陷修复校验授权、暂停和命令快照，暂停后不进入审阅', async t => {
  const {h, action, fix, id} = await fixProject(t,'sleep 1');
  await assert.rejects(h.w.fixStart(h.id,id,{...fix,command:'false'},action.id),/变更/);
  await assert.rejects(h.w.fixStart(h.id,id,{...fix,scope:'../elsewhere'},action.id),/检查/);
  await assert.rejects(h.w.fixStart(h.id,id,{...fix,limit:6},action.id),/检查/);
  const client=h.connect();
  try {
    await assert.rejects(client.request('fixStart',{project:h.project,id,fix}),/授权/);
  } finally {client.close();}
  assert.equal((await h.w.fixList(h.id)).length,0);
  await h.w.fixStart(h.id,id,{...fix,agent:'agy'},action.id);
  await assert.rejects(h.w.fixStart(h.id,id,fix,action.id),/编号/);
  const current=await until(async()=>{
    const run=await h.w.fixReport(h.id,id);
    return run.phase==='checking' && run;
  });
  await h.w.fixDecision(h.id,id,current.steps.length,'pause');
  const paused=await until(async()=>{
    const run=await h.w.fixReport(h.id,id);
    return run.phase==='blocked' && run;
  });
  assert.equal(paused.interventions,1);
  assert.equal(paused.steps.some(s=>s.phase==='reviewing'),false);
  assert.match(paused.steps.at(-1)!.detail!,/暂停/);
});

test('修复和审阅保留各自的审批，报告统计人工介入次数', async t => {
  const {h,action,fix,id}=await fixProject(t,'true');
  await h.w.fixStart(h.id,id,{...fix,acceptance:'审批后检查回归测试'},action.id);
  const current=await until(async()=>{
    const run=await h.w.fixReport(h.id,id);
    return run.main && run.reviewer && run;
  });
  for (const [remote,answer] of [[current.main!,'yes'],[current.reviewer!,'allow']] as const) {
    const local=await h.w.viewHostSession(h.project.target,remote);
    const request=await h.matches(local.id,s=>s.state==='waiting' && s.requests[0]);
    await h.w.answer({id:local.id,key:request.key,answer});
  }
  const passed=await until(async()=>{
    const [run]=await h.w.fixList(h.id);
    return run.phase==='passed' && run;
  });
  assert.equal(passed.interventions,2);
  assert.equal(passed.firstPass,true);
});

test('跨仓库 MR 在提交前拒绝推送授权，仍可仅本地提交',async t=>{
  const {h,id,fix,action}=await fixProject(t,'true');
  const cwd=h.project.cwd;
  const git=(...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  git('config','user.name','Test');
  git('config','user.email','test@invalid');
  git('remote','add','origin','git@gitlab.example.com:'+repoPath+'.git');
  const head=git('rev-parse','HEAD');
  const local={...mrData(head),target_project_id:9};
  const responses={'projects/team%2Fnested%2Frepo':{id:9},[endpoint]:local};
  saveResponses(cwd,responses);
  await h.w.fixStart(h.id,id,{...fix,gitlab:{url:mrUrl,head,base:defaultBase}},action.id);
  await until(async()=>(await h.w.fixReport(h.id,id)).phase==='passed');
  const allowed=await h.w.shipPreview(h.id,id,false);
  assert.ok(allowed.remoteKey);
  saveResponses(cwd,{[endpoint]:'503'});
  const offline=await h.w.shipPreview(h.id,id,false);
  assert.equal(offline.remoteKey,'');
  assert.match(offline.pushDisabledReason||'',/远端核对失败/);
  saveResponses(cwd,{...responses,[endpoint]:{...local,source_project_id:11}});
  const preview=await h.w.shipPreview(h.id,id,false);
  assert.equal(preview.repo,'');
  assert.equal(preview.remoteKey,'');
  assert.match(preview.pushDisabledReason||'',/跨仓库/);
  await assert.rejects(h.w.shipStart(h.id,id,false,allowed.snapshot.fingerprint,{...allowed,push:true}),/跨仓库/);
  assert.deepEqual(await h.w.shipList(h.id),[]);
  assert.equal(git('branch','--list','maestro-release/*'),'');
  await h.w.shipStart(h.id,id,false,preview.snapshot.fingerprint,{...preview,push:false});
  await until(async()=>(await h.w.shipList(h.id))[0]?.state==='done');
  assert.ok(git('branch','--list','maestro-release/*'));
  await assert.rejects(h.w.shipStart(h.id,id,false,allowed.snapshot.fingerprint,{...allowed,push:true}),/跨仓库/);
});

test('GitLab 修复任务使用 MR 指定提交，准备和复核时拒绝已变化的版本', async t => {
  const {h, action, fix} = await fixProject(t,'test ! -e local-only');
  const cwd = h.project.cwd;
  const git = (...args: string[]) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  git('remote','add','origin','git@gitlab.example.com:'+repoPath+'.git');
  const head = git('rev-parse','HEAD');
  writeFileSync(join(cwd,'local-only'),'present');
  git('add','local-only');
  git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','local change');
  const build='https://ci.example.com/job/tests/42/';
  const evidence=checkEvidenceURL(build+'?token=private-fixture#signature');
  const input = {...fix,acceptance:'单元测试失败 '+evidence,gitlab:{head,base:defaultBase,url:mrUrl}};
  const valid = mrData(head), updated = mrData(git('rev-parse','HEAD'));
  const client = h.connect();
  try {
    await assert.rejects(client.request('fixStart',{project:h.project,id:randomUUID(),fix:input,confirmed:true}),/刷新/);
    await assert.rejects(client.request('fixStartFromMR',{project:h.project,id:randomUUID(),fix:{...input,gitlab:{...input.gitlab,head:'--help'}},confirmed:true}),/刷新/);
  } finally {client.close();}
  async function attempt(versions: ReturnType<typeof mrData>[]) {
    saveResponses(cwd,{[endpoint]:{versions}});
    const id=randomUUID();
    await h.w.fixStart(h.id,id,input,action.id);
    return until(async()=>{
      const run=await h.w.fixReport(h.id,id);
      return (run.phase==='passed' || run.phase==='blocked') && run;
    });
  }
  const stale = await attempt([updated]);
  assert.equal(stale.phase,'blocked');
  assert.match(stale.steps.at(-1)?.detail || '',/提交已改变/);
  assert.equal(stale.main,undefined);
  const warning=await until(()=>h.w.index().inbox.find(i=>i.anchor==='fix-'+stale.id));
  assert.equal(warning.projectId,h.id);
  assert.equal(warning.sessionId,'');
  await h.w.fixDecision(h.id,stale.id,stale.steps.length,'close');
  await until(()=>!h.w.index().inbox.some(i=>i.anchor==='fix-'+stale.id));
  const changed = await attempt([valid,valid,updated]);
  assert.equal(changed.phase,'blocked');
  assert.equal(changed.steps.at(-2)?.phase,'verifying');
  assert.match(changed.steps.at(-1)?.detail || '',/提交已改变/);
  const run = await attempt([valid,valid,valid]);
  assert.equal(run.phase,'passed',JSON.stringify(run.steps));
  assert.equal(run.baseHead,head);
  assert.deepEqual(run.gitlab,input.gitlab);
  assert.equal(run.acceptance,'单元测试失败 '+build);
  for(const remote of [run.main!,run.reviewer!]){
    const session=await h.w.viewHostSession(h.project.target,remote);
    const prompt=h.w.store.history(session.id).messages.find(m=>m.kind==='user')!.body;
    assert.ok(prompt.includes(build));
    assert.doesNotMatch(prompt,/private-fixture|signature/);
  }
  assert.equal(git('-C',run.tree!.cwd,'rev-parse','HEAD'),head);
  assert.ok(existsSync(join(cwd,'local-only')));
});

async function replayProject(t: TestContext, command = 'sh regression.sh', expected = 'first') {
  const {h,action} = await fixProject(t,command);
  const cwd = h.project.cwd;
  const git = (...args: string[]) => execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const before = git('rev-parse','HEAD');
  writeFileSync(join(cwd,'demo.txt'),expected);
  writeFileSync(join(cwd,'regression.sh'),'test "$(cat demo.txt)" = '+expected+' || exit 7\n');
  git('add','.');
  git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','historical fix');
  const fixed = git('rev-parse','HEAD');
  const [original, parent] = await h.w.replayCommits(h.id);
  assert.deepEqual(original,{hash:fixed,subject:'historical fix'});
  assert.equal(parent.hash,before);
  const version = await h.w.replayResolve(h.id,fixed.slice(0,10),'','regression.sh');
  assert.deepEqual(version,{before,fixed,subject:'historical fix'});
  const item = {id:randomUUID(),before,fixed,tests:'regression.sh',expected:7,command,
    issue:'历史样例',acceptance:'验证接口行为',scope:'demo.txt'};
  await h.w.replaySave(h.id,item,action.id);
  const plan = {cases:[item.id],variants:[{agent:'codex' as const,model:'second-model',effort:'high'}],limit:0};
  return {h,git,item,action,plan};
}

test('回放暂停后不能与同批其他配置并发恢复',async t=>{
  const command='echo check >> "$HOME/calls"; n=$(grep -c check "$HOME/calls"); if test "$n" -eq 3 || test "$n" -eq 4; then while ! test -f "$HOME/continue-$n"; do sleep 0.05; done; fi; sh regression.sh';
  const {h,plan}=await replayProject(t,command);
  const home=join(h.project.cwd,'..');
  const id=randomUUID();
  const count=()=>existsSync(join(home,'calls'))?readFileSync(join(home,'calls'),'utf8').trim().split('\n').length:0;
  const release=(n:number)=>writeFileSync(join(home,'continue-'+n),'');
  try{
    await h.w.replayStart(h.id,id,{...plan,variants:[...plan.variants,{agent:'agy',model:'',effort:''}]});
    await until(()=>count()===3);
    const [first]=await h.w.replayResults(h.id,id);
    const report=()=>h.w.fixReport(h.id,first.id);
    await h.w.fixDecision(h.id,first.id,(await report()).steps.length,'pause');
    release(3);
    await until(()=>count()===4);
    const blocked=await report();
    assert.equal(blocked.phase,'blocked');
    await assert.rejects(h.w.fixDecision(h.id,first.id,blocked.steps.length,'resume','继续'),/同批次/);
    assert.equal(count(),4);
    release(4);
    await until(async()=>(await h.w.replayResults(h.id,id))[1].phase==='passed');
    await h.w.fixDecision(h.id,first.id,blocked.steps.length,'resume','继续');
    await until(async()=>(await report()).phase==='closed');
    assert.equal(count(),7);
    assert.equal((await report()).evaluation,'failed');
  }finally{release(3);release(4);}
});

test('历史回放按相同版本离线比较两组模型，独立测试与原修复不进入工作区和提示', async t=>{
  const {h,git,item,plan,action} = await replayProject(t);
  const id=randomUUID();
  const variants=[...plan.variants,{agent:'agy' as const,model:'fixture-model',effort:'medium'}];
  const pair={...plan,variants};
  h.w.saveAction(h.id,{...action,command:'exit 9'});
  await Promise.all([h.w.replayStart(h.id,id,pair),h.w.replayStart(h.id,id,pair)]);
  await assert.rejects(h.w.replayStart(h.id,id,plan),/编号/);
  const client=h.connect();
  await h.detach();
  const results=await until(async()=>{
    const runs=await client.request('replayResults',{project:h.project,id});
    assert.equal(runs.length,2);
    for (const run of runs) {
      if (run.phase==='blocked'||run.phase==='closed') assert.fail(JSON.stringify(await client.request('fixReport',{project:h.project,id:run.id})));
    }
    return runs.every(r=>r.phase==='passed') && runs;
  }).finally(()=>{client.close();h.attach();});
  assert.deepEqual(results.map(r=>r.slot),[0,1]);
  assert.equal(results[0].model,'second-model');
  assert.equal(results[0].effort,'high');
  assert.equal(results[0].tokens,240);
  assert.equal(results[1].tokens,undefined);
  const trees = new Set<string>();
  for (const result of results) {
    const report = await h.w.fixReport(h.id,result.id);
    assert.equal(report.baseHead,item.before);
    assert.equal(report.evaluation,'passed');
    assert.equal(report.replay?.fixed,item.fixed);
    assert.equal(report.interventions,0);
    assert.deepEqual(report.steps.filter(s=>s.exitCode!==undefined).map(s=>s.exitCode),[7,0,0]);
    assert.equal(existsSync(join(report.tree!.cwd,'regression.sh')),false);
    assert.equal(readFileSync(join(report.tree!.cwd,'demo.txt'),'utf8'),'first');
    trees.add(report.tree!.cwd);
    const {id:local}=await h.w.viewHostSession(h.project.target,report.main!);
    const prompt=h.w.store.history(local).messages.find(m=>m.kind==='user')!.body;
    assert.ok(!prompt.includes(item.fixed) && !prompt.includes('historical fix'));
  }
  assert.equal(trees.size,2);
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm)?.length,3);
  assert.equal(git('status','--porcelain'),'');
  assert.equal(git('rev-parse','HEAD'),item.fixed);
  assert.deepEqual(await h.w.fixList(h.id),[]);
  await h.stopService();
  await h.start();
  assert.equal((await h.w.replayCatalog(h.id)).batches.length,1);
  assert.deepEqual(await h.w.replayResults(h.id,id),results);
});

test('历史回放排除无效对照，核对案例路径、项目、归档和授权', async t=>{
  const {h,item,plan,action} = await replayProject(t,'true');
  await assert.rejects(h.w.replayResolve(h.id,item.before,item.fixed,''),/祖先/);
  await assert.rejects(h.w.replayResolve(h.id,'--help','',''),/哈希/);
  await assert.rejects(h.w.replayResolve(h.id,item.fixed,'','../outside'),/测试文件/);
  await assert.rejects(h.w.replayResolve(h.id,item.fixed,'','missing'),/缺少/);
  await assert.rejects(h.w.replaySave(h.id,{...item,command:'false'},action.id),/已变更/);
  await assert.rejects(h.w.replaySave(h.id,{...item,expected:0},action.id),/退出码/);
  const id=randomUUID();
  const next={...item,id:randomUUID(),command:'exit 7'};
  const other=h.w.saveAction(h.id,{name:'另一条命令',id:'',command:next.command}).find(a=>a.name==='另一条命令')!;
  await h.w.replaySave(h.id,next,other.id);
  await h.w.replayArchive(h.id,next.id,true);
  const batch={...plan,cases:[item.id,next.id]};
  await assert.rejects(h.w.replayStart(h.id,id,batch),/归档/);
  assert.equal((await h.w.replayCatalog(h.id)).batches.length,0);
  await h.w.replayArchive(h.id,next.id,false);
  const client=h.connect();
  try {
    await assert.rejects(client.request('replayStart',{id,project:h.project,replayPlan:batch}),/授权/);
    await assert.rejects(client.request('replayStart',{id,project:{...h.project,cwd:join(h.project.cwd,'other')},replayPlan:batch,confirmed:true}),/项目/);
  } finally {client.close();}
  await h.w.replayStart(h.id,id,batch);
  const results=await until(async()=>{
    const runs=await h.w.replayResults(h.id,id);
    return runs.every(r=>r.phase==='closed') && runs;
  });
  assert.deepEqual(results.map(r=>r.outcome),['invalid','invalid']);
  for(const result of results){
    const report=await h.w.fixReport(h.id,result.id);
    assert.equal(report.main,undefined);
    assert.equal(report.tree,undefined);
    assert.match(report.steps.at(-1)!.detail!,/未区分/);
  }
});

test('回放区分未通过和取消排队，保留原测试退出码',async t=>{
  const {h,plan} = await replayProject(t,'sh regression.sh','fixed');
  const id=randomUUID();
  await h.w.replayStart(h.id,id,{...plan,variants:[...plan.variants,{agent:'agy',model:'',effort:''}]});
  await until(async()=> (await h.w.replayResults(h.id,id))[0].phase==='implementing');
  await h.w.replayCancel(h.id,id);
  const results=await until(async()=>{
    const runs=await h.w.replayResults(h.id,id);
    return runs.every(r=>r.phase==='closed') && runs;
  });
  assert.equal(results[0].outcome,'failed');
  const report=await h.w.fixReport(h.id,results[0].id);
  assert.deepEqual(report.steps.filter(s=>s.exitCode!==undefined).map(s=>s.exitCode),[7,0,7]);
  assert.equal(results[1].outcome,undefined);
  assert.equal((await h.w.fixReport(h.id,results[1].id)).main,undefined);
});

test('回放服务重启保留中断记录，未开始的项不再自动运行', async t=>{
  const {h,plan}=await replayProject(t,'echo start >> "$HOME/replay-starts"; sleep 1; sh regression.sh');
  const marker=join(h.project.cwd,'..','replay-starts');
  const id=randomUUID();
  const pair={...plan,variants:[...plan.variants,{agent:'agy' as const,model:'',effort:''}]};
  await h.w.replayStart(h.id,id,pair);
  await until(()=>existsSync(marker));
  await h.stopService();
  await h.start();
  await h.w.replayStart(h.id,id,pair);
  const [current,queued]=await h.w.replayResults(h.id,id);
  assert.equal(current.phase,'blocked');
  assert.equal(queued.phase,'closed');
  assert.equal(queued.outcome,undefined);
  const report=await h.w.fixReport(h.id,current.id);
  await assert.rejects(h.w.fixDecision(h.id,current.id,report.steps.length,'resume','核对'),/工作树/);
  await sleep(1300);
  assert.equal(readFileSync(marker,'utf8'),'start\n');
});

test('回放子目录项目可从多提交前的版本开始，验收临时目录独立且可清理',async t=>{
  const h=await setup(t);
  const cwd=h.project.cwd;
  const subdir=join(cwd,'测试 子目录');
  mkdirSync(subdir);
  const project=h.w.addProject({...h.project,name:'subproject',cwd:subdir});
  const git=(...args: string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const commit=(text: string)=>{
    git('add','.');
    git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm',text);
    return git('rev-parse','HEAD');
  };
  git('init','-q','-b','main');
  writeFileSync(join(cwd,'.gitignore'),'.maestro-fixture-*\n');
  writeFileSync(join(subdir,'demo.txt'),'bad');
  const before=commit('before');
  writeFileSync(join(subdir,'demo.txt'),'fixed');
  commit('change');
  writeFileSync(join(subdir,'check.sh'),'touch scratch-only; test "$(cat demo.txt)" = fixed\n');
  const fixed=commit('test');
  const version=await h.w.replayResolve(project,fixed,before,'check.sh');
  assert.equal(version.before,before);
  const command='sh check.sh';
  const [action]=h.w.saveAction(project,{id:'',name:'测试',command});
  const item={id:randomUUID(),before,fixed,tests:'check.sh',expected:1,command,
    issue:'历史样例',acceptance:'修复',scope:'demo.txt'};
  await h.w.replaySave(project,item,action.id);
  const id=randomUUID();
  await h.w.replayStart(project,id,{cases:[item.id],variants:[{agent:'codex',model:'',effort:''}],limit:1});
  const run=await until(async()=>{
    const [row]=await h.w.replayResults(project,id);
    if(row.phase==='blocked'||row.phase==='closed') assert.fail(JSON.stringify(await h.w.fixReport(project,row.id)));
    return row.phase==='passed' && row;
  });
  const report=await h.w.fixReport(project,run.id);
  assert.equal(report.reworks,1);
  assert.equal(report.baseHead,before);
  assert.equal(existsSync(join(report.tree!.cwd,'scratch-only')),false);
  assert.equal(existsSync(join(report.tree!.cwd,'check.sh')),false);
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm)?.length,2);
});

test('根因分析提取验收通过的修复和 Git 记录，保留授权、离线分析与分组校验',async t=>{
  const {h,fix,id,action}=await fixProject(t,'true');
  await h.w.fixStart(h.id,id,{...fix,issue:'ISSUE-1 根因提取示例'},action.id);
  await until(async()=> (await h.w.fixReport(h.id,id)).phase==='passed');
  const first=await h.w.causeHistory(h.id,false);
  assert.equal(first.evidence.length,1);
  assert.equal(first.evidence[0].finding.cause,'缺少次键');
  const git=(...args:string[])=>execFileSync('git',['-C',h.project.cwd,...args],{encoding:'utf8'}).trim();
  const commit=(message:string)=>git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm',message);
  writeFileSync(join(h.project.cwd,'old.txt'),'before');
  git('add','.');
  commit('feat: add feature');
  writeFileSync(join(h.project.cwd,'old.txt'),'after');
  git('add','.');
  commit('fix(api): ISSUE-2 分页修复\n\nRoot cause: sort order');
  const old='git:'+git('rev-parse','HEAD');
  const history=await h.w.causeHistory(h.id,true);
  assert.equal(history.evidence.length,2);
  assert.equal(history.evidence.find(item=>item.id===old)?.finding.cause,'sort order');
  const key=randomUUID(), ids=[old,'fix:'+id];
  const client=h.connect();
  try {
    await assert.rejects(client.request('causeAnalyze',{project:h.project,id:key,causeIds:ids,agent:'codex'}),/确认授权/);
    await assert.rejects(h.w.causeAnalyze(h.id,key,['fix:unknown'],'codex'),/不可用/);
    const session=await h.w.causeAnalyze(h.id,key,ids,'codex');
    assert.equal(await h.w.causeAnalyze(h.id,key,ids,'codex'),session);
    await assert.rejects(h.w.causeAnalyze(h.id,key,[old],'codex'),/编号/);
    await h.detach();
    const updated=await until(async()=>{
      const result=await client.request('causeHistory',{project:h.project});
      return result.analysis?.state==='completed' && result;
    }).finally(()=>h.attach());
    assert.equal(updated.evidence[0].finding.cause,'分页排序不稳定');
    assert.equal(updated.analysis?.session,session);
    assert.equal((await h.w.causeHistory(h.id,true)).evidence.find(item=>item.id===old)?.analysis,session);
    writeFileSync(join(h.project.cwd,'old.txt'),'another');
    git('add','.');
    commit('fix: 越界分组');
    await h.w.causeAnalyze(h.id,randomUUID(),['fix:'+id,'git:'+git('rev-parse','HEAD')],'agy');
    const rejected=await until(async()=>{
      const result=await h.w.causeHistory(h.id,false);
      return result.analysis?.state==='failed' && result;
    });
    assert.equal(rejected.evidence[0].analysis,session);
  } finally {client.close();}
});

test('修复引用已选经验的快照，独立回放不进入根因分析', async t=>{
  const {h,item,action,plan,git}=await replayProject(t);
  writeFileSync(join(h.project.cwd,'demo.txt'),'regression');
  git('add','demo.txt');
  git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','new regression');
  const other=h.w.addProject({...h.project,name:'other',cwd:join(h.project.cwd,'other')});
  const draft={cause:'数据竞争',keywords:'并发',prevention:'检查两个写入者的执行顺序',shared:true,applied:false};
  h.w.saveLesson(other,draft,['ticket:PRIVATE-1']);
  const option=h.w.lessonOptions(h.id)[0];
  const input={issue:'并发测试',acceptance:'检查',scope:'demo.txt',command:item.command,limit:0,agent:'codex' as const};
  const id=randomUUID();
  await h.w.fixStart(h.id,id,input,action.id,[option]);
  h.w.saveLesson(other,{...draft,shared:false,previous:option},[]);
  await assert.rejects(h.w.fixStart(h.id,randomUUID(),input,action.id,[option]),/重新选择/);
  const report=await until(async()=>{
    const data=await h.w.fixReport(h.id,id);
    return data.phase==='passed' && data;
  });
  assert.equal(report.guidance,draft.cause+'\n'+draft.prevention);
  for(const remote of [report.main!,report.reviewer!]){
    const local=await h.w.viewHostSession(h.project.target,remote);
    const prompt=h.w.store.history(local.id).messages.find(m=>m.kind==='user')!.body;
    assert.ok(prompt.includes(draft.prevention));
    assert.ok(!prompt.includes('PRIVATE-1'));
  }
  const batch=randomUUID();
  await h.w.replayStart(h.id,batch,plan);
  const trial=await until(async()=>{
    const [row]=await h.w.replayResults(h.id,batch);
    return row.phase==='passed' && row;
  });
  assert.equal((await h.w.fixReport(h.id,trial.id)).guidance,undefined);
  assert.equal((await h.w.causeHistory(h.id,false)).evidence.length,1);
});

async function batchProject(t:TestContext,command='true') {
  const {h,fix,action,id}=await fixProject(t,command);
  const base=await h.w.fixBatchBase(h.id);
  const items=[1,2,3].map(i=>({issue:'TEST-'+i,acceptance:fix.acceptance,scope:fix.scope}));
  const plan={name:'分页修复',base,parallel:1,items,agent:fix.agent,command,limit:0};
  const report=()=>h.w.fixBatchReport(h.id,id);
  return {h,action,id,plan,report};
}

test('AI 自主验收逐项核对方案、命令输出和独立复验，阻塞项不影响后续任务',async t=>{
  const {h,action,id,plan,report}=await batchProject(t);
  h.w.deleteAction(h.id,action.id);
  const items=['省略方案','错误证据','省略复验','审阅改动文件','范围不符','正常'].map(issue=>({
    issue,acceptance:'逐项验证',scope:issue==='范围不符'?'other.txt':'demo.txt',
  }));
  const fixBatch={...plan,items,agent:'agy' as const,aiAcceptance:true,command:'',parallel:2};
  const client=h.connect();
  t.after(()=>client.close());
  await assert.rejects(h.w.fixBatchStart(h.id,id,{...fixBatch,autoCheck:true},''),/集成验收/);
  await assert.rejects(h.w.fixBatchStart(h.id,id,{...fixBatch,automatic:true},''),/验收方式/);
  await assert.rejects(client.request('fixBatchPlanStart',{project:h.project,id,fixBatch:{...fixBatch,automatic:true},confirmed:true}),/逐项规划/);
  await assert.rejects(client.request('fixBatchAutoStart',{project:h.project,id,fixBatch:{...fixBatch,autoCheck:true},confirmed:true}),/授权/);
  await assert.rejects(client.request('fixBatchStartAI',{project:h.project,id,fixBatch:{...fixBatch,command:'true'},confirmed:true}),/运行设置/);
  await h.w.fixBatchStart(h.id,id,fixBatch,'');
  const result=await until(async()=>{
    const row=await report();
    return row.completed+row.blocked===items.length && row;
  });
  assert.equal(result.aiAcceptance,true);
  assert.equal(result.checkCommand,'');
  assert.equal(result.checks?.length,0);
  assert.deepEqual(result.items.map(row=>row.phase),['blocked','blocked','blocked','blocked','blocked','passed'],JSON.stringify(result.items));
  for (const [i,reason] of [/验收方案/,/修复后输出/,/复核输出/,/内容发生变化/,/授权路径/].entries()) {
    assert.match(result.items[i].reason!,reason);
  }
  assert.deepEqual(result.items[5].paths,['demo.txt']);
  await assert.rejects(h.w.fixBatchCheck(h.id,id,randomUUID(),result.items.slice(0,2).map(item=>item.id),'true'),/原始验收命令/);
});

test('批量修复校验整批授权和版本，重复请求只创建一批，离线时跳过阻塞项并固定基准',async t=>{
  const {h,action,id,plan,report}=await batchProject(t);
  const client=h.connect();
  t.after(()=>client.close());
  const start=()=>h.w.fixBatchStart(h.id,id,plan,action.id);
  const git=(...args:string[])=>execFileSync('git',args,{cwd:h.project.cwd,encoding:'utf8'}).trim();
  assert.equal(plan.base.head,git('rev-parse','HEAD'));
  await assert.rejects(client.request('fixBatchStart',{id,fixBatch:plan,project:h.project}),/授权/);
  await assert.rejects(h.w.fixBatchStart(h.id,id,{...plan,command:'false'},action.id),/变更/);
  await assert.rejects(h.w.fixBatchStart(h.id,id,{...plan,parallel:4},action.id),/并发/);
  await assert.rejects(h.w.fixBatchStart(h.id,id,{...plan,base:{...plan.base,head:'a'.repeat(40)}},action.id),/基准/);
  plan.items[2].scope='../private';
  await assert.rejects(start(),/第 3 项/);
  assert.deepEqual(await h.w.fixBatches(h.id),[]);
  assert.deepEqual(await h.w.fixList(h.id),[]);
  plan.items[2].scope='demo.txt';
  plan.items[0].acceptance='缺少结论';
  assert.deepEqual(await Promise.all([start(),start()]),[id,id]);
  await assert.rejects(h.w.fixBatchStart(h.id,id,{...plan,name:'另一个批次'},action.id),/编号/);
  const first=await report();
  assert.equal(first.queued,2);
  assert.equal(first.total,3);
  assert.equal(first.items[0].batch,id);
  assert.ok(!('command' in first.items[0]));
  const other={...h.project,cwd:h.project.cwd+'-other'};
  await assert.rejects(client.request('fixBatchReport',{project:other,id}),/没有该批次/);
  await assert.rejects(client.request('fixBatchChange',{project:other,id,revision:first.revision,key:'cancel',confirmed:true}),/批次已变化/);
  await h.w.fixBatchChange(h.id,id,first.revision,'pause');
  await assert.rejects(h.w.fixBatchChange(h.id,id,first.revision,'cancel'),/批次已变化/);
  git('checkout','-q','-b','other');
  writeFileSync(join(h.project.cwd,'another.txt'),'next');
  git('add','another.txt');
  git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','new base');
  assert.equal(await start(),id);
  const blocked=await until(async()=>{const row=await report();return row.blocked===1 && row;});
  assert.equal(blocked.queued,2);
  assert.equal(blocked.paused,true);
  assert.match(blocked.items[0].reason!,/结论/);
  await h.w.fixBatchChange(h.id,id,blocked.revision,'resume');
  const failed=await h.w.fixReport(h.id,first.items[0].id);
  await assert.rejects(h.w.fixDecision(h.id,failed.id,failed.steps.length,'resume','核对完成'),/并发/);
  await h.detach();
  const result=await until(async()=>{
    const row=await client.request('fixBatchReport',{project:h.project,id});
    return row.completed===2 && row;
  }).finally(()=>h.attach());
  assert.deepEqual(result.items.map(item=>item.phase),['blocked','passed','passed']);
  assert.deepEqual(result.items[1].paths,['demo.txt']);
  const last=await h.w.fixReport(h.id,result.items[2].id);
  assert.equal(last.baseHead,plan.base.head);
  assert.equal(last.tree!.base,'refs/heads/main');
  assert.notEqual(last.tree!.cwd,failed.tree!.cwd);
  assert.ok(!existsSync(join(last.tree!.cwd,'another.txt')));
  await h.w.fixDecision(h.id,failed.id,failed.steps.length,'close');
  assert.equal((await h.w.fixBatches(h.id))[0].completed,3);
  assert.equal((await h.w.causeHistory(h.id,false)).evidence.length,2);
});

test('批量修复并行执行，聚合两轮审批，取消排队不停止已运行的任务',async t=>{
  const {h,action,id,plan,report}=await batchProject(t);
  plan.parallel=2;
  plan.items[0].acceptance='审批后检查回归测试';
  plan.items[1].acceptance='审批后核对范围';
  await h.w.fixBatchStart(h.id,id,plan,action.id);
  const active=await until(async()=>{const row=await report();return row.items.filter(item=>item.waiting).length===2 && row;});
  assert.equal(active.queued,1);
  await h.w.fixBatchChange(h.id,id,active.revision,'cancel');
  for(const answer of ['yes','allow']){
    const stage=answer==='yes'?'implementing':'reviewing';
    const row=await until(async()=>{const data=await report();return data.items.filter(item=>item.phase===stage && item.waiting).length===2 && data;});
    for(const item of row.items.slice(0,2)){
      const local=await h.w.viewHostSession(h.project.target,item.waiting!);
      const request=await h.matches(local.id,s=>s.state==='waiting' && s.requests[0]);
      await h.w.answer({id:local.id,key:request.key,answer});
    }
  }
  const done=await until(async()=>{const row=await report();return row.completed===3 && row;});
  assert.deepEqual(done.items.map(item=>item.phase),['passed','passed','closed']);
  assert.deepEqual(done.items.map(item=>item.interventions),[2,2,0]);
  const canceled=await h.w.fixReport(h.id,done.items[2].id);
  assert.equal(canceled.tree,undefined);
  assert.match(canceled.steps.at(-1)!.detail!,/取消排队/);
});

test('批量修复重启后保留队列，显式恢复派发才会执行剩余任务',async t=>{
  const {h,action,id,plan,report}=await batchProject(t,'echo ran >> "$HOME/counter"; sleep 1');
  plan.items.pop();
  const counter=join(h.project.cwd,'..','counter');
  await h.w.fixBatchStart(h.id,id,plan,action.id);
  await until(()=>existsSync(counter));
  await h.stopService();
  await h.start();
  const recover=await report();
  assert.equal(recover.paused,true);
  assert.deepEqual(recover.items.map(item=>item.phase),['blocked','queued']);
  await h.w.fixBatchStart(h.id,id,plan,action.id);
  assert.equal((await report()).queued,1);
  await h.w.fixBatchChange(h.id,id,recover.revision,'resume');
  const done=await until(async()=>{const row=await report();return row.completed===1 && row;});
  assert.deepEqual(done.items.map(item=>item.phase),['blocked','passed']);
  assert.equal(readFileSync(counter,'utf8'),'ran\nran\n');
});

async function integrationProject(t:TestContext,command:string) {
  const batch=await batchProject(t,command);
  const {h,plan}=batch;
  const git=(...args:string[])=>execFileSync('git',args,{cwd:h.project.cwd,encoding:'utf8'}).trim();
  const original='first-line\nmiddle\nlast-line\n';
  writeFileSync(join(h.project.cwd,'demo.txt'),original);
  git('add','demo.txt');
  git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','fixture');
  plan.base=await h.w.fixBatchBase(h.id);
  plan.parallel=2;
  plan.items.pop();
  for(const [i,item] of plan.items.entries()){
    item.acceptance=i===0?'集成样例首行':'集成样例末行';
    item.scope='demo.txt\n'+(i===0?'first.txt':'last.txt');
  }
  return {...batch,git,original};
}

test('集成验收在全批通过后离线合并同一文件和新文件，原始工作树和分支不变',async t=>{
  const command='if [ -f first.txt ] && [ -f last.txt ]; then grep changed-first demo.txt && grep changed-last demo.txt && cat first.txt last.txt || exit 31; echo combined >> "$HOME/check-log"; fi';
  const {h,id,action,plan,original,git,report}=await integrationProject(t,command);
  const client=h.connect();
  t.after(()=>client.close());
  const auto={...plan,autoCheck:true};
  await assert.rejects(client.request('fixBatchStart',{project:h.project,id,fixBatch:auto,confirmed:true}),/授权/);
  await h.w.fixBatchStart(h.id,id,auto,action.id);
  const waiting=await report();
  assert.equal(waiting.checks?.[0].state,'waiting');
  assert.equal(waiting.checkCommand,command);
  await h.detach();
  const done=await until(async()=>{
    const data=await client.request('fixBatchReport',{project:h.project,id});
    return !!data.checks?.[0].ended && data;
  }).finally(()=>h.attach());
  const result=done.checks![0];
  assert.equal(result.state,'passed',JSON.stringify(result));
  assert.deepEqual(result.sources,done.items.map(item=>item.id));
  assert.equal(result.automatic,true);
  assert.equal(result.count,3);
  assert.equal(done.checkState,'passed');
  assert.equal(done.checkSize,2);
  assert.equal(result.exitCode,0);
  assert.equal(result.fingerprint?.length,64);
  assert.match(result.output!,/changed-first\nchanged-last\nonetwo/);
  await h.w.fixBatchStart(h.id,id,auto,action.id);
  assert.equal((await report()).checks?.length,1);
  assert.equal(readFileSync(join(h.project.cwd,'..','check-log'),'utf8'),'combined\n');
  assert.equal(readFileSync(join(h.project.cwd,'demo.txt'),'utf8'),original);
  assert.equal(git('status','--porcelain'),'');
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm)?.length,3);
  for(const [i,item] of done.items.entries()){
    const fix=await h.w.fixReport(h.id,item.id);
    assert.equal(readFileSync(join(fix.tree!.cwd,'demo.txt'),'utf8'),i===0?original.replace('first-line','changed-first'):original.replace('last-line','changed-last'));
    assert.equal(existsSync(join(fix.tree!.cwd,i===0?'last.txt':'first.txt')),false);
  }
});

test('集成验收要求明确授权，按批次验证来源并去重，单项通过但组合失败会保留退出码',async t=>{
  const command='if [ -f first.txt ] && [ -f last.txt ]; then echo regression; sleep 0.5; exit 17; fi';
  const {h,id,plan,action,report}=await integrationProject(t,command);
  await h.w.fixBatchStart(h.id,id,plan,action.id);
  const items=await until(async()=>{const data=await report();return data.completed===2 && data.items;});
  const ids=items.map(item=>item.id);
  const client=h.connect();
  t.after(()=>client.close());
  assert.deepEqual((await report()).checks,[]);
  const op=randomUUID();
  const start=(sources=ids)=>h.w.fixBatchCheck(h.id,id,op,sources,command);
  await assert.rejects(client.request('fixBatchCheck',{project:h.project,id,operation:op,checkIds:ids,message:{text:command}}),/授权/);
  await assert.rejects(h.w.fixBatchCheck(h.id,id,op,ids,'false'),/命令/);
  await assert.rejects(start([ids[0],randomUUID()]),/不属于/);
  await assert.rejects(start([ids[0],ids[0]]),/重复/);
  await assert.rejects(start([ids[0]]),/两项/);
  await assert.rejects(client.request('fixBatchCheck',{project:{...h.project,cwd:h.project.cwd+'other'},id,operation:op,checkIds:ids,message:{text:command},confirmed:true}),/项目/);
  assert.deepEqual(await Promise.all([start(),start(ids.toReversed())]),[op,op]);
  await assert.rejects(h.w.fixBatchCheck(h.id,id,randomUUID(),ids,command),/正在集成/);
  const failed=await until(async()=>{const data=await report();return !!data.checks?.[0]?.ended && data;});
  assert.equal(failed.checks!.length,1);
  assert.equal(failed.checks![0].state,'failed',JSON.stringify(failed.checks));
  assert.equal(failed.checks![0].exitCode,17);
  assert.match(failed.checks![0].output!,/regression/);
  assert.ok(failed.items.every(item=>item.phase==='passed'));
  const first=await h.w.fixReport(h.id,ids[0]);
  writeFileSync(join(first.tree!.cwd,'first.txt'),'changed after review');
  const newID=await h.w.fixBatchCheck(h.id,id,randomUUID(),ids,command);
  const stale=await until(async()=>{const row=(await report()).checks?.[0];return row?.id===newID && !!row.ended && row;});
  assert.equal(stale.state,'stale');
  assert.equal(stale.source,ids[0]);
  assert.equal(stale.exitCode,undefined);
  assert.equal(await start(),op);
  assert.equal((await report()).checks?.length,2);
});

test('集成验收发现真实冲突时不运行命令，撤销自动验收后仍可手动选择已通过的修复',async t=>{
  const command='echo once >> "$HOME/log-check"';
  const {h,id,plan,action,report}=await integrationProject(t,command);
  plan.items.push({issue:'TEST-3',scope:'demo.txt',acceptance:'标准修复'});
  await h.w.fixBatchStart(h.id,id,{...plan,autoCheck:true},action.id);
  const waiting=(await report()).checks![0];
  await h.w.fixBatchSkipCheck(h.id,id,waiting.id);
  await assert.rejects(h.w.fixBatchSkipCheck(h.id,id,waiting.id),/刷新/);
  const done=await until(async()=>{const data=await report();return data.completed===3 && data;});
  assert.equal(done.checks![0].state,'skipped');
  const ids=[done.items[0].id,done.items[2].id];
  const op=await h.w.fixBatchCheck(h.id,id,randomUUID(),ids,command);
  const conflict=await until(async()=>{const row=(await report()).checks?.[0];return row?.id===op && !!row.ended && row;});
  assert.equal(conflict.state,'conflict',JSON.stringify(conflict));
  assert.deepEqual(conflict.conflicts,['demo.txt']);
  assert.equal(conflict.exitCode,undefined);
  const [summary]=await h.w.fixBatches(h.id);
  assert.equal(summary.checkState,'conflict');
  assert.equal(summary.checkSize,2);
  assert.equal(readFileSync(join(h.project.cwd,'..','log-check'),'utf8'),'once\nonce\nonce\n');
});

test('集成验收期间改动受验内容会使结果失效，服务重启后不重放验收命令',async t=>{
  const command='if [ -f first.txt ] && [ -f last.txt ]; then echo run >> "$HOME/combined"; if [ -f "$HOME/wait" ]; then sleep 1; else echo tampered > demo.txt; fi; fi';
  const {h,id,plan,action,report}=await integrationProject(t,command);
  const counter=join(h.project.cwd,'..','combined');
  await h.w.fixBatchStart(h.id,id,{...plan,autoCheck:true},action.id);
  const completed=await until(async()=>{const row=await report();return !!row.checks?.[0]?.ended && row;});
  assert.equal(completed.checkState,'invalid');
  assert.match(completed.checks![0].detail!,/内容发生变化/);
  const ids=completed.items.map(i=>i.id);
  writeFileSync(join(h.project.cwd,'..','wait'),'');
  const operation=await h.w.fixBatchCheck(h.id,id,randomUUID(),ids,command);
  await until(()=>readFileSync(counter,'utf8')==='run\nrun\n');
  await h.stopService();
  await h.start();
  const recovery=await report();
  assert.equal(recovery.checks![0].state,'interrupted');
  assert.equal(recovery.checks![1].state,'invalid');
  assert.equal(await h.w.fixBatchCheck(h.id,id,operation,ids,command),operation);
  await sleep(1250);
  assert.equal(readFileSync(counter,'utf8'),'run\nrun\n');
  assert.equal((await report()).checks?.length,2);
});

test('集成验收只自动处理全批通过的修复，阻塞项关闭后仍能验收其余任务',async t=>{
  const {h,id,plan,action,report}=await integrationProject(t,'true');
  plan.items.push({issue:'TEST-3',acceptance:'缺少结论',scope:'demo.txt'});
  await h.w.fixBatchStart(h.id,id,{...plan,autoCheck:true},action.id);
  const current=await until(async()=>{const row=await report();return row.completed===2 && row.blocked===1 && row;});
  assert.equal(current.checkState,'waiting');
  const invalid=current.items.map(item=>item.id);
  await assert.rejects(h.w.fixBatchCheck(h.id,id,randomUUID(),invalid,'true'),/未通过/);
  const blocked=await h.w.fixReport(h.id,invalid[2]);
  await h.w.fixDecision(h.id,blocked.id,blocked.steps.length,'close');
  assert.equal((await report()).checkState,'skipped');
  const op=await h.w.fixBatchCheck(h.id,id,randomUUID(),invalid.slice(0,2),'true');
  const partial=await until(async()=>{const row=await report();return row.checks?.[0].id===op && !!row.checks[0].ended && row;});
  assert.equal(partial.checkState,'passed');
  assert.equal(partial.checkSize,2);
  assert.equal(partial.total,3);
});

test('交付工作树移动失败后回收分支，可用相同编号重试',async t=>{
  interceptGit(t,`if test "$3 $4" = "worktree move" && ! test -f "$HOME/move-failed"; then
    basename "$6" > "$HOME/move-failed"
    echo "move failed" >&2
    exit 1
  fi`);
  const {h,id,action,plan,git,report}=await integrationProject(t,'true');
  await h.w.fixBatchStart(h.id,id,{...plan,autoCheck:true,autoDeliver:true},action.id);
  const check=await until(async()=>{const item=(await report()).checks?.[0];return item?.delivery?.state==='failed' && item;});
  assert.match(check.delivery!.detail!,/move failed/);
  const treeId=readFileSync(join(h.project.cwd,'..','move-failed'),'utf8').trim();
  assert.equal(git('branch','--list','maestro/'+treeId),'');
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm)?.length,3);
  assert.equal(await h.w.fixBatchDeliver(h.id,id,check.id,check.fingerprint!),treeId);
  const ready=await until(async()=>{const item=(await report()).checks![0].delivery!;return item.state!=='creating' && item;});
  assert.equal(ready.state,'ready',JSON.stringify(ready));
  assert.equal(ready.tree!.id,treeId);
});

test('批量归档在签署提交前拒绝超长授权范围，仍可取消归档后提交',async t=>{
  const {h,id,action,plan,git,report}=await integrationProject(t,'true');
  git('config','user.name','Test');
  git('config','user.email','test@invalid');
  for(const item of plan.items)item.scope+='\n'+item.issue+'/src'.repeat(300);
  await h.w.fixBatchStart(h.id,id,{...plan,autoCheck:true,autoDeliver:true},action.id);
  const check=await until(async()=>{const c=(await report()).checks?.[0];return c?.delivery?.state==='ready' && c;});
  const preview=await h.w.shipPreview(h.id,check.id,true);
  await assert.rejects(h.w.shipStart(h.id,check.id,true,preview.snapshot.fingerprint,{...preview,archive:true}),/2000/);
  assert.deepEqual(await h.w.shipList(h.id),[]);
  await h.w.shipStart(h.id,check.id,true,preview.snapshot.fingerprint,{...preview,archive:false});
  await until(async()=>(await h.w.shipList(h.id))[0]?.state==='done');
});

for(const length of [3300,4100]){
  test('批量交付归档保留每个任务的完整验收条件 '+length,async t=>{
    const {h,id,action,plan,git,report}=await integrationProject(t,'true');
    git('config','user.name','Test');
    git('config','user.email','test@invalid');
    for(const item of plan.items){
      item.acceptance+='条件开始'+'验'.repeat(length)+'条件结束';
      item.scope+='\n'+'src/'.repeat(300)+'lib';
    }
    const expected=plan.items.map(item=>item.issue+' '+item.acceptance).join('\n');
    await h.w.fixBatchStart(h.id,id,{...plan,autoCheck:true,autoDeliver:true},action.id);
    const check=await until(async()=>{const item=(await report()).checks?.[0];return item?.delivery?.state==='ready' && item;});
    const preview=await h.w.shipPreview(h.id,check.id,true);
    await h.w.shipStart(h.id,check.id,true,preview.snapshot.fingerprint,{...preview,push:false,archive:true});
    await until(async()=>(await h.w.shipList(h.id))[0]?.state==='done');
    const [saved]=(await h.w.replayCatalog(h.id)).cases;
    assert.equal(saved.scope.split('\n').length,4);
    assert.equal(saved.acceptance.length,expected.length);
    assert.equal(saved.acceptance,expected);
    if(length===4100){
      const trial={cases:[saved.id],variants:[{agent:plan.agent,model:'',effort:''}],limit:0};
      await assert.rejects(h.w.replayStart(h.id,randomUUID(),trial),/验收条件.*8000/);
      assert.equal((await h.w.replayCatalog(h.id)).batches.length,0);
    }
  });
}

test('交付工作树在全批集成验收通过后离线创建，支持会话审阅和复核，重复请求不会覆盖文件',async t=>{
  const previousPath=process.env.PATH;
  process.env.PATH=dir+':'+previousPath;
  t.after(()=>{process.env.PATH=previousPath;});
  const cmd='if [ -f first.txt ] && [ -f last.txt ]; then echo ok >> "$HOME/delivery-log"; fi';
  const {h,id,action,plan,original,git,report}=await integrationProject(t,cmd);
  const client=h.connect();
  t.after(()=>client.close());
  const auto={...plan,autoCheck:true,autoDeliver:true};
  await assert.rejects(h.w.fixBatchStart(h.id,id,{...auto,autoCheck:false},action.id),/授权/);
  await assert.rejects(client.request('fixBatchAutoStart',{project:h.project,id,fixBatch:auto,confirmed:true}),/授权/);
  await h.w.fixBatchStart(h.id,id,auto,action.id);
  assert.equal((await report()).checks?.[0].delivery?.state,'waiting');
  await h.detach();
  const check=await until(async()=>{
    const row=await client.request('fixBatchReport',{project:h.project,id});
    const item=row.checks![0];
    return item.delivery && !['waiting','creating'].includes(item.delivery.state) && item;
  }).finally(()=>h.attach());
  const delivery=check.delivery!;
  assert.equal(delivery.state,'ready',JSON.stringify(delivery));
  assert.equal(check.state,'passed');
  const tree=delivery.tree!;
  assert.equal(tree.branch,'maestro/'+tree.id);
  assert.equal(tree.base,plan.base.branch);
  assert.equal(execFileSync('git',['rev-parse','HEAD'],{cwd:tree.cwd,encoding:'utf8'}).trim(),plan.base.head);
  assert.equal(readFileSync(join(tree.cwd,'demo.txt'),'utf8'),'changed-first\nmiddle\nchanged-last\n');
  assert.equal(readFileSync(join(tree.cwd,'first.txt'),'utf8'),'one');
  assert.equal(readFileSync(join(tree.cwd,'last.txt'),'utf8'),'two');
  assert.equal(readFileSync(join(h.project.cwd,'demo.txt'),'utf8'),original);
  assert.equal(git('status','--porcelain'),'');
  assert.equal(readFileSync(join(h.project.cwd,'..','delivery-log'),'utf8'),'ok\n');
  const opened=await h.w.viewHostSession(h.project.target,delivery.session!);
  assert.equal(opened.projectId,h.id);
  assert.equal(h.w.store.tree(opened.id)?.id,tree.id);
  assert.equal(h.w.store.session(opened.id).nativeId,null);
  assert.deepEqual((await h.w.reviewFiles(opened.id)).files.sort(),['demo.txt','first.txt','last.txt']);
  assert.match(await h.w.reviewDiff(opened.id,'','demo.txt'),/changed-last/);
  const note=h.w.store.history(opened.id).messages.find(item=>item.kind==='notice');
  assert.ok(note?.body.includes(check.fingerprint!));
  assert.equal((await h.w.fixBatches(h.id))[0].deliveryState,'ready');
  const verify=()=>h.w.fixDeliveryVerify(h.id,id,check.id,check.fingerprint!);
  assert.equal(await verify(),true);
  writeFileSync(join(tree.cwd,'demo.txt'),'hand edit');
  await assert.rejects(verify(),/交付内容/);
  await h.w.fixBatchStart(h.id,id,auto,action.id);
  assert.equal(await h.w.fixBatchDeliver(h.id,id,check.id,check.fingerprint!),tree.id);
  assert.equal(readFileSync(join(tree.cwd,'demo.txt'),'utf8'),'hand edit');
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm)?.length,4);
});

test('交付工作树只取手动验收选中的修复，校验授权、项目和内容，验证失败可安全重试',async t=>{
  const {h,id,action,plan,git,report,original}=await integrationProject(t,'true');
  plan.items.push({issue:'TEST-3',scope:'demo.txt',acceptance:'标准修复'});
  await h.w.fixBatchStart(h.id,id,plan,action.id);
  const all=await until(async()=>{const row=await report();return row.completed===3 && row;});
  const ids=all.items.slice(0,2).map(i=>i.id);
  const op=await h.w.fixBatchCheck(h.id,id,randomUUID(),ids,plan.command);
  const check=await until(async()=>{const row=(await report()).checks?.[0];return !!row?.ended && row;});
  assert.equal(check.state,'passed');
  assert.equal(check.delivery,undefined);
  const fingerprint=check.fingerprint!;
  const client=h.connect();
  t.after(()=>client.close());
  const params={project:h.project,id,operation:op,key:fingerprint};
  await assert.rejects(client.request('fixBatchDeliver',params),/授权/);
  await assert.rejects(client.request('fixBatchDeliver',{...params,confirmed:true,project:{...h.project,cwd:h.project.cwd+'other'}}),/本批次/);
  await assert.rejects(h.w.fixBatchDeliver(h.id,id,op,'0'.repeat(64)),/验收内容/);
  await assert.rejects(h.w.fixBatchDeliver(h.id,randomUUID(),op,fingerprint),/本批次/);
  const first=await h.w.fixReport(h.id,ids[0]);
  const file=join(first.tree!.cwd,'first.txt');
  writeFileSync(file,'unverified');
  const deliver=()=>h.w.fixBatchDeliver(h.id,id,op,fingerprint);
  const intended=await deliver();
  const failed=await until(async()=>{const d=(await report()).checks?.[0].delivery;return d?.state==='failed' && d;});
  assert.match(failed.detail!,/工作树/);
  assert.equal(git('branch','--list','maestro/'+intended),'');
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm)?.length,4);
  writeFileSync(file,'one');
  git('checkout','-qb','newer');
  writeFileSync(join(h.project.cwd,'new.txt'),'from a later version');
  git('add','new.txt');
  git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','newer');
  assert.deepEqual(await Promise.all([deliver(),deliver()]),[intended,intended]);
  const ready=await until(async()=>{const d=(await report()).checks?.[0].delivery;return d?.state!=='creating' && d;});
  assert.equal(ready.state,'ready',JSON.stringify(ready));
  const tree=ready.tree!;
  assert.equal(tree.id,intended);
  assert.ok(!existsSync(join(tree.cwd,'new.txt')));
  assert.equal(readFileSync(join(tree.cwd,'demo.txt'),'utf8'),'changed-first\nmiddle\nchanged-last\n');
  const session=await h.w.viewHostSession(h.project.target,ready.session!);
  const notice=h.w.store.history(session.id).messages.find(item=>item.kind==='notice')!;
  assert.match(notice.body,/2\/3/);
  assert.doesNotMatch(notice.body,/TEST-3/);
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm)?.length,5);
  await h.stopService();
  await h.start();
  assert.equal(await deliver(),intended);
  assert.equal((await report()).checks![0].delivery!.session,ready.session);
  h.w.archiveTree(tree.id,true);
  await assert.rejects(h.w.cleanTree(tree.id,await h.w.inspectTree(tree.id)),/尚有文件/);
  writeFileSync(join(tree.cwd,'demo.txt'),original);
  rmSync(join(tree.cwd,'first.txt'));
  rmSync(join(tree.cwd,'last.txt'));
  await h.w.cleanTree(tree.id,await h.w.inspectTree(tree.id));
  assert.equal((await report()).checks![0].delivery!.state,'cleaned');
  await assert.rejects(deliver(),/已清理/);
});

test('交付工作树不为集成验收失败的结果创建分支',async t=>{
  const {h,id,action,plan,git,report}=await integrationProject(t,'test ! -f first.txt || test ! -f last.txt');
  await h.w.fixBatchStart(h.id,id,{...plan,autoCheck:true,autoDeliver:true},action.id);
  const item=await until(async()=>{const row=(await report()).checks?.[0];return !!row?.ended && row;});
  assert.equal(item.state,'failed');
  assert.equal(item.delivery?.state,'skipped');
  await assert.rejects(h.w.fixBatchDeliver(h.id,id,item.id,item.fingerprint!),/已通过/);
  assert.equal(git('worktree','list','--porcelain').match(/^worktree /gm)?.length,3);
});

test('发布分支创建后清理失败，重启后复用已签署提交',async t=>{
  interceptGit(t,`if test "$3 $4" = "worktree remove" && ! test -e "$HOME/cleanup-failed"; then
    touch "$HOME/cleanup-failed"
    echo "cleanup failed" >&2
    exit 1
  fi`);
  const {h,fix,id,action}=await fixProject(t,'true');
  const git=(...args:string[])=>execFileSync('git',args,{cwd:h.project.cwd,encoding:'utf8'}).trim();
  git('config','user.name','Fixture');
  git('config','user.email','test@invalid');
  await h.w.fixStart(h.id,id,fix,action.id);
  await until(async()=>(await h.w.fixReport(h.id,id)).phase==='passed');
  const preview=await h.w.shipPreview(h.id,id,false);
  await h.w.shipStart(h.id,id,false,preview.snapshot.fingerprint,{...preview,archive:true,push:false});
  const stopped=await until(async()=>{const [row]=await h.w.shipList(h.id);return row.stopped&&row;});
  assert.equal(stopped.state,'commit');
  assert.match(stopped.detail,/cleanup failed/);
  const commit=git('rev-parse','refs/heads/'+preview.branch);
  await h.stopService();
  await h.start();
  await h.w.shipControl(h.id,id,stopped.updated,'continue');
  const final=await until(async()=>{const [row]=await h.w.shipList(h.id);return (row.stopped||row.state==='done')&&row;});
  assert.equal(final.state,'done',final.detail);
  assert.equal(final.commit,commit);
  assert.equal(git('rev-parse','refs/heads/'+preview.branch),commit);
  assert.equal((await h.w.replayCatalog(h.id)).cases[0].fixed,commit);
});

test('发布链路在隔离远端签署提交、创建 MR、按 CI 与讨论自动返修并复核新版本',async t=>{
  const {h,fix,id,action}=await fixProject(t,'test "$(cat demo.txt)" != first');
  fix.limit=0;
  const root=join(h.project.cwd,'..');
  const git=(...args:string[])=>execFileSync('git',args,{cwd:h.project.cwd,encoding:'utf8'}).trim();
  git('config','user.name','Fixture');
  git('config','user.email','test@invalid');
  git('init','-q','--bare',join(root,'remote.git'));
  git('push','-q',join(root,'remote.git'),'HEAD:refs/heads/main','HEAD:refs/heads/stable');
  const bridge=join(root,'bridge.sh');
  writeFileSync(bridge,'#!/bin/sh\ncase "$*" in *git-upload-pack*) exec git-upload-pack "$HOME/remote.git";; *git-receive-pack*) exec git-receive-pack "$HOME/remote.git";; *) exit 1;; esac\n',{mode:0o700});
  git('config','core.sshCommand',quote(bridge));
  git('remote','add','origin','git@gitlab.example.com:team/repo.git');
  writeFileSync(join(root,'release-fixture.py'),`
import subprocess, sys, json
from pathlib import Path
home=Path.home()
log=home/'writes'
def git(*args):
    return subprocess.check_output(['git','-C',str(home/'remote.git'),*args]).decode().strip()
method=sys.argv[5]
endpoint=sys.argv[-1]
if method!='GET':
    with log.open('a') as output:
        print(method,endpoint,file=output)
    payload=json.load(sys.stdin)
if endpoint=='projects/team%2Frepo':
    if (home/'reject-first-push').exists():
        sys.exit(1)
    print(json.dumps(dict(id=9,default_branch='main')))
    sys.exit(0)
ref=git('for-each-ref','--format=%(refname:short)','refs/heads/maestro-release')
head=git('rev-parse',ref)
base=git('rev-list','--max-parents=0',ref)
fixed=git('show',head+':demo.txt')=='ci-fixed'
info=dict(iid=1,title='test',state='opened',source_branch=ref,target_branch='stable',sha=head,
          web_url='https://gitlab.example.com/team/repo/-/merge_requests/1',source_project_id=9,
          changes_count='1',diff_refs=dict(head_sha=head,base_sha=base),
          head_pipeline=dict(id=11,sha=head,status='success' if fixed else 'failed'))
threads={'ab':5,'cd':7}
def discussion(key):
    notes=[dict(id=threads[key],resolvable=True,resolved=(home/('resolved-'+key)).exists(),body='远端返修样例 $demo',
                position=dict(new_path='demo.txt',new_line=threads[key]+10))]
    if (home/('posted-'+key)).exists():notes.append(json.loads((home/('posted-'+key)).read_text()))
    if key=='cd' and (home/'new-reply').exists():notes.append(dict(id=10,body='新增意见'))
    return dict(id=key,notes=notes)
if '/merge_requests?' in endpoint: result=[]
elif endpoint.endswith('/notes'):
    assert head in payload['body']
    key=endpoint.split('/')[-2]
    result=dict(id=threads[key]+1,body=payload['body'],author=dict(id=18,username='fixture'))
    with (home/('posted-'+key)).open('x') as posted:json.dump(result,posted)
elif '/discussions/' in endpoint:
    key=endpoint.split('/')[-1]
    if method=='PUT':
        if key=='cd' and not (home/'failed-put').exists():
            (home/'failed-put').touch()
            sys.exit(1)
        (home/('resolved-'+key)).touch(exist_ok=False)
    result=discussion(key)
elif '/discussions?' in endpoint:result=[discussion(key) for key in threads]
elif '/diffs?' in endpoint:result=[dict(new_path='demo.txt')]
elif '/statuses?' in endpoint:
    result=[dict(name='unit',sha=head,ref=ref,pipeline_id=11,status='success' if fixed else 'failed'),
            dict(name='deploy',sha=head,ref=ref,pipeline_id=11,status='skipped')]
    if fixed:
        ci=json.loads((home/'.config/maestro/jenkins.json').read_text())['url']
        result.append(dict(name='old-build',sha=head,ref=ref,pipeline_id=11,status='failed',target_url=ci+'/job/unit/1/console'))
        result.extend([dict(name='other-branch',sha=head,ref='other',pipeline_id=12,status='failed'),
                       dict(name='old-pipeline',sha=head,ref=ref,pipeline_id=10,status='failed')])
elif '/jobs?' in endpoint:result=[dict(name='unit',commit=dict(id=head),failure_reason='script_failure')]
else:
    if method=='GET' and (home/'closed').exists():info['state']='closed'
    result=info
print(json.dumps(result))
`);
  await h.w.fixStart(h.id,id,fix,action.id);
  const decision=await until(async()=>{const run=await h.w.fixReport(h.id,id);return run.phase==='blocked'&&run;});
  await h.w.fixDecision(h.id,id,decision.steps.length,'resume','必须保留既有排序');
  await until(async()=>(await h.w.fixReport(h.id,id)).phase==='passed');
  const preview=await h.w.shipPreview(h.id,id,false);
  assert.equal(preview.repo,'gitlab.example.com/team/repo');
  assert.deepEqual(preview.paths,['demo.txt']);
  const builds:string[]=[];
  const queueReads:number[]=[];
  let queued=true;
  let running=true;
  const ci=createServer((req,res)=>{
    if (req.method==='POST'){
      let data='';
      req.on('data',chunk=>data+=chunk);
      req.on('end',()=>{
        const sha=new URLSearchParams(data).get('GIT_COMMIT')!;
        builds.push(sha);
        res.writeHead(201,{Location:base+'/queue/item/'+(100+builds.length)+'/'}).end();
      });
      return;
    }
    const queue=req.url?.match(/^\/queue\/item\/(\d+)\/api\//);
    if(queue){
      const id=Number(queue[1]);
      queueReads.push(id);
      const number=id-100;
      const executable=number===2 && queued?undefined:{number,url:base+'/job/unit/'+number+'/'};
      return res.end(JSON.stringify({id,cancelled:false,executable}));
    }
    const number=Number(req.url?.match(/^\/job\/unit\/(\d+)\/api\//)?.[1]);
    if(!number)return res.writeHead(404).end();
    res.end(JSON.stringify({number,queueId:number+100,building:number===2 && running,result:'SUCCESS',
      actions:[{lastBuiltRevision:{SHA1:builds[number-1]}}]}));
  });
  ci.listen(0,'127.0.0.1');
  await once(ci,'listening');
  t.after(()=>{ci.close();});
  const address=ci.address();
  assert.ok(address&&typeof address==='object');
  const base='http://127.0.0.1:'+address.port;
  mkdirSync(join(root,'.config/maestro'),{recursive:true});
  writeFileSync(join(root,'.config/maestro/jenkins.json'),JSON.stringify({url:base}),{mode:0o600});
  const policy={...preview,target:'stable',push:true,archive:true,review:true,reply:true,resolve:true,limit:1,jenkins:base+'/job/unit/',trigger:true};
  await assert.rejects(h.w.shipStart(h.id,id,false,'bad',policy),/发布内容/);
  await assert.rejects(h.w.shipStart(h.id,id,false,preview.snapshot.fingerprint,{...policy,remoteKey:'bad'}),/仓库/);
  for(const target of ['bad branch','not-created',preview.branch]){
    await assert.rejects(h.w.shipStart(h.id,id,false,preview.snapshot.fingerprint,{...policy,target}),/分支/);
  }
  assert.equal(git('branch','--list','maestro-release/*'),'');
  await h.w.shipStart(h.id,id,false,preview.snapshot.fingerprint,{...preview,archive:true,push:false});
  const saved=await until(async()=>{const [s]=await h.w.shipList(h.id);return s.state==='done' && s;});
  const original=await h.w.fixReport(h.id,id);
  writeFileSync(join(original.tree!.cwd,'demo.txt'),'later edits');
  const signed=await h.w.shipPreview(h.id,id,false);
  assert.equal(signed.commit,saved.commit);
  assert.deepEqual(signed.paths,['demo.txt']);
  git('update-ref','refs/heads/'+saved.local,saved.base);
  await assert.rejects(h.w.shipPreview(h.id,id,false),/本地提交/);
  git('update-ref','refs/heads/'+saved.local,saved.commit!);
  writeFileSync(join(root,'reject-first-push'),'');
  await h.w.shipStart(h.id,id,false,preview.snapshot.fingerprint,{...policy,target:'main'});
  const stopped=await until(async()=>{const [s]=await h.w.shipList(h.id);return s.stopped && s;});
  assert.equal(stopped.state,'push');
  assert.ok(stopped.canPublishCommit);
  assert.equal((await h.w.shipPreview(h.id,id,false)).commit,saved.commit);
  rmSync(join(root,'reject-first-push'));
  writeFileSync(join(root,'closed'),'');
  await h.w.shipStart(h.id,id,false,preview.snapshot.fingerprint,policy);
  const waitForShipment=async(jenkinsState?:string)=>{
    const end=Date.now()+65000;
    while(Date.now()<end){
      const [row]=await h.w.shipList(h.id);
      assert.doesNotMatch(row.detail,/需核对检查 .*SKIPPED/);
      if(row.stopped || row.detail.includes('等待人工确认合并') ||
        (jenkinsState && !row.busy && row.checks?.some(c=>c.name==='Jenkins' && c.state===jenkinsState)))return row;
      await sleep(200);
    }
    assert.fail('等待发布状态超时');
  };
  const stale=await waitForShipment();
  assert.equal(stale.state,'trigger',JSON.stringify(stale));
  assert.equal(stale.target,'stable');
  assert.equal(builds.length,0);
  await h.w.shipControl(h.id,id,stale.updated,'continue');
  const stillClosed=await waitForShipment();
  assert.equal(stillClosed.state,'trigger');
  assert.equal(builds.length,0);
  rmSync(join(root,'closed'));
  await h.w.shipControl(h.id,id,stillClosed.updated,'continue');
  const failed=await waitForShipment();
  assert.ok(failed.stopped && failed.state==='reply',JSON.stringify(failed));
  assert.ok(existsSync(join(root,'resolved-ab')) && existsSync(join(root,'posted-cd')));
  assert.ok(!existsSync(join(root,'resolved-cd')));
  await h.stopService();
  await h.start();
  writeFileSync(join(root,'new-reply'),'');
  await h.w.shipControl(h.id,id,failed.updated,'continue');
  const changed=await waitForShipment();
  assert.ok(changed.stopped && changed.state==='reply',JSON.stringify(changed));
  assert.match(changed.detail,/新回复/);
  assert.ok(!existsSync(join(root,'resolved-cd')));
  rmSync(join(root,'new-reply'));
  const replyPath=join(root,'posted-cd');
  const originalReply=JSON.parse(readFileSync(replyPath,'utf8'));
  writeFileSync(replyPath,JSON.stringify({...originalReply,body:'仍未修复，请勿关闭'}));
  await h.w.shipControl(h.id,id,changed.updated,'continue');
  const edited=await waitForShipment('QUEUED');
  assert.ok(edited.stopped && edited.state==='reply',JSON.stringify(edited));
  assert.match(edited.detail,/回复.*变化/);
  assert.ok(!existsSync(join(root,'resolved-cd')));
  writeFileSync(replyPath,JSON.stringify(originalReply));
  await h.w.shipControl(h.id,id,edited.updated,'continue');
  const waiting=await waitForShipment('QUEUED');
  assert.ok(!waiting.stopped && waiting.detail.includes('等待本次提交'),JSON.stringify(waiting));
  queued=false;
  await h.w.shipControl(h.id,id,waiting.updated,'refresh');
  const active=await waitForShipment('IN_PROGRESS');
  assert.ok(!active.stopped && active.detail.includes('等待本次提交'),JSON.stringify(active));
  running=false;
  await h.w.shipControl(h.id,id,active.updated,'refresh');
  const row=await waitForShipment();
  assert.ok(!row.stopped && row.detail.includes('等待人工确认合并'),JSON.stringify(row));
  assert.equal(row.repairs?.length,1);
  const repair=await h.w.fixReport(h.id,row.repairs![0]);
  for(const remoteId of [repair.main!,repair.reviewer!]){
    const session=await h.w.viewHostSession(h.project.target,remoteId);
    await h.w.update(session.id);
    const prompt=h.w.store.history(session.id).messages.findLast(m=>m.kind==='user')!.body;
    assert.equal(prompt.match(/必须保留既有排序/g)?.length,1);
  }
  const input=JSON.parse(readFileSync(join(repair.tree!.cwd,'.maestro-fixture-input'),'utf8'));
  assert.deepEqual(input.map((part:{type:string})=>part.type),['text']);
  assert.match(input[0].text,/远端返修样例 \$demo/);
  assert.match(repair.acceptance,/unit FAILURE/);
  assert.match(repair.acceptance,/demo.txt:15 .*#note_5/);
  assert.match(repair.acceptance,/demo.txt:17 .*#note_7/);
  assert.doesNotMatch(repair.acceptance,/deploy|other-branch|old-pipeline/);
  assert.equal(builds.length,2);
  assert.deepEqual(queueReads,[101,102,102]);
  assert.equal(builds.at(-1),row.commit);
  assert.equal(row.checks?.find(c=>c.name==='Jenkins')?.state,'SUCCESS');
  assert.equal(row.checks?.find(c=>c.name==='deploy')?.state,'SKIPPED');
  assert.ok(!row.checks?.some(c=>c.state==='FAILURE'));
  assert.equal(git('show',row.commit+':demo.txt'),'ci-fixed');
  assert.match(git('show','-s','--format=%B',row.commit!),/Signed-off-by: Fixture/);
  assert.equal(git('status','--porcelain'),'');
  const writes=readFileSync(join(root,'writes'),'utf8').trim().split('\n');
  assert.deepEqual(writes.map(line=>line.replace(/ projects.*?merge_requests(\/1\/discussions\/)?/,' ').trim()),
    ['POST','POST ab/notes','PUT ab','POST cd/notes','PUT cd','PUT cd']);
  assert.ok(existsSync(join(root,'resolved-cd')));
  assert.equal((await h.w.replayCatalog(h.id)).cases.length,1);
  await h.w.shipControl(h.id,id,row.updated,'stop');
  assert.ok((await h.w.shipList(h.id))[0].stopped);
});

test('效率记录区分人工投入和等待，二级验收按顺序执行且临时失败仅重试一次',async t=>{
  const {h,action,fix,id}=await fixProject(t,'if ! test -f "$HOME/retried"; then touch "$HOME/retried"; exit 75; fi; echo first');
  const extra=h.w.saveAction(h.id,{id:'',name:'补充',command:'echo second'}).find(a=>a.name==='补充')!;
  await h.w.fixStart(h.id,id,{...fix,retryInfra:true,extra:extra.command,issue:'根因提取示例'},action.id,[],extra.id);
  const done=await until(async()=>{const r=await h.w.fixReport(h.id,id);return r.phase==='passed'&&r;});
  const text=done.steps.find(step=>step.phase==='checking')?.detail!;
  assert.match(text,/已重试.*[\s\S]*first[\s\S]*second/);
  await h.w.effortSave(h.id,id,12);
  assert.equal((await h.w.efficiency(h.id))[0].minutes,12);
  const alias=h.w.addProject({...h.project,name:'同目录入口'});
  const all=efficiencySummary([...await h.w.efficiency(h.id),...await h.w.efficiency(alias)]);
  assert.equal(all.total,1);
  assert.equal(all.minutes,12);
  assert.equal(await h.w.collectLessons(h.id),1);
  assert.equal(await h.w.collectLessons(h.id),0);
  const [option]=h.w.lessonOptions(h.id);
  assert.ok(option.local);
  const legacy=h.w.saveLesson(h.id,{cause:'历史建议',keywords:'有效',prevention:'检查',shared:false,applied:false},[]);
  h.w.store.db.prepare("UPDATE cause_lessons SET keywords='C' WHERE id=?").run(legacy);
  writeFileSync(join(h.project.cwd,'page.txt'),'排序');
  execFileSync('git',['add','page.txt'],{cwd:h.project.cwd});
  execFileSync('git',['-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','pagination'],{cwd:h.project.cwd});
  assert.equal((await h.w.preventionScan(h.id,option))[0]?.path,'page.txt');
  assert.equal(h.w.preventionWatch(h.id,true).watching,true);
  const suggestions=await until(()=>h.w.preventionWatch(h.id).matches[0]);
  assert.match(h.w.preventionWatch(h.id).error||'',/跳过 1 条/);
  assert.deepEqual(suggestions.paths,['page.txt']);
  assert.equal(h.w.preventionWatch(h.id,false).watching,false);
  assert.equal(h.w.collectionSetting(h.id,true),true);
  assert.equal(h.w.collectionSetting(h.id,false),false);
  const prevention={...fix,scope:'demo.txt\nregression.test.ts',regression:true,testPath:'regression.test.ts'};
  const protectedId=randomUUID();
  await h.w.fixStart(h.id,protectedId,prevention,action.id,[option]);
  const blocked=await until(async()=>{const r=await h.w.fixReport(h.id,protectedId);return r.phase==='blocked'&&r;});
  assert.match(blocked.steps.at(-1)!.detail!,/回归测试变更/);
  await h.w.fixDecision(h.id,protectedId,blocked.steps.length,'close');
  const closed=(await h.w.efficiency(h.id)).find(r=>r.id===protectedId)!;
  assert.equal(closed.reasons.close,1);
  assert.ok(closed.wait>0);
  const checked=randomUUID();
  await h.w.fixStart(h.id,checked,{...prevention,acceptance:'添加测试样例'},action.id,[option]);
  await until(async()=>(await h.w.fixReport(h.id,checked)).phase==='passed');
});

test('回放策略允许同模型的单 Agent 和交叉审阅对比，并保存定期评估计划',async t=>{
  const {h,plan}=await replayProject(t);
  const batch=randomUUID();
  await h.w.replayStart(h.id,batch,{...plan,variants:[{...plan.variants[0],solo:true,attempts:1},plan.variants[0]]});
  await h.w.evaluationSave(h.id,batch,24);
  assert.equal((await h.w.evaluationList(h.id)).batch,batch);
  const rows=await until(async()=>{const runs=await h.w.replayResults(h.id,batch);return runs.every(r=>r.phase==='passed')&&runs;});
  for (const [idx,item] of rows.entries()){
    const run=await h.w.fixReport(h.id,item.id);
    assert.equal(run.steps.some(s=>s.phase==='reviewing'),idx===1);
  }
  const database=new DatabaseSync(join(h.project.cwd,'..','sessions.db'));
  database.exec("UPDATE evaluations SET due=1");
  database.close();
  const scheduled=await until(async()=>(await h.w.evaluationList(h.id)).latest);
  assert.notEqual(scheduled,batch);
  for(let i=0;i<2;i++)await until(async()=>{const runs=await h.w.replayResults(h.id,scheduled);return runs[i]?.phase==='passed';});
  await h.w.evaluationSave(h.id,batch,0);
  assert.equal((await h.w.evaluationList(h.id)).hours,0);
});

const autoFix=(issue:string)=>({issue,acceptance:'',scope:'',agent:'codex' as const,limit:1,command:'',planning:{kind:'auto' as const}});

test('按问题规划验收，无项目命令时重启后授权，保留基准与独立审阅证据',async t=>{
  const {h,id,action}=await fixProject(t,'true');
  h.w.deleteAction(h.id,action.id);
  const input=autoFix('添加测试样例');
  await h.w.fixStart(h.id,id,input,'');
  const get=()=>h.w.fixReport(h.id,id);
  const pending=await until(async()=>{const r=await get();return r.phase==='blocked'&&r;});
  assert.ok(pending.plan,JSON.stringify(pending.steps));
  assert.equal(readFileSync(join(pending.tree!.cwd,'demo.txt'),'utf8'),'original');
  assert.ok(!pending.steps.some(s=>s.phase==='implementing'||s.phase==='checking'||s.phase==='baseline'));
  await h.stopService();await h.start();
  await assert.rejects(h.w.fixDecision(h.id,id,pending.steps.length,'approve','',{...pending.plan,scope:'../other'}),/范围/);
  await h.w.fixDecision(h.id,id,pending.steps.length,'approve','',pending.plan);
  await assert.rejects(h.w.fixDecision(h.id,id,pending.steps.length,'approve','',pending.plan),/变化/);
  const passed=await until(async()=>{const r=await get();return (r.phase==='passed'||r.phase==='blocked')&&r;});
  assert.equal(passed.phase,'passed',JSON.stringify(passed.steps));
  assert.equal(passed.coverage?.[0].state,'passed');
  assert.equal(passed.baseline?.exitCode,1);
  assert.equal(passed.localCheck?.exitCode,0);
  assert.equal(passed.steps.at(-2)?.fingerprint,passed.localCheck?.fingerprint);
  assert.equal(await h.w.fixStart(h.id,id,input,''),id);
  const session=await h.w.viewHostSession(h.project.target,passed.reviewer!);
  await h.w.update(session.id);
  const prompt=h.w.store.history(session.id).messages.findLast(m=>m.kind==='user')!.body;
  assert.match(prompt,/基准失败，修复后通过/);
  assert.match(prompt,/original/);
  assert.match(prompt,/first/);
});

test('规划不自动跨库或接受提前改动，核查任务不能发布',async t=>{
  const {h,action}=await fixProject(t,'true');
  h.w.deleteAction(h.id,action.id);
  for(const issue of ['污染工作树','其他仓库示例','只读核查示例']){
    const id=randomUUID();
    await h.w.fixStart(h.id,id,autoFix(issue),'');
    const get=()=>h.w.fixReport(h.id,id);
    const r=await until(async()=>{const row=await get();return row.phase==='blocked'&&row;});
    if(issue==='污染工作树'){
      assert.match(r.steps.at(-1)?.detail||'',/偏离|检出/);
      assert.ok(!r.plan);
    }else if(issue==='其他仓库示例'){
      assert.equal(r.plan?.repository,'another');
      await assert.rejects(h.w.fixDecision(h.id,id,r.steps.length,'approve','',r.plan),/核对/);
    }else{
      await h.w.fixDecision(h.id,id,r.steps.length,'approve','',r.plan);
      const passed=await until(async()=>{const row=await get();return row.phase==='passed'&&row;});
      assert.ok(!passed.steps.some(s=>s.phase==='implementing'));
      await assert.rejects(h.w.shipPreview(h.id,id,false),/验收|基准/);
    }
  }
});

test('相同基准失败不消耗返修次数，已授权的固定命令可自动开始',async t=>{
  const {h,action,id,fix}=await fixProject(t,'echo existing; exit 1');
  await h.w.fixStart(h.id,id,{...fix,acceptance:'',planning:{kind:'fix',autoRun:true}},action.id);
  const r=await until(async()=>{const row=await h.w.fixReport(h.id,id);return row.phase==='blocked'&&row;});
  assert.match(r.steps.at(-1)?.detail||'',/相同失败/);
  assert.equal(r.reworks,0);
  assert.equal(r.baseline?.exitCode,1);
  assert.equal(r.localCheck?.exitCode,1);
});

test('实机验证单独授权并核对内容版本',async t=>{
  const {h,id,action}=await fixProject(t,'echo "$MAESTRO_ENVIRONMENT"; echo once >> "$HOME/lab-runs"');
  await h.w.fixStart(h.id,id,autoFix('集群回归'),'');
  const get=()=>h.w.fixReport(h.id,id);
  const plan=await until(async()=>{const row=await get();return row.phase==='blocked'&&row;});
  await h.w.fixDecision(h.id,id,plan.steps.length,'approve','',plan.plan);
  const lab=await until(async()=>{const row=await get();return row.awaitingLab&&row;});
  const path=join(h.project.cwd,'..','lab-runs');
  assert.ok(!existsSync(path));
  await assert.rejects(h.w.fixDecision(h.id,id,lab.steps.length,'lab','lab-a',undefined,action.id,'wrong'),/变更/);
  await h.w.fixDecision(h.id,id,lab.steps.length,'lab','lab-a',undefined,action.id,action.command);
  const result=await until(async()=>{const row=await get();return (row.phase==='passed'||row.phase==='blocked')&&row;});
  assert.equal(result.phase,'passed',JSON.stringify(result.steps));
  assert.equal(result.labCheck?.output,'lab-a');
  const preview=await h.w.shipPreview(h.id,id,false);
  assert.equal(preview.needsLab,true);
  assert.equal(preview.limit,0);
  assert.equal(readFileSync(path,'utf8'),'once\n');
});


test('批次自动规划不依赖预设命令，逐项授权与集成验收分开',async t=>{
  const {h,action,id}=await fixProject(t,'true');
  h.w.deleteAction(h.id,action.id);
  const plan={name:'自动规划',agent:'codex' as const,base:await h.w.fixBatchBase(h.id),parallel:2,limit:0,command:'',automatic:true,
    items:['TEST-1','TEST-2'].map(issue=>({issue,acceptance:'',scope:''}))};
  await assert.rejects(h.w.fixBatchStart(h.id,id,{...plan,autoCheck:true},''),/集成验收/);
  await h.w.fixBatchStart(h.id,id,plan,'');
  const pending=await until(async()=>{const row=await h.w.fixBatchReport(h.id,id);return row.blocked===2&&row;});
  for(const item of pending.items){
    const r=await h.w.fixReport(h.id,item.id);
    assert.ok(r.plan,JSON.stringify(r.steps));
    await h.w.fixDecision(h.id,r.id,r.steps.length,'approve','',{...r.plan,command:r.plan.command+' && echo '+item.issue});
  }
  const passed=await until(async()=>{const row=await h.w.fixBatchReport(h.id,id);return row.completed===2&&row;});
  assert.equal(passed.checkCommand,'');
  for(const item of passed.items){
    const r=await h.w.fixReport(h.id,item.id);
    assert.ok(r.localCheck?.output.endsWith(item.issue));
  }
  await assert.rejects(h.w.fixBatchCheck(h.id,id,randomUUID(),pending.items.map(i=>i.id),'true'),/原始验收/);
});

test('规划直接绑定 GitLab MR，换版后禁止执行原方案',async t=>{
  const {h,id}=await fixProject(t,'true');
  const previousPath=process.env.PATH;
  process.env.PATH=dir+':'+previousPath;
  t.after(()=>{process.env.PATH=previousPath;});
  const cwd=h.project.cwd;
  execFileSync('git',['remote','add','origin','git@gitlab.example.com:'+repoPath+'.git'],{cwd});
  const head=execFileSync('git',['rev-parse','HEAD'],{cwd,encoding:'utf8'}).trim();
  saveResponses(cwd,{[endpoint]:mrData(head)});
  await assert.rejects(h.w.fixStart(h.id,id,autoFix(mrUrl+'?token=sample')),/凭据/);
  await h.w.fixStart(h.id,id,autoFix(mrUrl));
  const p=await until(async()=>{const r=await h.w.fixReport(h.id,id);return r.phase==='blocked'&&r;});
  assert.ok(p.plan,JSON.stringify(p.steps));
  assert.equal(p.gitlab?.head,head);
  saveResponses(cwd,{[endpoint]:mrData()});
  await h.w.fixDecision(h.id,id,p.steps.length,'approve','',p.plan);
  const blocked=await until(async()=>{const r=await h.w.fixReport(h.id,id);return r.phase==='blocked'&&r;});
  assert.match(blocked.steps.at(-1)?.detail||'',/改变/);
  assert.ok(!blocked.steps.some(s=>s.phase==='implementing'));
});

test('按问题规划限制历史测试入口的项目范围，不传递命令参数',async t=>{
  const {h,id}=await fixProject(t,'true');
  const home=join(h.project.cwd,'..','.codex');
  mkdirSync(home,{recursive:true});
  const db=new DatabaseSync(join(home,'state_5.sqlite'));
  db.exec('CREATE TABLE threads(cwd TEXT,updated_at INTEGER,rollout_path TEXT)');
  for(const [cwd,target] of [[h.project.cwd,'upgrade'],[h.project.cwd+'other','outside']]){
    const path=join(home,target+'.jsonl');
    writeFileSync(path,JSON.stringify({type:'response_item',payload:{type:'function_call',name:'exec_command',arguments:JSON.stringify({cmd:'go test -short ./'+target+' -secret private'})}}));
    db.prepare('INSERT INTO threads VALUES(?,1,?)').run(cwd,path);
  }
  db.close();
  const input=autoFix('历史入口');
  await h.w.fixStart(h.id,id,{...input,planning:{kind:'auto',history:true}});
  const p=await until(async()=>{const r=await h.w.fixReport(h.id,id);return r.phase==='blocked'&&r;});
  assert.deepEqual(p.historyHints,['go test -short ./upgrade']);
});

test('环境验证按同一开发机的环境名互斥，释放后可重新授权',async t=>{
  const {h,action}=await fixProject(t,'touch "$HOME/lab-start"; for i in $(seq 1 300); do test -f "$HOME/lab-release" && exit 0; sleep 0.1; done; exit 1');
  const start=async()=>{
    const id=randomUUID();
    await h.w.fixStart(h.id,id,autoFix('只读核查示例 集群回归'));
    const next=()=>until(async()=>{const r=await h.w.fixReport(h.id,id);return r.phase==='blocked'&&r;});
    const plan=await next();
    await h.w.fixDecision(h.id,id,plan.steps.length,'approve','',plan.plan);
    return next();
  };
  const [a,b]=await Promise.all([start(),start()]);
  const lab=(id:string,revision:number)=>h.w.fixDecision(h.id,id,revision,'lab','pool-1',undefined,action.id,action.command);
  await lab(a.id,a.steps.length);
  await until(()=>existsSync(join(h.project.cwd,'..','lab-start')));
  await lab(b.id,b.steps.length);
  const waiting=await until(async()=>{const r=await h.w.fixReport(h.id,b.id);return r.phase==='blocked'&&r;});
  writeFileSync(join(h.project.cwd,'..','lab-release'),'');
  assert.match(waiting.steps.at(-1)?.detail||'',/正在使用/);
  await until(async()=>(await h.w.fixReport(h.id,a.id)).phase==='passed');
  await lab(b.id,waiting.steps.length);
  await until(async()=>(await h.w.fixReport(h.id,b.id)).phase==='passed');
});

test('规划授权前复核内容，基准通过不能冒充回归复现',async t=>{
  const {h,id}=await fixProject(t,'true');
  const next=()=>until(async()=>{const r=await h.w.fixReport(h.id,id);return r.phase==='blocked'&&r;});
  await h.w.fixStart(h.id,id,autoFix('添加测试样例'));
  const pending=await next();
  const file=join(pending.tree!.cwd,'demo.txt');
  writeFileSync(file,'unexpected');
  await h.w.fixDecision(h.id,id,pending.steps.length,'approve','',pending.plan);
  const dirty=await next();
  assert.match(dirty.steps.at(-1)!.detail||'',/偏离/);
  assert.ok(!dirty.steps.some(s=>s.phase==='implementing'));
  writeFileSync(file,'original');
  await h.w.fixDecision(h.id,id,dirty.steps.length,'replan','需要新增用例');
  const plan=await next();
  assert.ok(plan.plan);
  await h.w.fixDecision(h.id,id,plan.steps.length,'approve','',{...plan.plan,command:'test -f regression.test.ts'});
  const blocked=await next();
  assert.match(blocked.steps.at(-1)!.detail||'',/基准仍通过/);
  assert.ok(!blocked.steps.some(s=>s.phase==='reviewing'||s.phase==='checking'));
});

test('结构化归因忽略用例耗时，保留失败原因，基线问题不返修',async t=>{
  const {h,id}=await fixProject(t,'true');
  await h.w.fixStart(h.id,id,autoFix('历史缺陷归因'));
  const pending=()=>until(async()=>{const r=await h.w.fixReport(h.id,id);return r.phase==='blocked'&&r;});
  const p=await pending();
  const command='duration=0.02s; if grep -q original demo.txt; then duration=0.01s; fi; echo "--- FAIL: TestDiskQuery ($duration)"; echo "disk_test.go:75 expected 5, got 3"; exit 1';
  await h.w.fixDecision(h.id,id,p.steps.length,'approve','',{...p.plan!,command});
  const r=await pending();
  assert.equal(r.reworks,0);
  assert.equal(r.analysis?.failures[0].category,'existing');
  assert.match(r.analysis!.failures[0].reason,/expected 5/);
});

test('回归对照真实 MR 第一父提交，性能退化时即使两版退出零也暂停',async t=>{
  const {h,id}=await fixProject(t,'true');
  const previous=process.env.PATH;
  process.env.PATH=dir+':'+previous;
  t.after(()=>{process.env.PATH=previous;});
  const cwd=h.project.cwd;
  const git=(...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const base=git('rev-parse','HEAD');
  writeFileSync(join(cwd,'demo.txt'),'new');
  git('add','demo.txt');
  git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','MR head');
  const head=git('rev-parse','HEAD');
  git('remote','add','origin','git@gitlab.example.com:'+repoPath+'.git');
  const mr=mrData(head);
  mr.diff_refs.base_sha=base;
  saveResponses(cwd,{[endpoint]:mr});
  await h.w.fixStart(h.id,id,{...autoFix(mrUrl),acceptance:'只读核查示例'});
  const current=()=>until(async()=>{const r=await h.w.fixReport(h.id,id);return (r.phase==='blocked'||r.phase==='passed')&&r;});
  const p=await current();
  assert.equal(p.plan?.kind,'regression',p.steps.at(-1)?.detail);
  const command='git rev-parse HEAD | tee -a "$HOME/ran-shas"; if grep -q original demo.txt; then echo MAESTRO_METRIC recovery 0.21 s; else echo MAESTRO_METRIC recovery 31.3 s; fi';
  await h.w.fixDecision(h.id,id,p.steps.length,'approve','',{...p.plan!,command,metrics:'recovery s lower 10'});
  const r=await current();
  assert.deepEqual(readFileSync(join(cwd,'..','ran-shas'),'utf8').trim().split('\n'),[base,head]);
  assert.equal(r.phase,'blocked');
  assert.equal(r.parentCheck?.fingerprint,base);
  assert.equal(r.mrComparison?.metrics[0].regressed,true);
  assert.match(r.steps.at(-1)!.detail||'',/性能退化/);
  assert.ok(!r.steps.some(s=>s.phase==='reviewing'));
});

test('分阶段验收逐项对照并绑定指纹，交叉审阅和远端返修保留阶段',async t=>{
  const {h,id}=await fixProject(t,'true');
  await h.w.fixStart(h.id,id,autoFix('分阶段验收'));
  const wait=()=>until(async()=>{const r=await h.w.fixReport(h.id,id);return (r.phase==='blocked'||r.phase==='passed')&&r;});
  const p=await wait();
  assert.equal(p.plan?.stages?.length,2);
  const first=p.plan!.stages![0];
  await assert.rejects(h.w.fixDecision(h.id,id,p.steps.length,'approve','',{...p.plan!,stages:[first,first]}),/唯一/);
  await h.w.fixDecision(h.id,id,p.steps.length,'approve','',p.plan);
  const r=await wait();
  assert.equal(r.phase,'passed',JSON.stringify(r.steps));
  const [compare,staticCheck]=r.stageRuns!;
  assert.equal(compare.baseline?.output,'original');
  assert.equal(compare.candidate?.output,'first');
  assert.equal(staticCheck.baseline,undefined);
  assert.equal(staticCheck.candidate?.output,'verified');
  assert.equal(staticCheck.candidate?.fingerprint,r.localCheck?.fingerprint);
  assert.deepEqual(r.steps.filter(s=>s.stage).map(s=>s.stage),['比较','比较','静态检查']);
  const session=await h.w.viewHostSession(h.project.target,r.reviewer!);
  await h.w.update(session.id);
  assert.match(h.w.store.history(session.id).messages.findLast(m=>m.kind==='user')!.body,/阶段 静态检查[\s\S]*verified/);
  const preview=await h.w.shipPreview(h.id,id,false);
  assert.deepEqual(preview.recheck?.stages,p.plan?.stages);
});

test('分阶段验收失败立即阻止后续命令和审阅，不沿用旧轮次的通过结果',async t=>{
  const {h,id}=await fixProject(t,'true');
  await h.w.fixStart(h.id,id,{...autoFix('分阶段验收'),limit:0});
  const wait=()=>until(async()=>{const r=await h.w.fixReport(h.id,id);return r.phase==='blocked'&&r;});
  const p=await wait();
  const stages=p.plan!.stages!;
  stages[0].command='grep -q original demo.txt';
  stages[1].command='touch "$HOME/forbidden"';
  await h.w.fixDecision(h.id,id,p.steps.length,'approve','',p.plan);
  const r=await wait();
  assert.ok(!existsSync(join(h.project.cwd,'..','forbidden')));
  assert.equal(r.stageRuns?.[0].candidate?.exitCode,1);
  assert.equal(r.stageRuns?.[1].candidate,undefined);
  assert.ok(!r.steps.some(s=>s.phase==='reviewing'));
});

test('项目验证能力按提交持久化，识别工具和依赖，不运行脚本或采集凭据',async t=>{
  const {h,id}=await fixProject(t,'true');
  const cwd=h.project.cwd;
  const git=(...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const commit=()=>{
    git('add','.');
    git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm','scan');
  };
  writeFileSync(join(cwd,'Makefile'),'validate:\n\ttouch "$$HOME/unauthorized"\nunittest:\n\techo done\n');
  writeFileSync(join(cwd,'AGENTS.md'),'go test -short ./api -secret private\nPostgreSQL etcd 高可用 故障注入');
  writeFileSync(join(cwd,'Jenkinsfile'),'token = "private"');
  writeFileSync(join(cwd,'.gitlab-ci.yml'),'script: make validate');
  writeFileSync(join(cwd,'run-ut.sh'),'#!/bin/sh\ntouch "$HOME/unauthorized"',{mode:0o755});
  writeFileSync(join(cwd,'package.json'),JSON.stringify({scripts:{test:"private",lint:"private"}}));
  commit();
  const a=await h.w.projectCapabilities(h.id);
  assert.equal(a.head,git('rev-parse','HEAD'));
  for(const s of ['make validate','make unittest','./run-ut.sh','npm run lint','go test -short ./api','PostgreSQL','etcd','Jenkins','GitLab CI','高可用']){
    assert.ok(JSON.stringify(a.items).includes(s),s);
  }
  assert.ok(!JSON.stringify(a).includes('private'));
  await h.stopService();await h.start();
  writeFileSync(join(cwd,'Makefile'),'check:\n\techo rerun\n');
  assert.deepEqual(await h.w.projectCapabilities(h.id),a);
  commit();
  const b=await h.w.projectCapabilities(h.id);
  assert.notEqual(b.head,a.head);
  assert.ok(b.items.some(i=>i.command==='make check'));
  assert.ok(!b.items.some(i=>i.command==='make unittest'));
  const c=await h.w.projectCapabilities(h.id,true);
  assert.ok(c.scanned>b.scanned);
  await h.w.fixStart(h.id,id,autoFix('扫描能力测试'));
  const r=await until(async()=>{const row=await h.w.fixReport(h.id,id);return row.phase==='blocked'&&row;});
  assert.deepEqual(r.capabilities,c);
  const session=await h.w.viewHostSession(h.project.target,r.main!);
  await h.w.update(session.id);
  assert.match(h.w.store.history(session.id).messages.findLast(m=>m.kind==='user')!.body,/make check/);
  assert.ok(!existsSync(join(cwd,'..','unauthorized')));
});

test('环境预约跨重启互斥，运行前核对版本，恢复失败必须人工释放',async t=>{
  const {h,id,action}=await fixProject(t,'echo "$MAESTRO_NODES"; echo lab >> "$HOME/effects"');
  const profile={action:'save' as const,name:'lab-a',nodes:'node1\nnode2',description:'双节点',restore:'echo restored >> "$HOME/effects"; exit 2',revision:''};
  const saved=await h.w.manageLabs(h.id,profile);
  const {name,revision,restore}=saved.profiles[0];
  assert.ok(revision);
  await assert.rejects(h.w.manageLabs(h.id,profile),/变化/);
  const starts=Date.now();
  const slot={starts,ends:starts+3*3600000,task:''};
  const reserved=await h.w.manageLabs(h.id,{action:'reserve',name,revision,slot});
  assert.equal(reserved.slots.length,1);
  await assert.rejects(h.w.manageLabs(h.id,{action:'reserve',name:'LAB-A',revision,slot}),/冲突/);
  await assert.rejects(h.w.manageLabs(h.id,{...profile,revision}),/预约/);
  await h.stopService();await h.start();
  assert.deepEqual(await h.w.manageLabs(h.id,{action:'list'}),reserved);
  await h.w.fixStart(h.id,id,autoFix('集群回归 只读核查示例'));
  const next=()=>until(async()=>{const r=await h.w.fixReport(h.id,id);return r.phase==='blocked'&&r;});
  const p=await next();
  await h.w.fixDecision(h.id,id,p.steps.length,'approve','',p.plan);
  const ready=await next();
  const authorize=(n:number,token=revision)=>h.w.fixDecision(h.id,id,n,'lab',name,undefined,action.id,action.command,{revision:token,restore});
  await authorize(ready.steps.length,'stale');
  const stale=await next();
  assert.match(stale.steps.at(-1)!.detail||'',/变化/);
  const path=join(h.project.cwd,'..','effects');
  assert.ok(!existsSync(path));
  await authorize(stale.steps.length);
  const failed=await next();
  assert.equal(failed.restoreCheck?.exitCode,2);
  assert.equal(failed.labCheck?.output,profile.nodes);
  assert.ok(!failed.steps.some(s=>s.phase==='reviewing'));
  assert.equal((await h.w.manageLabs(h.id,{action:'list'})).usage[0].state,'recovery');
  await authorize(failed.steps.length);
  assert.match((await next()).steps.at(-1)!.detail||'',/待恢复/);
  assert.equal(readFileSync(path,'utf8'),'lab\nrestored\n');
  await assert.rejects(h.w.manageLabs(h.id,{action:'recover',owner:'other',name,note:'恢复完成'}),/变化/);
  const cleaned=await h.w.manageLabs(h.id,{action:'recover',owner:id,name,note:'集群已复位'});
  assert.equal(cleaned.usage[0].state,'ready');
  const released=await h.w.manageLabs(h.id,{action:'cancel',name,revision,slot:reserved.slots[0]});
  assert.equal(released.slots.length,0);
  const removed=await h.w.manageLabs(h.id,{action:'delete',name,revision});
  assert.equal(removed.profiles.length,0);
});

test('实机动态规划未配置命令时按版本逐步执行，证据不符时也要恢复',async t=>{
  const {h,action}=await fixProject(t,'true');
  h.w.deleteAction(h.id,action.id);
  const name='demo-test';
  const labs=await h.w.manageLabs(h.id,{action:'save',name,description:'模拟环境',nodes:'n1',restore:'',revision:''});
  const path=join(h.project.cwd,'..','version');
  for (const wrong of [true,false]){
    const id=randomUUID();
    const input=autoFix(wrong?'错误版本演练':'正常版本演练');
    await h.w.fixStart(h.id,id,{...input,planning:{kind:'auto',environment:name}});
    const next=()=>until(async()=>{const row=await h.w.fixReport(h.id,id);return (row.phase==='passed'||row.phase==='blocked')&&row;});
    const p=await next();
    await h.w.fixDecision(h.id,id,p.steps.length,'approve','',p.plan);
    const r=await next();
    assert.ok(r.labPlan,JSON.stringify(r.steps));
    assert.equal(r.labPlan.candidate,r.localCheck?.fingerprint);
    if(wrong)assert.ok(!existsSync(path));
    const permit={planId:r.labPlan.id,revision:labs.profiles[0].revision,restore:r.labPlan.restore};
    await assert.rejects(h.w.fixDecision(h.id,id,r.steps.length,'executeLab',name,undefined,'','',{...permit,planId:'other'}),/不一致/);
    await h.w.fixDecision(h.id,id,r.steps.length,'executeLab',name,undefined,'','',permit);
    const final=await next();
    assert.equal(final.phase,wrong?'blocked':'passed',JSON.stringify(final.steps));
    assert.equal(readFileSync(path,'utf8'),'restored\n');
    assert.deepEqual(final.labResults?.map(s=>s.kind),['deploy','verify','restore']);
    assert.equal(final.steps.some(s=>s.phase==='reviewing'),!wrong);
    if(wrong)assert.match(final.steps.at(-1)?.detail||'',/部署版本/);
    await assert.rejects(h.w.fixDecision(h.id,id,r.steps.length,'executeLab',name,undefined,'','',permit));
  }
});

test('联合回归在临时仓库合并多个 MR，换版后禁止运行旧预览',async t=>{
  const {h,id}=await fixProject(t,'true');
  const previous=process.env.PATH;
  process.env.PATH=dir+':'+previous;
  t.after(()=>{process.env.PATH=previous;});
  const cwd=h.project.cwd;
  const git=(...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8'}).trim();
  const base=git('rev-parse','HEAD');
  const branch=(name:string)=>{
    git('switch','-q','-c',name,base);
    writeFileSync(join(cwd,name),name);
    git('add',name);
    git('-c','user.name=Test','-c','user.email=test@invalid','commit','-qm',name);
    return git('rev-parse','HEAD');
  };
  const a=branch('one'),b=branch('two');
  git('switch','-q','main');
  git('remote','add','origin','git@gitlab.example.com:'+repoPath+'.git');
  const refs=(second:string)=>saveResponses(cwd,{[endpoint]:mrData(a),[endpoint.replace(/42$/,'43')]:{...mrData(second),iid:43,web_url:mrUrl.replace(/42$/,'43')}});
  refs(b);
  const input={name:'合并检查',members:[{projectId:h.id,alias:'MAIN',references:['!42','!43']}],command:'test "$(cat one)" = one && cat "$MAESTRO_REPO_MAIN/two" && echo joint >> "$HOME/joint-log"'};
  const plan=await h.w.jointPreview(h.id,input);
  assert.match(plan.members[0].tree!,/^[0-9a-f]{40}$/);
  const log=join(cwd,'..','joint-log');
  assert.ok(!existsSync(log));
  const wait=(key:string)=>until(async()=>{const row=(await h.w.jointList(h.id)).find(r=>r.id===key);return row&&row.state!=='running'&&row;});
  await h.w.jointStart(h.id,id,plan);
  const result=await wait(id);
  assert.equal(result.state,'passed',JSON.stringify(result));
  assert.equal(result.detail,'two');
  const environment='joint-lab';
  await h.w.manageLabs(h.id,{action:'save',name:environment,description:'集成',nodes:'n1',revision:'',restore:'echo restored'});
  const lab=await h.w.jointPreview(h.id,{...input,environment,command:'printf %s "$MAESTRO_CANDIDATE" > "$HOME/manifest"; echo MAESTRO_OBSERVED_VERSION "$(cat "$HOME/manifest")"'});
  const labId=randomUUID();
  await h.w.jointStart(h.id,labId,lab);
  const verified=await wait(labId);
  assert.equal(verified.state,'passed',verified.detail);
  assert.match(verified.detail||'',/restored/);
  refs(base);
  const retry=randomUUID();
  await h.w.jointStart(h.id,retry,plan);
  const stale=await wait(retry);
  assert.equal(stale.state,'failed');
  assert.match(stale.detail||'',/改变/);
  assert.equal(readFileSync(log,'utf8'),'joint\n');
  assert.equal(git('rev-parse','HEAD'),base);
  assert.equal(git('status','--porcelain'),'');
});

test('跨仓库协作分别确认方案，联合验证已通过的两份修复并复核指纹',async t=>{
  const {h,id}=await fixProject(t,'true');
  const other=join(h.project.cwd,'..','second');
  execFileSync('git',['clone','-q',h.project.cwd,other]);
  const peer=h.w.addProject({...h.project,name:'第二个项目',cwd:other});
  const members=[{projectId:h.id,alias:'A',references:[]},{projectId:peer,alias:'B',references:[]}];
  await h.w.jointFix(h.id,id,{members,name:'协作修复',issue:'同步两个项目',command:''});
  const wait=(phase:string)=>until(async()=>{const row=(await h.w.jointList(peer)).find(r=>r.id===id);return row?.members.every(m=>m.phase===phase)&&row;});
  const team=await wait('blocked');
  const tasks=members.map((m,i)=>({...m,fixId:team.members[i].fixId!}));
  for(const m of tasks){
    const r=await h.w.fixReport(m.projectId,m.fixId);
    assert.equal(r.team,id);
    assert.ok(r.plan,JSON.stringify(r.steps));
    await h.w.fixDecision(m.projectId,m.fixId,r.steps.length,'approve','',r.plan);
  }
  await wait('passed');
  const plan=await h.w.jointPreview(h.id,{name:'跨仓库',command:'grep -q first "$MAESTRO_REPO_A/demo.txt" && grep -q first "$MAESTRO_REPO_B/demo.txt"',members:tasks});
  const op=randomUUID();
  await h.w.jointStart(h.id,op,plan);
  const combined=await until(async()=>{const row=(await h.w.jointList(peer)).find(r=>r.id===op);return row&&row.state!=='running'&&row;});
  assert.equal(combined.state,'passed',combined.detail);
  const r=await h.w.fixReport(peer,tasks[1].fixId);
  writeFileSync(join(r.tree!.cwd,'demo.txt'),'unreviewed');
  await assert.rejects(h.w.jointPreview(h.id,{name:'过期修复',command:'grep first demo.txt',members:tasks}),/不一致|变化/);
});

test('自动交付在验收和独立审阅后签署提交，解析并校验 MR 属性',async t=>{
  const {h,id}=await fixProject(t,'true');
  const root=join(h.project.cwd,'..');
  const git=(...args:string[])=>execFileSync('git',args,{cwd:h.project.cwd,encoding:'utf8'}).trim();
  git('config','user.name','Fixture');
  git('config','user.email','test@invalid');
  git('init','-q','--bare',join(root,'remote.git'));
  git('push','-q',join(root,'remote.git'),'HEAD:refs/heads/main');
  const bridge=join(root,'bridge.sh');
  writeFileSync(bridge,'#!/bin/sh\ncase "$*" in *git-upload-pack*) exec git-upload-pack "$HOME/remote.git";; *git-receive-pack*) exec git-receive-pack "$HOME/remote.git";; *) exit 1;; esac\n',{mode:0o700});
  git('config','core.sshCommand',quote(bridge));
  git('remote','add','origin','git@gitlab.example.com:team/repo.git');
  writeFileSync(join(root,'release-fixture.py'),`
import subprocess, sys, json
from pathlib import Path
home=Path.home()
method=sys.argv[5]
endpoint=sys.argv[-1]
def git(*args):
    return subprocess.check_output(['git','-C',str(home/'remote.git'),*args]).decode().strip()
if endpoint=='user':result=dict(id=7,username='owner')
elif endpoint.startswith('users?'):result=[dict(id=8,username='dev')]
elif '/milestones?' in endpoint:result=[dict(id=11,title='OSPX_6.5.100.0',state='active')]
elif '/labels?' in endpoint:result=[dict(name='fix')]
elif endpoint=='projects/team%2Frepo':result=dict(id=9,default_branch='main')
elif '/merge_requests?' in endpoint:result=[]
elif method=='POST':
    body=json.load(sys.stdin)
    (home/'created.json').write_text(json.dumps(body))
    result=dict(body,state='opened',web_url='https://gitlab.example.com/team/repo/-/merge_requests/1')
elif '/discussions?' in endpoint or '/statuses?' in endpoint or '/diffs?' in endpoint:result=[]
else:
    body=json.loads((home/'created.json').read_text())
    sha=git('rev-parse',body['source_branch'])
    result=dict(body,state='opened',iid=1,sha=sha,source_project_id=9,target_project_id=9,
        web_url='https://gitlab.example.com/team/repo/-/merge_requests/1',
        labels=['fix'],reviewers=[dict(id=7)],assignees=[dict(id=8)],milestone=dict(id=11),
        diff_refs=dict(base_sha=git('rev-parse','main'),head_sha=sha),changes_count='1')
print(json.dumps(result))
`);
  await h.w.fixStart(h.id,id,{...autoFix('自动发布测试'),planning:{kind:'fix',delivery:'mr'}});
  const r=await until(async()=>{const row=await h.w.fixReport(h.id,id);return row.phase==='blocked'&&row;});
  assert.ok(r.destination,JSON.stringify(r.steps));
  assert.equal((await h.w.shipList(h.id)).length,0);
  const policy={...r.destination,target:'main',metadata:{reviewers:'@me',assignees:'dev',labels:'fix',milestone:'OSPX_6.5.100.0',title:'fix demo',description:'Regression',squash:true}};
  await assert.rejects(h.w.fixDecision(h.id,id,r.steps.length,'approveDelivery','',r.plan,'','',undefined,{...policy,remoteKey:'wrong'}),/自动交付/);
  await h.w.fixDecision(h.id,id,r.steps.length,'approveDelivery','',r.plan,'','',undefined,policy);
  await until(async()=>(await h.w.fixReport(h.id,id)).phase==='passed');
  const release=await until(async()=>{const row=(await h.w.shipList(h.id))[0];return (row?.stopped||row?.state==='poll')&&row;});
  assert.equal(release.state,'poll',JSON.stringify(release));
  assert.match(git('log','-1','--pretty=%B',release.commit!),/Signed-off-by:/);
  const body=JSON.parse(readFileSync(join(root,'created.json'),'utf8'));
  assert.deepEqual(body,{reviewer_ids:[7],assignee_ids:[8],milestone_id:11,labels:'fix',description:'Regression',title:'fix demo',source_branch:policy.branch,target_branch:'main',squash:true});
  assert.equal((await h.w.fixReport(h.id,id)).steps.at(-2)?.phase,'verifying');
});

test('独立审阅仅给出通过但缺少逐项证据时暂停',async t=>{
  const {h,id}=await fixProject(t,'true');
  await h.w.fixStart(h.id,id,autoFix('模拟遗漏覆盖'));
  const wait=()=>until(async()=>{const r=await h.w.fixReport(h.id,id);return (r.phase==='blocked'||r.phase==='passed')&&r;});
  const plan=await wait();
  await h.w.fixDecision(h.id,id,plan.steps.length,'approve','',plan.plan);
  const r=await wait();
  assert.equal(r.phase,'blocked');
  assert.match(r.steps.at(-1)?.detail||'',/未获证实/);
  assert.equal(r.coverage?.[0].state,'unverified');
});

test('只有匹配成功结果的同项目 Codex 命令可复用，保留失败后成功的证据',async t=>{
  const {h,id}=await fixProject(t,'true');
  const home=join(h.project.cwd,'..','.codex');
  mkdirSync(home,{recursive:true});
  const db=new DatabaseSync(join(home,'state_5.sqlite'));
  db.exec('CREATE TABLE threads(cwd TEXT,updated_at INTEGER,rollout_path TEXT)');
  const path=join(home,'audit.jsonl');
  db.prepare('INSERT INTO threads VALUES(?,1,?)').run(h.project.cwd,path);
  db.close();
  const call=(call_id:string,cmd:string,workdir=h.project.cwd)=>({type:'function_call',name:'exec_command',call_id,arguments:JSON.stringify({cmd,workdir})});
  const done=(call_id:string,code:number,output='ok')=>({type:'function_call_output',call_id,output:'Process exited with code '+code+'\nOutput:\n'+output});
  const cmd='go test -short ./disk';
  const payloads=[{type:'user_message',message:'磁盘分页测试，private user data'},
    call('1',cmd),done('1',1,'private failed log'),call('2',cmd),done('2',0),
    call('3','make validate'),done('3',2),call('4','go test ./empty'),done('4',0,'[no test files]'),
    call('5','go test ./secret -token private'),done('5',0),call('6','npm test','/other'),done('6',0),
    call('7','make unittest'),done('different',0),call('8','go test ./bad && echo private'),done('8',0),
    {type:'custom_tool_call',call_id:'9',name:'exec',input:'text(await tools.exec_command({cmd:"make check"}))'},
    {type:'custom_tool_call_output',call_id:'9',output:JSON.stringify({exit_code:0,output:'ok'})}];
  writeFileSync(path,payloads.map(payload=>JSON.stringify({payload})).join('\n'));
  const start=async(key:string,history:boolean)=>{
    await h.w.fixStart(h.id,key,{...autoFix('磁盘分页越界'),planning:{kind:'auto',history}});
    return until(async()=>{const row=await h.w.fixReport(h.id,key);return row.phase==='blocked'&&row;});
  };
  const r=await start(id,true);
  assert.deepEqual(r.methods?.map(m=>m.command),[cmd,'make check']);
  assert.deepEqual(r.methods?.[0].matches,['磁盘','分页']);
  assert.equal(r.methods?.[0].caught,1);
  assert.equal(r.methods?.[0].failed,1);
  const session=await h.w.viewHostSession(h.project.target,r.main!);
  await h.w.update(session.id);
  const prompt=h.w.store.history(session.id).messages.findLast(m=>m.kind==='user')!.body;
  assert.match(prompt,/go test -short \.\/disk/);
  assert.doesNotMatch(prompt,/private user data|private failed log|-token private|validate|secret|unittest|\.\/bad/);
  const off=await start(randomUUID(),false);
  assert.equal(off.methods,undefined);
  assert.equal(off.historyHints,undefined);
});
