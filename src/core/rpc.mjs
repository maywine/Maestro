// Both agent protocols use newline-delimited JSON on the SSH channel.
import { createInterface } from 'node:readline';

export class Rpc {
  constructor(child, onNotification, onRequest) {
    this.child = child;
    this.nextId = 0;
    this.pending = new Map();
    this.stderr = '';
    this.error = null;
    this.closed = new Promise(resolve => { this.signalClose = resolve; });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      if (!line.trim() || this.error) return;
      try { this.receive(JSON.parse(line), onNotification, onRequest); }
      catch (err) { this.close(new Error(`无法处理远端协议消息：${err.message}`)); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-1600); });
    child.on('error', err => this.close(err));
    child.stdin.on('error', err => this.close(err));
    child.on('close', code => this.close(new Error(this.stderr.trim() || `远端连接已结束（${code ?? '中断'}）。`)));
  }

  write(packet) {
    if (this.error) throw this.error;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
  }

  request(method, params, timeout = 45000) {
    if (this.error) return Promise.reject(this.error);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeout && setTimeout(() => this.close(new Error(`远端请求 ${method} 超时。`)), timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ method, params, id }); }
      catch (err) { this.close(err); }
    });
  }

  notify(method, params) { this.write({ method, params }); }

  receive(packet, onNotification, onRequest) {
    if (!packet.method) {
      const waiter = this.pending.get(packet.id);
      if (!waiter) return;
      this.pending.delete(packet.id);
      clearTimeout(waiter.timer);
      if (packet.error) waiter.reject(Object.assign(new Error(packet.error.message || '远端请求失败。'), { remote: true, code: packet.error.code }));
      else waiter.resolve(packet.result);
      return;
    }
    if (packet.id == null) {
      onNotification(packet.method, packet.params ?? {});
      return;
    }
    Promise.resolve().then(() => onRequest(packet.method, packet.params ?? {}, packet.id))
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
    this.child.stdin.end();
    // Give the remote CLI a chance to flush its native session before closing SSH.
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const timer = setTimeout(() => this.child.kill(), 1200);
      timer.unref();
      this.child.once('close', () => clearTimeout(timer));
    }
  }
}

export function unsupported(method) {
  return Object.assign(new Error(`客户端尚不支持 ${method}。`), { code: -32601 });
}
