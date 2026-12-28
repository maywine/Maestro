import {agentName} from './input.ts';
import {hostExec} from './transport.ts';
import {quote} from './ssh.ts';
import type {Project} from './types.ts';

export function parseProjectConfig(text:string) {
  if(Buffer.byteLength(text)>65536)throw new Error('项目配置不能超过 64 KiB。');
  const data=JSON.parse(text);
  if(data?.version!==1||Object.keys(data).some(k=>!['version','agent','isolated','commands'].includes(k))||
    typeof data.isolated!=='boolean'||!Array.isArray(data.commands)||data.commands.length>30)
    throw new Error('请检查 maestro.json 的版本、工作树设置和命令列表。');
  const names=new Set<string>();
  const commands=data.commands.map((item:{name:string;command:string})=>{
    const name=typeof item?.name==='string'?item.name.trim():'';
    const command=typeof item?.command==='string'?item.command.trim():'';
    if(!name||names.has(name)||name.length>80||!command||command.length>16000||command.includes('\0'))
      throw new Error('命令名称不能重复。请核对名称和命令内容。');
    names.add(name);
    return {name,command};
  }) as {name:string;command:string}[];
  return {version:1,agent:agentName(data.agent),isolated:data.isolated,commands};
}
export type ProjectConfig=ReturnType<typeof parseProjectConfig>;

export async function readProjectConfig(project:Project) {
  return parseProjectConfig(await hostExec(project.target,
    'cd '+quote(project.cwd)+' && test -f maestro.json && test ! -L maestro.json && head -c 65537 maestro.json || { echo "请检查项目根目录的 maestro.json" >&2; exit 1; }'));
}
