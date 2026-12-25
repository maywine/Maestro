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
export type ReviewProvider = 'auto' | 'github' | 'gitlab';
export interface ReviewQuery {
  provider: ReviewProvider;
  reference?: string;
}
export interface ReviewCheck {
  name: string;
  state: string;
  url: string;
  optional?: boolean;
}
export interface ReviewThread {
  id: string;
  note: number;
  path: string;
  line?: number | null;
  previous: boolean;
  text: string;
}
export interface BranchReview {
  provider: 'github' | 'gitlab';
  base: string;
  head: string;
  paths: string[];
  changedFiles: number | string;
  number: number;
  title: string;
  state: string;
  url: string;
  checks: ReviewCheck[];
  source?: string;
  target?: string;
  localHead?: string;
  threads?: ReviewThread[] | null;
  warnings?: string[];
}
export interface JenkinsBuild {
  url: string;
  number: number;
  state: string;
  duration: number | null;
  revisions: string[];
}

async function readIntegration<T>(project: Project, script: 'gitlab' | 'jenkins', input: object) {
  const source = await readFile(new URL('./' + script + '.py', import.meta.url), 'utf8');
  const command = "export PATH=\"$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin\"; exec python3 -I -c '" + source.replaceAll("'", "'\\''") + "'";
  const output = await hostExec(project.target,command,JSON.stringify({cwd:project.cwd,...input}),60000);
  return JSON.parse(output) as T;
}

export async function jenkinsBuild(project: Project, url: string) {
  if (typeof url !== 'string' || url.length > 4096 || !/^https?:\/\/[^\s\\]+$/u.test(url))
    throw new Error('请填写 Jenkins 构建链接。');
  return readIntegration<JenkinsBuild>(project, 'jenkins', {url});
}

async function detectProvider(project: Project) {
  const command = `IFS= read -r cwd
cd "$cwd" || exit 1
remote=$(git remote get-url origin 2>/dev/null) || exit 0
host=$(printf '%s' "$remote" | sed -E 's|^[a-zA-Z]+://||;s|^[^/@]*@||;s|[:/].*||' | tr '[:upper:]' '[:lower:]')
case "$host" in *gitlab*) printf gitlab;; esac`;
  return (await hostExec(project.target,command,project.cwd + '\n')) === 'gitlab' ? 'gitlab' : 'github';
}

export async function pullRequest(project: Project, query: ReviewQuery = {provider:'auto'}): Promise<BranchReview | null> {
  const provider = query.provider === 'auto' ? await detectProvider(project) : query.provider;
  if (provider === 'gitlab') {
    const reference = query.reference?.trim() ?? '';
    if (reference.length > 2048 || /[\s\\]/u.test(reference)) throw new Error('请检查 MR 链接或编号。');
    return readIntegration<BranchReview | null>(project, 'gitlab', {reference});
  }
  if (provider !== 'github' || query.reference) throw new Error('请先选择 GitLab 再输入 MR 链接。');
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
    provider: 'github',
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
