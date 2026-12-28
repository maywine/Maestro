import {useState} from 'react';
import {api,Dialog,ErrorLine,explain} from './shared.tsx';

export function BrowserPreview({close,append}:{close:()=>void;append:(text:string)=>void}){
  const [url,setURL]=useState('http://localhost:3000/');
  const [busy,setBusy]=useState(false);
  const [text,select]=useState('');
  const [error,report]=useState('');
  async function browse(){
    setBusy(true);report('');
    try{select(await api.preview(url));}catch(e){report(explain(e));}
    finally{setBusy(false);}
  }
  return <Dialog title="浏览器预览" close={()=>{if(!busy)close();}} wide>
    <form onSubmit={e=>{e.preventDefault();void browse();}}>
      <label>桌面可访问的网址<input type="url" required disabled={busy} value={url} onChange={e=>{setURL(e.target.value);select('');}}/></label>
      <p>在预览窗口中右键点击页面元素，选择「选取此元素」。请在加入草稿前移除敏感内容。</p>
      {!!text&&<label>元素和计算样式<textarea rows={12} className="mono" value={text} onChange={e=>select(e.target.value)}/></label>}
      <ErrorLine>{error}</ErrorLine>
      <footer className="form-actions end"><button className="btn" disabled={busy}>{busy?'正在预览…':text?'重新选取':'打开预览'}</button>
        {text&&<button className="btn primary" type="button" disabled={busy} onClick={()=>{append(text);close();}}>加入草稿</button>}</footer>
    </form>
  </Dialog>;
}
