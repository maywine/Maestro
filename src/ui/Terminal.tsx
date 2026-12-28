import {useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {Terminal} from '@xterm/xterm';
import {FitAddon} from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';

declare const pty:{
  send:(id:string,action:string,value?:unknown)=>void;
  listen:(callback:(id:string,text:string)=>void)=>()=>void;
};
function Pane({id,close}:{id:string;close:()=>void}){
  const box=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const term=new Terminal({fontSize:14,theme:{background:'#191c27'},scrollback:5000,cursorBlink:true});
    const fit=new FitAddon();
    term.loadAddon(fit);
    term.open(box.current!);
    const off=pty.listen((target,text)=>{if(target===id)term.write(text);});
    pty.send(id,'start');
    term.onData(text=>{for(let i=0;i<text.length;i+=32768)pty.send(id,'input',text.slice(i,i+32768));});
    term.onResize(({cols,rows})=>pty.send(id,'resize',[cols,rows]));
    fit.fit();
    pty.send(id,'resize',[term.cols,term.rows]);
    const observer=new ResizeObserver(()=>fit.fit());
    observer.observe(box.current!);
    term.focus();
    return ()=>{observer.disconnect();off();pty.send(id,'close');term.dispose();};
  },[id]);
  return <section><button onClick={close}>关闭终端</button><div className="screen" ref={box}/></section>;
}
function Terminals(){
  const [panes,set]=useState([crypto.randomUUID()]);
  const [vertical,direction]=useState(false);
  return <><header><button onClick={()=>pty.send('','window')}>新窗口</button>
    <button disabled={panes.length>=4} onClick={()=>set([...panes,crypto.randomUUID()])}>添加分屏</button>
    <button onClick={()=>direction(!vertical)}>{vertical?'左右排列':'上下排列'}</button></header>
    <main className={vertical?'vertical':''}>{panes.map(id=><Pane key={id} id={id}
      close={()=>panes.length===1?window.close():set(panes.filter(p=>p!==id))}/>)}</main></>;
}
createRoot(document.getElementById('root')!).render(<Terminals/>);
