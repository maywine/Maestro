import { execFile, spawn } from 'node:child_process';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { directoryPath } from './input.mjs';
import { Rpc, unsupported } from './rpc.mjs';

const execute = promisify(execFile);
const listCommand = String.raw`exec sh -c '
IFS= read -r directory || exit 72
if [ -z "$directory" ]; then directory="$HOME"; fi
cd "$directory" 2>/dev/null && [ -r . ] && [ -x . ] || exit 72
printf "%s\000" "$PWD"
for child in ./* ./.[!.]* ./..?*; do
  if [ -d "$child" ]; then printf "%s\000" "$child"; fi
done'`;

function sshArgs(target, command) {
  const config = process.env.MAESTRO_SSH_CONFIG;
  return [
    ...(config ? ['-F', config] : []),
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2', '--', target, command,
  ];
}

export function connectService(project) {
  const args = sshArgs(project.target, 'exec "$HOME/.local/bin/maestro" bridge');
  const child = spawn('ssh', args, { stdio: 'pipe', windowsHide: true });
  return new Rpc(child, () => {}, method => { throw unsupported(method); });
}

export async function readRemoteDirectory(target, path) {
  const result = execute('ssh', sshArgs(target, listCommand), {
    timeout: 20000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
  });
  result.child.stdin.on('error', () => result.child.kill());
  result.child.stdin.end(path + '\n');
  let stdout;
  try {
    ({ stdout } = await result);
  } catch (error) {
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
