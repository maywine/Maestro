import type { Agent, AgentProject, Probe, ProjectInput } from './types.ts';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { projectInput, agentName } from './input.ts';

const execute = promisify(execFile);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const setup = 'PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"; export PATH; cd "$1" || { echo "项目目录无法访问: $1" >&2; exit 72; }; shift; ';
const agentProxy = [
  'proxy_file="$HOME/.config/maestro/agent-proxy.env";',
  'if [ -f "$proxy_file" ]; then',
  'while IFS= read -r setting || [ -n "$setting" ]; do',
  'case "$setting" in HTTP_PROXY=*|HTTPS_PROXY=*|ALL_PROXY=*|NO_PROXY=*|http_proxy=*|https_proxy=*|all_proxy=*|no_proxy=*) export "$setting";; esac;',
  'done < "$proxy_file" || exit 1; fi;',
].join(' ');

function sshArgs(project: AgentProject, script: string, args: string[]) {
  const command = ['exec sh -c', quote(setup + script), 'maestro', ...[project.cwd, ...args].map(quote)].join(' ');
  return [
    ...(process.env.MAESTRO_HOST_CONFIG ? ['-F', process.env.MAESTRO_HOST_CONFIG] : []),
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=12',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', project.target, command,
  ];
}

function ssh(project: AgentProject, script: string, args: string[]) {
  return spawn('ssh', sshArgs(project, script, args), { stdio: 'pipe', windowsHide: true, shell: false });
}

export async function readGitBranch(project: AgentProject) {
  const result = execute('ssh', sshArgs(project, 'exec git symbolic-ref --quiet --short HEAD', []),
    { timeout: 4000, maxBuffer: 8192, windowsHide: true });
  result.child.stdin!.on('error', () => {});
  result.child.stdin!.end();
  const { stdout } = await result;
  return stdout.trim();
}

export async function listAgyModels(project: AgentProject) {
  const result = execute('ssh', sshArgs(project, agentProxy + ' exec "$1" models', [project.agyBin]),
    { timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true });
  result.child.stdin!.on('error', () => {});
  result.child.stdin!.end();
  const { stdout } = await result;
  return stdout.split(/\r?\n/).flatMap(line => {
    const [modelId, name] = line.split('\t');
    return modelId?.trim() && name?.trim() ? [{ modelId: modelId.trim(), name: name.trim() }] : [];
  });
}

export async function agyHistoryScope(project: AgentProject, ids: string[]): Promise<Record<string, boolean>> {
  const result = execute('ssh', sshArgs(project, 'PATH="$HOME/.local/bin:$PATH" exec maestro agy-scope', []), { timeout: 30000, windowsHide: true });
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
    return ssh(p, agentProxy + ' PATH="$HOME/.local/bin:$PATH" exec maestro resume-agy "$@"', [nativeId, p.agyBin]);
  }
  const command = agent === 'codex' ? [p.codexBin, 'app-server'] : [p.agyBin, 'acp'];
  return ssh(p, agentProxy + ' exec "$@"', command);
}

export function probeProject(input: ProjectInput): Promise<Probe> {
  const p = projectInput(input);
  const probe = 'for bin do if test -x "$(command -v "$bin")" && test ! -d "$(command -v "$bin")"; then echo maestro:yes; else echo maestro:no; fi; done';
  const child = ssh(p, probe, [p.codexBin, p.agyBin]);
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
  if test -n "$path"; then version=$(timeout 8 "$path" --version 2>/dev/null | head -1); fi
  printf '%s\\000' "$path $version"
done
config_dir="$GH_CONFIG_DIR"
if test -z "$config_dir"; then config_dir="$XDG_CONFIG_HOME"; if test -z "$config_dir"; then config_dir="$HOME/.config"; fi; config_dir="$config_dir/gh"; fi
if test -n "$GH_TOKEN"; then auth=GH_TOKEN; elif test -n "$GITHUB_TOKEN"; then auth=GITHUB_TOKEN; else auth="gh 配置"; fi
printf '%s\\000%s\\000' "$config_dir" "$auth"
gh api --hostname github.com user --jq .login 2>/dev/null || printf '无法验证登录'`;
  const r = execute('ssh', sshArgs(project,script,[project.codexBin, project.agyBin,'gh']), {timeout: 35000, windowsHide: true});
  r.child.stdin!.on('error', () => {}); r.child.stdin!.end();
  const [user,home,codex,agy,gh,ghConfig,ghSource,ghUser] = (await r).stdout.split('\0').map(s => s.trim());
  return {user,home,codex,agy,gh,ghUser,ghConfig,ghSource};
}
