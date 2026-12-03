import type { Project } from './types.ts';
import { hostExec } from './transport.ts';
import { directoryPath } from './input.ts';

const repo = 'set -eu; IFS= read -r cwd; cd "$cwd"; top=$(git rev-parse --show-toplevel); ';
const validateId = (id: string) => {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(id))
    throw new Error('无效的工作树编号。');
};
export async function createTree(project: Project, id: string) {
  validateId(id);
  const script =
    repo +
    `IFS= read -r id
prefix=$(git rev-parse --show-prefix)
root="$HOME/.local/share/maestro/worktrees"
branch="maestro/$id"
umask 077
mkdir -p "$root"
dest="$root/$id"
if ! test -d "$dest"; then git -C "$top" worktree add -q -b "$branch" "$dest" HEAD; fi
test "$(git -C "$dest" symbolic-ref --short HEAD)" = "$branch"
test "$(git -C "$dest" rev-parse --path-format=absolute --git-common-dir)" = "$(git -C "$top" rev-parse --path-format=absolute --git-common-dir)"
cd "$dest/$prefix"
pwd -P
git -C "$top" symbolic-ref -q HEAD || true`;
  const [location, base = ''] = (await hostExec(project.target, script, project.cwd + '\n' + id + '\n', 90000)).split('\n');
  return { id, projectId: project.id, cwd: directoryPath(location), base, branch: 'maestro/' + id };
}

const baseScript = `cd "$top"
IFS= read -r base
if test -n "$base"; then
  git show-ref --verify --quiet "$base" || { echo '所选分支已改变。' >&2; exit 1; }
  rev=$(git merge-base "$base" HEAD)
elif git rev-parse --verify HEAD >/dev/null 2>&1; then rev=HEAD
else rev=$(git hash-object -t tree --stdin </dev/null); fi
`;
export async function reviewFiles(project: Project, base = '') {
  validateBase(base);
  const script =
    repo +
    baseScript +
    `git for-each-ref --format='%(refname)' refs/heads refs/remotes
printf '\\000'
if test -n "$base"; then git diff --no-renames --name-only -z "$rev" HEAD
else git diff --no-renames --name-only -z "$rev"; git ls-files --others --exclude-standard -z; fi`;
  const data = await hostExec(project.target, script, project.cwd + '\n' + base + '\n');
  const [refs, ...paths] = data.split('\0');
  return { branches: refs.trim().split('\n').filter(Boolean), files: [...new Set(paths.filter(Boolean))] };
}
function validateBase(base: string) {
  if (base && (!/^refs\/(heads|remotes)\/[^\s\x00-\x1f\x7f]+$/u.test(base) || base.length > 1024))
    throw new Error('请选择有效分支。');
}
export async function reviewDiff(project: Project, base: string, path: string) {
  validateBase(base);
  if (
    !path ||
    path.length > 4096 ||
    path.startsWith('/') ||
    /[\x00-\x1f\x7f]/u.test(path) ||
    path.split('/').some((p) => !p || p === '.' || p === '..')
  )
    throw new Error('不支持此文件路径。');
  const script =
    repo +
    baseScript +
    `IFS= read -r path
export GIT_LITERAL_PATHSPECS=1
if test -n "$base"; then git diff --no-color --no-ext-diff --no-textconv --no-renames "$rev" HEAD -- "$path"
elif git ls-files --others --exclude-standard -- "$path" | grep -q .; then
  git diff --no-index --no-color --no-ext-diff --no-textconv -- /dev/null "./$path" || test "$?" = 1
else git diff --no-color --no-ext-diff --no-textconv --no-renames "$rev" -- "$path"; fi`;
  return hostExec(project.target, script, [project.cwd, base, path, ''].join('\n'));
}
