import {useState} from 'react';
import type {ProjectCapabilities} from '../core/types.ts';
import {api,ErrorLine,explain} from './shared.tsx';

const names={test:'测试',static:'静态检查',database:'数据服务',lab:'实机与集群',ci:'持续集成'};

export function CapabilityList({info,choose}:{info:ProjectCapabilities;choose?:(name:string,command:string)=>void}){
  return <div className="verify-plan">
    <p>提交 <code>{info.head.slice(0,12)}</code> · {new Date(info.scanned).toLocaleString()}</p>
    <p>可用工具　{info.tools.join('、')||'未检测到常用工具'}</p>
    <small>只读取已提交的配置、脚本和文档。请核对参数与服务状态。扫描不会运行命令。</small>
    {!info.items.length&&<p>未识别固定验证入口，仍可按问题规划。</p>}
    {Object.entries(names).map(([key,label])=>{
      const rows=info.items.filter(r=>r.category===key);
      return rows.length?<details key={key}>
        <summary>{label} · {rows.length}</summary>
        {rows.map((r,i)=><div key={i} className="verification-check">
          <p>{r.label} · <code>{r.source}</code></p>
          {r.command&&<pre>{r.command}</pre>}
          {choose&&r.command&&<button type="button" className="btn small" onClick={()=>choose(r.label,r.command)}>填入项目命令</button>}
        </div>)}
      </details>:null;
    })}
  </div>;
}

export function CapabilitySettings({projectId,choose}:{projectId:string;choose:(name:string,command:string)=>void}){
  const [info,set]=useState<ProjectCapabilities>();
  const [busy,wait]=useState(false);
  const [error,fail]=useState('');
  async function load(refresh=false){
    wait(true);fail('');
    try{set(await api.projectCapabilities(projectId,refresh));}
    catch(e){fail(explain(e));}
    finally{wait(false);}
  }
  return <details onToggle={e=>{if(e.target===e.currentTarget&&e.currentTarget.open&&!busy&&!info)void load();}}>
    <summary>发现验证能力</summary>
    <ErrorLine>{error}</ErrorLine>
    {info&&<CapabilityList info={info} choose={choose}/>}
    <button type="button" className="btn small" disabled={busy} onClick={()=>void load(true)}>{busy?'正在读取…':'重新扫描当前提交'}</button>
  </details>;
}
