import type { Agent, AgentProject, Probe, ProjectInput } from './types.ts';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { projectInput, agentName } from './input.ts';
import { localMac, usesDefaultMacCodex } from './types.ts';
import { agyQuotaBuckets } from './agyStatus.ts';

const execute = promisify(execFile);
export const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const setup = 'PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"; export PATH; cd "$1" || { echo "项目目录无法访问: $1" >&2; exit 72; }; shift; ';
const agentProxy = [
  'proxy_file="$HOME/.config/maestro/agent-proxy.env";',
  'if [ -f "$proxy_file" ]; then',
  'while IFS= read -r setting || [ -n "$setting" ]; do',
  'case "$setting" in HTTP_PROXY=*|HTTPS_PROXY=*|ALL_PROXY=*|NO_PROXY=*|http_proxy=*|https_proxy=*|all_proxy=*|no_proxy=*) export "$setting";; esac;',
  'done < "$proxy_file" || exit 1; fi;',
].join(' ');

function agentCommand(project: AgentProject, script: string, args: string[]): [string, string[]] {
  if (project.target === localMac) {
    const managed = args[0] === 'codex' ? 'PATH="$PATH:${CODEX_HOME:-$HOME/.codex}/packages/app-server-daemon/current/bin"; ' : '';
    return ['/bin/sh', ['-c', setup + managed + script, 'maestro', project.cwd, ...args]];
  }
  const command = ['exec sh -c', quote(setup + script), 'maestro', ...[project.cwd, ...args].map(quote)].join(' ');
  return ['ssh', [
    ...(process.env.MAESTRO_HOST_CONFIG ? ['-F', process.env.MAESTRO_HOST_CONFIG] : []),
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', project.target, command,
  ]];
}

function spawnAgentCommand(project: AgentProject, script: string, args: string[]) {
  return spawn(...agentCommand(project, script, args), { stdio: 'pipe', windowsHide: true, shell: false });
}

export async function readGitBranch(project: AgentProject) {
  const result = execute(...agentCommand(project, 'exec git symbolic-ref --quiet --short HEAD', []),
    { timeout: 4000, maxBuffer: 8192, windowsHide: true });
  result.child.stdin!.on('error', () => {});
  result.child.stdin!.end();
  const { stdout } = await result;
  return stdout.trim();
}

export async function listAgyModels(project: AgentProject) {
  const result = execute(...agentCommand(project, agentProxy + ' exec "$1" models', [project.agyBin]),
    { timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true });
  result.child.stdin!.on('error', () => {});
  result.child.stdin!.end();
  const { stdout } = await result;
  return stdout.split(/\r?\n/).flatMap(line => {
    const [modelId, name] = line.split('\t');
    return modelId?.trim() && name?.trim() ? [{ modelId: modelId.trim(), name: name.trim() }] : [];
  });
}

export async function readAgyQuota(project: AgentProject) {
  const command = agentProxy + `
if ! "$1" --help 2>&1 | grep -Eq '^[[:space:]]+usage[[:space:]]'; then
  echo '当前 agy 未提供额度查询命令。' >&2
  exit 1
fi
exec "$1" usage --json`;
  const result = execute(...agentCommand(project, command, [project.agyBin]), { timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true });
  result.child.stdin!.on('error', () => {});
  result.child.stdin!.end();
  let stdout: string;
  try { ({ stdout } = await result); }
  catch (error) {
    const detail = (error as {stderr?: string}).stderr?.trim();
    throw new Error(detail || '无法读取 agy 额度，请检查连接和登录状态。');
  }
  return agyQuotaBuckets(stdout);
}

export async function agyHistoryScope(project: AgentProject, ids: string[]): Promise<Record<string, boolean>> {
  const result = execute(...agentCommand(project, 'PATH="$HOME/.local/bin:$PATH" exec "${MAESTRO_HELPER:-maestro}" agy-scope', []), { timeout: 30000, windowsHide: true });
  result.child.stdin!.on('error', () => result.child.kill());
  result.child.stdin!.end(JSON.stringify(ids));
  try {
    const { stdout } = await result;
    return JSON.parse(stdout);
  } catch (cause) {
    const error = cause as Error & {stderr?: string};
    throw new Error('无法核对 agy 会话的项目目录。' + (error.stderr?.trim() || error.message));
  }
}

