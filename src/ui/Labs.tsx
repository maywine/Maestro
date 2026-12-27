import {useEffect,useState} from 'react';
import type {LabCatalog,LabOperation,LabProfile} from '../core/types.ts';
import {api,ErrorLine,explain} from './shared.tsx';

export function useLabs(projectId:string,enabled=true){
  const [data,setData]=useState<LabCatalog>();
  const [error,setError]=useState('');
  const [busy,wait]=useState(false);
  const [version,reload]=useState(0);
  useEffect(()=>{
    if(!enabled)return;
    let current=true;
    wait(true);
    api.manageLabs(projectId,{action:'list'}).then(rows=>{
      if(current){setData(rows);setError('');}
    }).catch(e=>{if(current)setError(explain(e));}).finally(()=>{if(current)wait(false);});
    return ()=>{current=false;};
  },[projectId,enabled,version]);
  async function change(op:LabOperation){
    setError('');wait(true);
    try{setData(await api.manageLabs(projectId,op));return true;}
    catch(e){setError(explain(e));return false;}
    finally{wait(false);}
  }
  return {data,busy,error,change,refresh:()=>reload(n=>n+1)};
}

export function LabName({projectId}:{projectId:string}){
  const {data}=useLabs(projectId);
  return <label>测试环境（可选）<input name="environment" list="project-environments" maxLength={64} placeholder="选择已登记环境或填写临时名称"/>
    <datalist id="project-environments">{data?.profiles.map(p=><option key={p.name} value={p.name}>{p.description}</option>)}</datalist>
  </label>;
}

const states={ready:'可用',running:'使用中',recovery:'待恢复'};
const initial:LabProfile={name:'',nodes:'',description:'',revision:'',restore:''};
const when=(value:number)=>new Date(value).toLocaleString();

export function LabSettings({projectId}:{projectId:string}){
  const [opened,open]=useState(false);
  const {data,busy,error,change,refresh}=useLabs(projectId,opened);
  const [edit,setEdit]=useState<LabProfile>();
  const [deleting,remove]=useState('');
  const [booking,reserve]=useState('');
  return <details className="project-tools" onToggle={e=>{if(e.target===e.currentTarget)open(e.currentTarget.open);}}>
    <summary>测试环境与预约</summary>
    <p className="fix-note">同一开发机账号下的项目共享环境。名称应与实际集群一一对应。请勿填写密码、令牌或私钥。</p>
    <div className="tool-buttons">
      <button type="button" className="btn small" disabled={!!edit||busy} onClick={()=>setEdit(initial)}>登记环境</button>
      <button type="button" className="btn small" disabled={busy} onClick={refresh}>刷新</button>
    </div>
    <ErrorLine>{error}</ErrorLine>
    {edit&&<form key={edit.revision} onSubmit={async e=>{
      e.preventDefault();
      const form=new FormData(e.currentTarget);
      const field=(key:string)=>String(form.get(key)||'').trim();
      if(await change({action:'save',name:field('name'),nodes:field('nodes'),description:field('description'),restore:field('restore'),revision:edit.revision}))setEdit(undefined);
    }}>
      <label>唯一名称<input required readOnly={!!edit.revision} name="name" maxLength={64} defaultValue={edit.name} placeholder="lab-a"/></label>
      <label>节点清单<textarea name="nodes" required maxLength={1500} defaultValue={edit.nodes} placeholder="每行一个节点名或地址"/></label>
      <label>用途、版本与限制<textarea name="description" maxLength={1000} defaultValue={edit.description}/></label>
      <label>恢复命令（可选）<textarea className="mono" maxLength={16000} name="restore" defaultValue={edit.restore}/></label>
      <small>恢复命令在独立检出目录中运行。脚本可读取 $MAESTRO_ENVIRONMENT 和 $MAESTRO_NODES。每次验证前需要确认。</small>
      <div className="tool-buttons"><button className="btn primary" disabled={busy}>保存环境</button>
        <button type="button" className="btn" onClick={()=>setEdit(undefined)}>取消</button></div>
    </form>}
    {data?.profiles.map(p=>{
      const status=data.usage.find(u=>u.name.toLowerCase()===p.name.toLowerCase());
      const common={name:p.name,revision:p.revision};
      const locked=busy||!!status&&status.state!=='ready';
      return <section key={p.name} className="verify-options">
        <h4>{p.name} · {states[status?.state||'ready']}</h4>
        <p>{p.description}</p><pre>{p.nodes}</pre>
        {status&&<small>{when(status.updated)} · {status.detail||status.owner}</small>}
        {p.restore&&<details><summary>恢复命令</summary><pre>{p.restore}</pre></details>}
        {data.slots.filter(s=>s.name.toLowerCase()===p.name.toLowerCase()).map(slot=><div key={slot.id}>
          <p>{when(slot.starts)} 至 {when(slot.ends)} · {slot.mine?'本项目':'其他项目'} {slot.task}</p>
          {slot.mine&&<button className="btn small" disabled={locked} onClick={()=>void change({...common,action:'cancel',slot:{id:slot.id}})}>取消预约</button>}
        </div>)}
        <div className="tool-buttons">
          <button className="btn small" disabled={locked} onClick={()=>reserve(booking===p.name?'':p.name)}>{booking===p.name?'收起预约':'预约时段'}</button>
          <button className="btn small" disabled={locked||!!edit} onClick={()=>setEdit(p)}>编辑</button>
          <button className="btn small" disabled={locked} onClick={()=>remove(deleting===p.name?'':p.name)}>{deleting===p.name?'取消删除':'删除…'}</button>
          {deleting===p.name&&<button className="btn danger" disabled={locked} onClick={()=>void change({...common,action:'delete'})}>确认删除</button>}
        </div>
        {booking===p.name&&<form onSubmit={async e=>{
          e.preventDefault();
          const form=new FormData(e.currentTarget);
          const starts=form.get('start')?new Date(String(form.get('start'))).getTime():Date.now();
          const ends=starts+Number(form.get('minutes'))*60000;
          if(await change({...common,action:'reserve',slot:{starts,ends,task:String(form.get('task')||'').trim()}}))reserve('');
        }}>
          <label>开始时间（留空立即开始）<input type="datetime-local" name="start"/></label>
          <label>持续分钟<input type="number" name="minutes" defaultValue={120} required min={p.restore?61:31} max={10080}/></label>
          <label>仅供任务使用（可选）<input name="task" placeholder="修复任务 ID，留空供本项目使用"/></label>
          <button className="btn primary" disabled={locked}>确认预约</button>
        </form>}
      </section>;
    })}
    {data?.usage.filter(u=>u.state==='recovery').map(u=><form key={u.owner} className="verify-lab" onSubmit={e=>{
      e.preventDefault();
      void change({name:u.name,action:'recover',owner:u.owner,note:String(new FormData(e.currentTarget).get('note')).trim()});
    }}>
      <h4>{u.name} · 请先在现场核对并完成恢复</h4>
      <p>{u.detail} · {u.owner}</p>
      <label>确认旧命令已停止，并填写恢复证据<textarea name="note" required maxLength={1000}/></label>
      <button disabled={busy} className="btn">已人工恢复，解除占用</button>
    </form>)}
  </details>;
}
