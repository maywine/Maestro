import { once } from 'node:events';
import { createConnection } from 'node:net';
import { runsCodexGoal } from '../core/commands.ts';
import type { Job } from '../core/protocol.ts';
import { Rpc, type NotificationHandler, type RequestHandler } from '../core/rpc.ts';
import { codexDaemon, openAgent } from '../core/ssh.ts';

export async function connectAgent(job: Job, notify: NotificationHandler, request: RequestHandler, opened?: (rpc: Rpc) => void) {
  const { agent, project, mode } = job;
  const nativeId = mode === 'send' || mode === 'commands' || mode === 'agyStatus' ? job.nativeId : undefined;
  if (agent === 'agy') {
    const rpc = new Rpc(openAgent(project, agent, nativeId), notify, request);
    opened?.(rpc);
    return { rpc, version: undefined };
  }
  const experimentalApi = mode === 'send' || mode === 'goalStatus' || mode === 'recover' && (!!job.goalAction || runsCodexGoal(job.message.text));
  async function initialize(rpc: Rpc, timeout?: number) {
    opened?.(rpc);
    try {
      const result = await rpc.request('initialize', { clientInfo: { name: 'maestro', title: 'Maestro', version: '0.2.2' }, capabilities: experimentalApi ? { experimentalApi: true } : {} }, timeout);
      rpc.notify('initialized', {});
      return { rpc, version: result.userAgent?.match(/^[^/\s]+\/(\d[^\s]*)/)?.[1] };
    } catch (error) {
      rpc.close();
      throw error;
    }
  }
  const daemon = await codexDaemon(project);
  if (daemon) {
    const { WebSocket } = await import('ws');
    const socket = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection({ path: daemon.socketPath }),
      handshakeTimeout: 3000, perMessageDeflate: false,
    });
    try {
      await once(socket, 'open');
      return await initialize(new Rpc(socket, notify, request), 3000);
    } catch {
      socket.terminate();
    }
  }
  return initialize(new Rpc(openAgent(project, agent), notify, request));
}
