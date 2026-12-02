import { readFile } from 'node:fs/promises';
import type { Project } from './types.ts';
import { hostExec } from './transport.ts';

export interface ProjectAction {
  id: string;
  name: string;
  command: string;
}
export interface ActionResult {
  name: string;
  command: string;
  cwd: string;
  running: boolean;
  output: string;
  exitCode?: number;
  error?: string;
}
export async function projectAction(project: Project, session: string, action?: ProjectAction) {
  const runner = await readFile(new URL('./project-action.py', import.meta.url), 'utf8');
  const command = "exec python3 -c '" + runner.replaceAll("'", "'\\''") + "'";
  const result = await hostExec(
    project.target,
    command,
    JSON.stringify({
      ...action,
      session,
      cwd: project.cwd,
      mode: action ? 'run' : 'read',
    }),
  );
  return JSON.parse(result) as ActionResult | null;
}

interface GitHubCheck {
  name?: string;
  context?: string;
  conclusion?: string;
  status?: string;
  state?: string;
  detailsUrl?: string;
  targetUrl?: string;
}
interface GitHubPullRequest {
  number: number;
  title: string;
  url: string;
  state: string;
  headRefOid: string;
  baseRefOid: string;
  files: {path: string}[];
  changedFiles: number;
  statusCheckRollup: GitHubCheck[];
}
export async function pullRequest(project: Project) {
  const command = `set -eu
IFS= read -r cwd
cd "$cwd"
git rev-parse --git-dir >/dev/null
git symbolic-ref --quiet HEAD >/dev/null || { echo '当前工作树没有检出分支。' >&2; exit 1; }
command -v gh >/dev/null || { echo '请在开发机上安装 GitHub CLI 并运行 gh auth login。' >&2; exit 1; }
unset GH_REPO
export GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 GH_PAGER=cat LC_ALL=C
exec gh pr view --json number,title,url,state,statusCheckRollup,headRefOid,baseRefOid,files,changedFiles`;
  let data: GitHubPullRequest;
  try {
    data = JSON.parse(await hostExec(project.target, command, project.cwd + '\n'));
  } catch (error) {
    if (error instanceof Error && /^no pull requests found for branch /imu.test(error.message)) return null;
    throw error;
  }
  return {
    head: data.headRefOid,
    base: data.baseRefOid,
    paths: (data.files ?? []).map(file => file.path),
    changedFiles: data.changedFiles,
    number: data.number,
    title: data.title,
    state: data.state,
    url: data.url,
    checks: (data.statusCheckRollup ?? []).map((check) => ({
      name: check.name || check.context || 'CI',
      state: check.conclusion || check.state || check.status || 'UNKNOWN',
      url: check.detailsUrl || check.targetUrl || '',
    })),
  };
}
