import type { ExecFileException } from 'node:child_process';
import { execFile, spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { directoryPath, sshTarget } from './input.ts';
import { localMac } from './types.ts';
import { Rpc, unsupported } from './rpc.ts';

const execute = promisify(execFile);
const listCommand = String.raw`exec sh -c '
IFS= read -r directory || exit 72
if [ -z "$directory" ]; then directory="$HOME"; fi
cd "$directory" 2>/dev/null && [ -r . ] && [ -x . ] || exit 72
printf "%s\000" "$PWD"
for child in ./* ./.[!.]* ./..?*; do
  if [ -d "$child" ]; then printf "%s\000" "$child"; fi
done'`;

const createDirectoryCommand = String.raw`exec sh -c '
IFS= read -r directory || exit 1
if ! mkdir "$directory" 2>/dev/null; then
  if [ -e "$directory" ] || [ -L "$directory" ]; then
    echo "此目录下已有同名文件或文件夹，请换一个名称。" >&2
  else
    echo "无法创建文件夹，请检查上级目录和写入权限。" >&2
  fi
  exit 1
fi'`;

function sshArgs(target: string, command: string) {
  const config = process.env.MAESTRO_SSH_CONFIG;
  return [
    ...(config ? ['-F', config] : []),
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2', '--', target, command,
  ];
}

export function hostCommand(target: string, command: string): [string, string[]] {
  const host = sshTarget(target);
  if (host === localMac) return ['/bin/sh', ['-c', command]];
  if (!host.startsWith('wsl:')) return ['ssh', sshArgs(host, command)];
  const parts = host.slice(4).split('@');
  const distribution = parts.at(-1)!;
  const login = parts.length === 2 ? ['--user', parts[0]] : [];
  return ['wsl.exe',['--distribution',distribution,...login,'--exec','sh','-c',command]];
}

export async function hostExec(target: string, command: string, input: string | Buffer | Readable = '', timeout = 30000) {
  const result = execute(...hostCommand(target, command), {timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true});
  const stdin = result.child.stdin!;
  const source = input instanceof Readable ? input : Readable.from(input.length ? [input] : []);
  const transfer = pipeline(source, stdin).catch(error => {
    if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') result.child.kill();
    throw error;
  });
  const [response, written] = await Promise.allSettled([result,transfer]);
  if (response.status === 'rejected') {
    const err = response.reason as ExecFileException & {stderr?: string};
    throw new Error(err.stderr?.trim() || (err.killed ? '开发机请求超时。' : err.message));
  }
  if (written.status === 'rejected') throw written.reason;
  return response.value.stdout;
}

export async function listDistributions() {
  if (process.platform !== 'win32') return [];
  const {stdout} = await execute('wsl.exe', ['--list', '--quiet'], {encoding: 'buffer', windowsHide: true, timeout: 10000});
  return stdout.toString(stdout.includes(0) ? 'utf16le' : 'utf8').replace(/^\uFEFF/u, '').split(/\r?\n/u)
    .map(name => name.trim()).filter(name => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u.test(name));
}

export function connectService(project: {target: string}) {
  const child = spawn(...hostCommand(project.target, 'exec "$HOME/.local/bin/maestro" bridge'), { stdio: 'pipe', windowsHide: true });
  return new Rpc(child, () => {}, (...[method]) => { throw unsupported(method); });
}

export async function createRemoteDirectory(target: string, parent: string, name: string) {
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' || /[/\\\x00-\x1f\x7f]/u.test(name))
    throw new Error('请输入单个文件夹名称，不能使用 .、..、路径分隔符或控制字符。');
  if (Buffer.byteLength(name) > 255) throw new Error('文件夹名称过长，请缩短后重试。');
  const path = directoryPath(posix.join(directoryPath(parent), name));
  await hostExec(target, createDirectoryCommand, path + '\n', 20000);
  return path;
}

export async function readRemoteDirectory(target: string, path: string) {
  const result = execute(...hostCommand(target, listCommand), {
    timeout: 20000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  result.child.stdin!.on('error', () => result.child.kill());
  result.child.stdin!.end(path + '\n');
  let stdout;
  try {
    ({ stdout } = await result);
  } catch (cause) {
    const error = cause as ExecFileException & {stderr?: string};
    if (error.code === 72) throw new Error('无法进入或读取远端目录，请检查路径和权限。');
    if (error.killed) throw new Error('读取远端目录超时，请重试。');
    throw new Error('无法通过 SSH 读取目录。' + (error.stderr?.trim() || error.message));
  }
  if (!stdout.startsWith('/') || !stdout.endsWith('\0')) throw new Error('远端未返回有效的目录列表。');
  const [current, ...entries] = stdout.slice(0, -1).split('\0');
  const cwd = directoryPath(current);
  const directories = entries.filter(entry => /^\.\/[^/\x00-\x1f\x7f]+$/u.test(entry)).map(entry => entry.slice(2));
  const order = new Intl.Collator(undefined, { numeric: true });
  directories.sort((a, b) => Number(a.startsWith('.')) - Number(b.startsWith('.')) || order.compare(a, b));
  return { path: cwd, parent: posix.dirname(cwd), directories };
}
