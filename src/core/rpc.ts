import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type WebSocket from 'ws';
import type { Notification, ServerRequest, RpcResults } from './protocol.ts';
// Both agent protocols use newline-delimited JSON on the SSH channel.
import { createInterface } from 'node:readline';

export type NotificationHandler = (...event: Notification) => void;
export type RequestHandler = (...request: ServerRequest) => unknown;
const maxFrameBytes = 16 * 1024 * 1024;
interface Envelope {
  id?: number | string; method?: string; params?: object; result?: unknown;
  error?: {code?: number; message?: string};
}
export interface Connection {
  request<M extends keyof RpcResults>(method: M, params: object, timeout?: number, onTimeout?: 'close' | 'reject'): Promise<RpcResults[M]>;
  error?: Error | null;
  readonly closed?: Promise<Error>;
  close(): void;
}

export class Rpc implements Connection {
  private readonly transport: ChildProcessWithoutNullStreams | WebSocket;
  private nextId: number;
  private pending = new Map<number, {resolve: (value: unknown) => void; reject: (error: unknown) => void; timer?: NodeJS.Timeout}>();
  private stderr: string;
  error: Error | null;
  readonly closed: Promise<Error>;
  private signalClose!: (err: Error) => void;
  constructor(transport: ChildProcessWithoutNullStreams | WebSocket, onNotification: NotificationHandler, onRequest: RequestHandler) {
    this.transport = transport;
    this.nextId = 0;
    this.stderr = '';
    this.error = null;
    this.closed = new Promise(resolve => { this.signalClose = resolve; });
    const receive = (line: string) => {
      if (!line.trim() || this.error) return;
      try { this.receive(JSON.parse(line), onNotification, onRequest); }
      catch (err) { this.close(new Error(`无法处理远端协议消息：${err instanceof Error ? err.message : err}`)); }
    };
    if (!('stdin' in transport)) {
      transport.on('message', data => receive(data.toString()));
      transport.on('error', err => this.close(err));
      transport.on('close', code => this.close(new Error(`Codex 守护进程连接已结束（${code}）。`)));
      return;
    }
    const child = transport;
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', receive);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-1600); });
    child.on('error', err => this.close(err));
    child.stdin.on('error', err => this.close(err));
    child.on('close', code => this.close(new Error(this.stderr.trim() || `远端连接已结束（${code ?? '中断'}）。`)));
  }

  get shared() { return !('stdin' in this.transport); }

  write(packet: object) {
    if (this.error) throw this.error;
    const data = JSON.stringify({ jsonrpc: '2.0', ...packet });
    if ('stdin' in this.transport) this.transport.stdin.write(data + '\n');
    else if (Buffer.byteLength(data) <= maxFrameBytes) this.transport.send(data);
    else {
      const bytes = Buffer.from(data);
      for (let start = 0; start < bytes.length; start += maxFrameBytes) {
        const end = start + maxFrameBytes;
        this.transport.send(bytes.subarray(start, end), {binary: false, fin: end >= bytes.length});
      }
    }
  }

  request<M extends keyof RpcResults>(method: M, params: object, timeout = 45000, onTimeout: 'close' | 'reject' = 'close'): Promise<RpcResults[M]> {
    if (this.error) return Promise.reject(this.error);
    const id = ++this.nextId;
    return new Promise<unknown>((resolve, reject) => {
      const timer = timeout ? setTimeout(() => {
        const error = new Error(`远端请求 ${method} 超时。`);
        if (onTimeout === 'close') this.close(error);
        else {
          this.pending.delete(id);
          reject(error);
        }
      }, timeout) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ method, params, id }); }
      catch (err) { this.close(err instanceof Error ? err : new Error(String(err))); }
    }) as Promise<RpcResults[M]>;
  }

  notify(method: string, params: object) { this.write({ method, params }); }

  receive(packet: Envelope, onNotification: NotificationHandler, onRequest: RequestHandler) {
    if (!packet.method) {
      if (typeof packet.id !== 'number') return;
      const waiter = this.pending.get(packet.id);
      if (!waiter) return;
      this.pending.delete(packet.id);
      clearTimeout(waiter.timer);
      if (packet.error) waiter.reject(Object.assign(new Error(packet.error.message || '远端请求失败。'), { remote: true, code: packet.error.code }));
      else waiter.resolve(packet.result);
      return;
    }
    if (packet.id == null) {
      onNotification(...[packet.method, packet.params ?? {}] as Notification);
      return;
    }
    Promise.resolve().then(() => onRequest(...[packet.method, packet.params ?? {}, packet.id] as ServerRequest))
      .then(result => { if (!this.error) this.write({ id: packet.id, result }); })
      .catch(err => {
        if (!this.error) this.write({ id: packet.id, error: { code: err.code || -32603, message: err.message } });
      });
  }

  close(error = new Error('连接已关闭。')) {
    if (this.error) return;
    this.error = error;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
    this.signalClose(error);
    const child = this.transport;
    if (!('stdin' in child)) {
      child.close();
      return;
    }
    child.stdin.end();
    // Give the remote CLI a chance to flush its native session before closing SSH.
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => child.kill(), 1200);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
    }
  }
}

export async function optionalHostRequest<T>(request: Promise<T>): Promise<T | undefined> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof Error && 'remote' in error && error.remote === true && 'code' in error &&
        (error.code === -32601 || (error.code === -32000 && error.message === '未知的服务请求'))) return undefined;
    throw error;
  }
}

export function unsupported(method: string) {
  return Object.assign(new Error(`客户端尚不支持 ${method}。`), { code: -32601 });
}
