import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Rpc, type NotificationHandler } from '../src/core/rpc.ts';

function connection(notify: NotificationHandler = () => {}) {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout, stderr: new PassThrough() });
  const rpc = new Rpc(child as unknown as ChildProcessWithoutNullStreams, notify, () => {});
  return { rpc, stdout };
}

test('命令输出中的 Unicode 分隔符跨数据块时保留原文，后续消息仍能读取', async t => {
  const outputs: string[] = [];
  const { rpc, stdout } = connection((method, params) => {
    if (method === 'item/commandExecution/outputDelta') outputs.push(params.delta);
  });
  t.after(() => rpc.close());
  const frame = (delta: string) => JSON.stringify({method: 'item/commandExecution/outputDelta', params: {itemId: 'tool', delta}});
  const first = '首行\u2028下一行\u2029下一段\n末尾';
  const bytes = Buffer.from(frame(first) + '\r');
  const response = rpc.request('hello', {}, 2000);
  for (const byte of bytes) stdout.write(Buffer.of(byte));
  stdout.write('\n' + frame('第二条') + '\n\n{"id":1,"result":"ok"}\n');
  assert.equal(await response, 'ok');
  assert.deepEqual(outputs, [first, '第二条']);
  assert.equal(rpc.error, null);
});

test('分页历史中的长命令输出保留分隔符，最后一条完整消息可以没有换行', async t => {
  const { rpc, stdout } = connection();
  t.after(() => rpc.close());
  const output = '例'.repeat(940000) + '\u2028下一行\u2029尾段';
  const result = {data: [{id: 'turn', status: 'completed', items: [{type: 'commandExecution', id: 'tool', aggregatedOutput: output}]}]};
  const response = rpc.request('thread/turns/list', {threadId: 'thread'}, 2000);
  const bytes = Buffer.from(JSON.stringify({id: 1, result}));
  for (let start = 0; start < bytes.length; start += 65536) stdout.write(bytes.subarray(start, start + 65536));
  stdout.end();
  assert.deepEqual(await response, result);
});

test('真正截断的 JSON 仍会关闭连接并拒绝待处理请求', async () => {
  const { rpc, stdout } = connection();
  const response = rpc.request('hello', {}, 2000);
  stdout.end('{"id":1,"result":"缺少结尾\n{"id":1,"result":"后续消息"}\n');
  await assert.rejects(response, /无法处理远端协议消息/);
  assert.equal(await rpc.closed, rpc.error);
});
