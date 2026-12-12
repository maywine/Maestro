import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, posix } from 'node:path';
import { Readable } from 'node:stream';
import { directoryPath } from './input.ts';
import { hostExec } from './transport.ts';
import type { AgentProject } from './types.ts';

const receiveFile = `set -eu
IFS= read -r cwd
IFS= read -r name
IFS= read -r size
umask 077
cd "$cwd"
base=.maestro-uploads
if mkdir "$base" 2>/dev/null; then
  cd "$base"
  (set -C; echo '*' > .gitignore)
else
  test ! -L "$base" || { echo '附件目录不能是符号链接。' >&2; exit 1; }
  cd "$base"
fi
dir=$(mktemp -d 'XXXXXXXX')
tmp=''
trap 'test -z "$tmp" || rm -f "$tmp"; rmdir "$dir" 2>/dev/null || :' 0
trap 'exit 1' HUP INT TERM
tmp=$(mktemp './.partial-XXXXXXXX')
cat > "$tmp"
test "$(wc -c < "$tmp")" -eq "$size" || { echo '文件大小发生变化或传输中断，请重新上传。' >&2; exit 1; }
mv "$tmp" "$dir/$name"
printf '%s' "$dir"`;

export async function uploadFile(project: AgentProject, localPath: string) {
  const cwd = directoryPath(project.cwd);
  const name = basename(localPath);
  if (!name || name === '.' || name === '..' || /[\x00-\x1f\x7f]/u.test(name)) throw new Error('文件名无效。');
  const handle = await open(localPath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('请选择普通文件。');
    const contents = handle.createReadStream();
    try {
      const input = Readable.from((async function* () {
        yield Buffer.from([cwd, name, String(info.size), ''].join('\n'));
        yield* contents;
      })());
      const directory = await hostExec(project.target, receiveFile, input, 0);
      if (!/^[a-zA-Z0-9]{8}$/u.test(directory)) throw new Error('开发机未返回上传文件的位置。');
      return posix.join(cwd, '.maestro-uploads', directory, name);
    } finally { contents.destroy(); }
  } finally { await handle.close(); }
}