export function openAgent(input: ProjectInput, provider: Agent, nativeId?: string) {
  const p = projectInput(input);
  const agent = agentName(provider);
  if (agent === 'agy' && nativeId) {
    return spawnAgentCommand(p, agentProxy + ' PATH="$HOME/.local/bin:$PATH" exec "${MAESTRO_HELPER:-maestro}" resume-agy "$@"', [nativeId, p.agyBin]);
  }
  const command = agent === 'codex' ? [p.codexBin, 'app-server'] : [p.agyBin, 'acp'];
  return spawnAgentCommand(p, agentProxy + ' exec "$@"', command);
}

export async function codexDaemon(project: AgentProject) {
  if (!usesDefaultMacCodex(project, 'codex') || process.env.CODEX_EXEC_SERVER_URL) return;
  const script = 'test ! -f "$HOME/.config/maestro/agent-proxy.env" && exec "$1" app-server daemon version';
  const result = execute(...agentCommand(project, script, [project.codexBin]), { timeout: 3000, maxBuffer: 16384 });
  result.child.stdin!.on('error', () => {});
  result.child.stdin!.end();
  try {
    const { status, socketPath, appServerVersion } = JSON.parse((await result).stdout);
    if (status === 'running' && typeof socketPath === 'string' && isAbsolute(socketPath) && typeof appServerVersion === 'string')
      return { socketPath, version: appServerVersion };
  } catch {}
}

export function probeProject(input: ProjectInput): Promise<Probe> {
  const p = projectInput(input);
  const probe = 'for bin do if test -x "$(command -v "$bin")" && test ! -d "$(command -v "$bin")"; then echo maestro:yes; else echo maestro:no; fi; done';
  const child = spawnAgentCommand(p, probe, [p.codexBin, p.agyBin]);
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('SSH 检测超时。')); }, 18000);
    child.stdout.on('data', buf => { stdout = (stdout + buf).slice(-4096); });
    child.stderr.on('data', buf => { stderr = (stderr + buf).slice(-2048); });
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('close', code => {
      clearTimeout(timer);
      const bins = stdout.trim().split(/\r?\n/).filter(line => /^maestro:(yes|no)$/.test(line));
      if (code === 255) return reject(new Error('宿主机 SSH 连接失败。' + stderr.trim()));
      if (code || bins.length !== 2) return reject(new Error(stderr.trim() || '远端未返回项目检测结果。'));
      resolve({ codex: bins[0] === 'maestro:yes', agy: bins[1] === 'maestro:yes' });
    });
    child.stdin.end();
  });
}

export async function hostDiagnostics(project: AgentProject) {
  const script = agentProxy + ` printf '%s\\000%s\\000' "$(id -un)" "$HOME"
for bin do
  path=$(command -v "$bin") || path=
  version=
  if test -f "$path" && test -x "$path"; then
    version=$(${project.target === localMac ? '' : 'timeout 8 '}"$path" --version 2>/dev/null | head -1)
  else
    path=
  fi
  printf '%s\\000' "$path $version"
done`;
  const r = execute(...agentCommand(project,script,[project.codexBin, project.agyBin]), {timeout: 35000, windowsHide: true});
  r.child.stdin!.on('error', () => {}); r.child.stdin!.end();
  const [result, daemon] = await Promise.all([r, codexDaemon(project)]);
  const [user, home, codex, agy] = result.stdout.split('\0').map(s => s.trim());
  return {user, home, codex: daemon ? `${codex} · 守护进程 ${daemon.version}` : codex, agy};
}

export async function inspectWorktree(project: AgentProject, request: object, timeout = 65000) {
  return inspectHost(project, 'worktree', request, timeout);
}

export async function inspectHost(project: AgentProject, script: 'worktree' | 'gitlab' | 'jenkins', request: object, timeout = 65000) {
  const source = await readFile(new URL('./' + script + '.py', import.meta.url), 'utf8');
  const result = execute(...agentCommand(project, 'exec python3 -I -c "$1"', [source]),
    { timeout, maxBuffer: 4 * 1024 * 1024 });
  result.child.stdin!.on('error', () => {});
  result.child.stdin!.end(JSON.stringify(request));
  try {
    const { stdout } = await result;
    return JSON.parse(stdout);
  } catch (error) {
    const fallback = script === 'gitlab' ? '无法核对 GitLab MR，请检查开发机连接和 glab 登录状态。' : '无法读取开发机上的工作树。';
    throw new Error((error as {stderr?: string}).stderr?.trim() || fallback);
  }
}
