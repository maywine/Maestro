import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { runCodex } from '../core/codex.mjs';
import { runAgy } from '../core/agy.mjs';
import { messageInput, projectInput } from '../core/input.mjs';
import { openAgent, probeProject } from '../core/ssh.mjs';
import { Rpc } from '../core/rpc.mjs';
import { history } from './history.mjs';

const lines = createInterface({ input: process.stdin });
process.stdout.on('error', (err) => {
  if (err.code !== 'EPIPE') throw err;
  rpc?.close();
  process.exit(0);
});
const write = (packet) => process.stdout.write(JSON.stringify(packet) + '\n');
let rpc, interrupt, steer, stopping, ready, stopTimer;
let nativeReady = false;
const questions = new Map();
const supplements = new Set();
async function supplement(packet) {
  try {
    if (!steer || stopping) throw new Error('本轮已结束或正在停止。');
    await steer(packet.nativeTurn, packet.key, messageInput(packet.message));
    write({ type: 'steered', key: packet.key });
  } catch (error) {
    write({ type: 'steered', key: packet.key, error: '追加消息未获确认。' + error.message });
  }
}
function control(packet) {
  if (packet.type === 'steer') {
    const work = supplement(packet);
    supplements.add(work);
    work.finally(() => supplements.delete(work));
    return;
  }
  if (packet.type === 'ready') ready?.();
  if (packet.type === 'answer') questions.get(packet.key)?.(packet.answer ?? '');
  if (packet.type !== 'stop' || stopping) return;
  stopping = true;
  for (const resolve of questions.values()) resolve(null);
  if (!interrupt) rpc?.close(new Error('连接已停止。'));
  else {
    Promise.resolve()
      .then(interrupt)
      .catch((error) => rpc?.close(error));
    stopTimer = setTimeout(() => rpc?.close(new Error('停止操作尚未得到 CLI 确认。')), 5000);
  }
}
async function run(job) {
  job.project = projectInput({ ...job.project, target: process.env.MAESTRO_HOST || 'maestro-host' });
  if (job.mode === 'probe') return await probeProject(job.project);
  if (job.mode !== 'send') return await history(job);
  if (job.inspectNative) {
    const snapshot = await history({ ...job, mode: 'inspect' });
    if (snapshot.active) throw new Error('原终端仍在执行任务。请在终端结束本轮后继续。');
  }
  const ctx = {
    session: { nativeId: job.nativeId, model: job.model, effort: job.effort },
    setModel: model => write({ type: 'model', model }),
    previousStatus: job.codexStatus,
    project: job.project,
    message: messageInput(job.message),
    entry: (entry) => write({ type: 'entry', entry }),
    codexStatus: (codexStatus) => write({ type: 'codexStatus', codexStatus }),
    connect: (notify, request) => (rpc = new Rpc(openAgent(job.project, job.agent, job.nativeId), notify, request)),
    ready: async (nativeId) => {
      if (!nativeId || (job.nativeId && nativeId !== job.nativeId))
        throw new Error('远端返回了不同的原生会话 ID。');
      await Promise.race([
        new Promise((resolve) => {
          ready = resolve;
          write({ type: 'native', nativeId });
        }),
        rpc.closed.then((err) => {
          throw err;
        }),
      ]);
      if (stopping) throw new Error('连接已停止。');
      nativeReady = true;
    },
    started: (nativeTurn) => write({ type: 'started', nativeTurn }),
    setSteer: fn => { steer = fn; },
    setInterrupt: (fn) => {
      interrupt = fn;
    },
    ask: async (_rpcId, view) => {
      if (stopping || rpc.error) return null;
      const key = job.turn + '/' + randomUUID();
      try {
        return await Promise.race([
          new Promise((resolve) => {
            questions.set(key, resolve);
            write({ type: 'question', question: { ...view, key } });
          }),
          rpc.closed.then(() => null),
        ]);
      } finally {
        questions.delete(key);
      }
    },
  };
  const note = await (job.agent === 'codex' ? runCodex(ctx) : runAgy(ctx));
  steer = null;
  await Promise.all(supplements);
  return { note };
}
let started = false;
lines.on('line', (line) => {
  const packet = JSON.parse(line);
  if (started) {
    control(packet);
    return;
  }
  started = true;
  run(packet)
    .then((result) => write({ type: 'done', result: result || {} }))
    .catch((error) => {
      if (stopping && !nativeReady) write({ type: 'done', result: { note: '已停止。' } });
      else write({ type: 'failure', error: error.message, uncertain: nativeReady && !!rpc?.error });
    })
    .finally(() => {
      clearTimeout(stopTimer);
      rpc?.close();
      lines.close();
      process.stdin.destroy();
    });
});
process.stdin.on('end', () => rpc?.close(new Error('会话服务连接已结束。')));
