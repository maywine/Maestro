import type { AgentContext, Job, LiveCommand, Steer } from '../core/protocol.ts';
import type { ModelPreference } from '../core/types.ts';
import { randomUUID } from 'node:crypto';
import { runCodex } from '../core/codex.ts';
import { runAgy } from '../core/agy.ts';
import { messageInput, projectInput } from '../core/input.ts';
import { jsonLines } from '../core/jsonLines.ts';
import { probeProject, hostDiagnostics, inspectHost, inspectWorktree } from '../core/ssh.ts';
import type { Rpc } from '../core/rpc.ts';
import { connectAgent } from './agent.ts';
import { UnconfirmedGoalError } from '../core/codexCommands.ts';
import { history, MissingGoalAnchor, replayGoalHistory } from './history.ts';

delete process.env.ELECTRON_RUN_AS_NODE;
process.stdout.on('error', (err) => {
  if ((err as NodeJS.ErrnoException).code !== 'EPIPE') throw err;
  rpc?.close();
  process.exit(0);
});
const write = (packet: object) => process.stdout.write(JSON.stringify(packet) + '\n');
let rpc: Rpc, interrupt: (() => unknown) | undefined, steer: Steer | null;
let stopping = false, ready: (() => void) | undefined, stopTimer: NodeJS.Timeout | undefined;
let command: LiveCommand | undefined;
type Supplement = {type: 'steer' | 'codexCommand'; key: string; nativeTurn: string; message: Job['message']; preference?: ModelPreference};
type Control = Supplement | {type: 'ready' | 'stop'} | {type: 'answer'; key: string; answer?: string};
let nativeReady = false, checkpointReady = false;
let interrupting: Promise<unknown> | undefined;
const questions = new Map<string, (answer: string | null) => void>();
let commandFinished = Promise.resolve();
const supplements = new Set<Promise<void>>();
async function supplement(packet: Supplement) {
  try {
    if (packet.type === 'codexCommand') {
      if (!command || stopping) throw new Error('当前轮次无法处理会话命令。');
      const note = await command(packet.preference
        ? { nativeTurn: packet.nativeTurn, preference: packet.preference }
        : messageInput(packet.message));
      write({ type: 'steered', key: packet.key, note });
      return;
    }
    if (!steer || stopping) throw new Error('本轮已结束或正在停止。');
    await steer(packet.nativeTurn, packet.key, messageInput(packet.message));
    write({ type: 'steered', key: packet.key });
  } catch (error) {
    const prefix = packet.preference ? '' : packet.type === 'codexCommand' ? '会话命令失败。' : '追加消息未获确认。';
    write({ type: 'steered', key: packet.key, error: prefix + (error instanceof Error ? error.message : String(error)) });
  }
}
function control(packet: Control) {
  if (packet.type === 'steer' || packet.type === 'codexCommand') {
    const work = packet.type === 'codexCommand' ? commandFinished.then(() => supplement(packet)) : supplement(packet);
    if (packet.type === 'codexCommand') commandFinished = work;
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
    interrupting = Promise.resolve()
      .then(interrupt)
      .catch((error) => rpc?.close(error));
    stopTimer = setTimeout(() => rpc?.close(new Error('停止操作尚未得到 CLI 确认。')), 5000);
  }
}
async function run(job: Job) {
  job.project = projectInput({ ...job.project, target: process.env.MAESTRO_HOST || 'maestro-host' });
  if (job.mode==='releaseCommit' || job.mode==='releasePreview' || job.mode==='preventionScan') return inspectWorktree(job.project,job,120000);
  if (job.mode==='releasePreflight'||job.mode==='releaseTrigger' || job.mode==='releaseJenkins') return inspectHost(job.project,'jenkins',{
    checkOnly:job.mode==='releasePreflight',job:job.ship!.jenkins,commit:job.ship!.commit,trigger:job.mode==='releaseTrigger',
    queueId:job.ship!.jenkinsQueueId,buildNumber:job.ship!.jenkinsBuild
  },60000);
  if (job.mode==='releaseOrigin' || job.mode==='releaseTarget' || job.mode==='releaseValidate' || job.mode==='releasePoll' || job.mode==='releasePush' || job.mode==='releaseReply')
    return inspectHost(job.project,'gitlab',{cwd:job.project.cwd,ship:job.ship,action:job.mode},240000);
  if (job.mode === 'jointCheck') {
    const verify=async()=>{
      for(const m of job.joint!.members){
        for(const expected of m.refs||[])await inspectHost(job.project,'gitlab',{cwd:m.project.cwd,expected},30000);
      }
    };
    await verify();
    const result=await inspectWorktree(job.project,job,65*60*1000);
    await verify();
    return result;
  }
  if (job.mode === 'fixBatchCheck') return inspectWorktree(job.project,job,31 * 60 * 1000);
  if (job.mode === 'fixBatchDeliver') return inspectWorktree(job.project,job,5 * 60 * 1000);
  if (job.mode === 'fixDeliveryVerify') return inspectWorktree(job.project,job);
  if (job.mode === 'fixInspect') {
    const expected = job.tree?.gitlab;
    if (expected) await inspectHost(job.project,'gitlab',{cwd:job.project.cwd,expected},30000);
    return inspectWorktree(job.project,job,31 * 60 * 1000);
  }
  if (job.mode === 'projectCapabilities' || job.mode === 'fixBatchBase' || job.mode === 'causeCommits' || job.mode === 'replayResolve' || job.mode === 'replayCommits') return inspectWorktree(job.project,job);
  if (job.mode === 'treeInspect' || job.mode === 'treeClean') return inspectWorktree(job.project, job);
  if (job.mode === 'diagnostics') return hostDiagnostics(job.project);
  if (job.mode === 'probe') return await probeProject(job.project);
  if (job.mode !== 'send') return await history(job);
  checkpointReady = !!job.goalCheckpoint;
  if (job.inspectNative) {
    const snapshot = await history({ ...job, mode: 'inspect' });
    if ('active' in snapshot && snapshot.active) throw new Error('原终端仍在执行任务。请在终端结束本轮后继续。');
  }
  async function persist(packet: object) {
    const ack = Promise.withResolvers<void>();
    ready = ack.resolve;
    write(packet);
    await Promise.race([ack.promise, rpc.closed.then(err => { throw err; })]);
    if (stopping) throw new Error('连接已停止。');
  }
  async function restoreGoalHistory(expectedStatus?: string, beforeLiveTurn?: () => string | undefined, startingNewTurn = false) {
    const checkpoint = job.goalCheckpoint;
    if (!checkpoint) return;
    try {
      const { entries, lastTurn, active, goalStatus } = await replayGoalHistory(rpc, job, expectedStatus, beforeLiveTurn);
      if (startingNewTurn && (active || goalStatus === 'active' || (job.goalAction === 'start' && goalStatus !== 'cleared')))
        throw new Error('原生任务状态已变化，请先核对当前目标。');
      const release = startingNewTurn && (goalStatus === 'complete' || goalStatus === 'cleared');
      const newRun = !!beforeLiveTurn && !job.goalNeedsResume;
      await persist({ type: 'goalHistory', entries, nativeTurn: lastTurn, release, newRun });
      if (release) job.goalCheckpoint = ctx.session.goalCheckpoint = undefined;
      else if (lastTurn) job.goalCheckpoint = { nativeId: checkpoint.nativeId, turnId: lastTurn, after: true };
    } catch (cause) {
      if (cause instanceof MissingGoalAnchor) throw cause;
      throw new UnconfirmedGoalError(cause);
    }
  }
  const ctx: AgentContext = {
    measureUsage: job.measureUsage,
    literalPrompt: job.literalPrompt,
    session: { nativeId: job.nativeId, model: job.model, effort: job.effort, serviceTier: job.serviceTier,
      goalAction: job.goalAction, goalCheckpoint: job.goalCheckpoint, goalNeedsResume: job.goalNeedsResume, goalResumeOnly: job.goalResumeOnly },
    setServiceTier: serviceTier => { ctx.session.serviceTier = serviceTier; write({ type: 'serviceTier', serviceTier }); },
    setCommand: fn => { command = fn; },
    setModel: model => write({ type: 'model', model }),
    previousStatus: job.codexStatus,
    previousAgyStatus: job.agyStatus,
    agyStatus: agyStatus => write({ type: 'agyStatus', agyStatus }),
    project: job.project,
    message: messageInput(job.message),
    entry: (entry) => write({ type: 'entry', entry }),
    codexStatus: (codexStatus) => write({ type: 'codexStatus', codexStatus }),
    connect: (notify, request) => connectAgent(job, notify, request, connection => {
      rpc = connection;
      if (stopping || process.stdin.readableEnded) rpc.close(new Error('连接已停止。'));
    }),
    syncBeforeNewTurn: () => restoreGoalHistory(undefined, undefined, true),
    restoreGoalHistory: beforeLiveTurn => restoreGoalHistory(undefined, beforeLiveTurn),
    checkpoint: async goalCheckpoint => {
      await persist({ type: 'goalCheckpoint', goalCheckpoint });
      checkpointReady = true;
    },
    ready: async (nativeId) => {
      if (!nativeId || (job.nativeId && nativeId !== job.nativeId))
        throw new Error('远端返回了不同的原生会话 ID。');
      await persist({ type: 'native', nativeId });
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
          new Promise<string | null>((resolve) => {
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
  command = undefined;
  await Promise.all(supplements);
  const pausedByStop = stopping && typeof note === 'object' && note.goalStatus === 'paused';
  const action = ctx.session.goalAction;
  if (!pausedByStop && job.goalCheckpoint && typeof note === 'object' && (!action || action === 'resume' || note.goalStatus === 'cleared')) {
    try { await restoreGoalHistory(note.goalStatus); }
    catch (cause) {
      if (job.goalAction !== 'clear' || !job.goalCheckpoint.checked || note.goalStatus !== 'cleared' ||
          !(cause instanceof MissingGoalAnchor) || !cause.cleared) throw cause;
      return { ...note, note: '目标已清除。历史同步位置已失效，未回放的记录请在原生会话中查看。' };
    }
  }
  return typeof note === 'object' ? note : { note };
}
let started = false;
jsonLines(process.stdin).on('data', (line: string) => {
  const packet = JSON.parse(line);
  if (started) {
    control(packet);
    return;
  }
  started = true;
  run(packet)
    .finally(async () => { if (interrupting) await Promise.race([interrupting, rpc.closed]); })
    .then((result) => write({ type: 'done', result: result || {} }))
    .catch((error) => {
      if (stopping && !nativeReady && !checkpointReady) write({ type: 'done', result: { note: '已停止。' } });
      else write({ type: 'failure', error: error.message, uncertain: error instanceof UnconfirmedGoalError || error instanceof MissingGoalAnchor || (nativeReady || checkpointReady) && !!rpc?.error });
    })
    .finally(() => {
      clearTimeout(stopTimer);
      rpc?.close();
      process.stdin.destroy();
    });
});
process.stdin.on('end', () => rpc?.close(new Error('会话服务连接已结束。')));
