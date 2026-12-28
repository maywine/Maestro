import {BrowserWindow,ipcMain} from 'electron';
import {fileURLToPath} from 'node:url';
import {openPty} from '../core/pty.ts';
import type {ProjectInput} from '../core/types.ts';

const page=new URL('../terminal.html',import.meta.url);
const consoles=new Map<number,{project:ProjectInput; panes:Map<string,ReturnType<typeof openPty>>}>();

export function terminalWindow(project:ProjectInput) {
  const win=new BrowserWindow({width:960,height:640,minWidth:480,minHeight:350,backgroundColor:'#191c27',
    webPreferences:{preload:fileURLToPath(new URL('./terminal-preload.cjs',import.meta.url)),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  const id=win.webContents.id;
  const panes=new Map<string,ReturnType<typeof openPty>>();
  consoles.set(id,{project,panes});
  const close=()=>{for(const child of panes.values())child.stdin.end();panes.clear();};
  win.webContents.on('did-start-loading',close);
  win.webContents.on('render-process-gone',close);
  win.on('closed',()=>{close();consoles.delete(id);});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',event=>event.preventDefault());
  void win.loadFile(fileURLToPath(page));
}

ipcMain.on('pty',({sender,senderFrame},id:string,action:string,value:unknown)=>{
  const terminal=consoles.get(sender.id);
  if(!terminal||senderFrame?.url!==page.href||typeof id!=='string'||id.length>64)return;
  const {panes,project}=terminal;
  const child=panes.get(id);
  if(action==='window'){terminalWindow(project);return;}
  if(action==='start'&&!child&&panes.size<4){
    const proc=openPty(project);
    panes.set(id,proc);
    const output=(text:string)=>{
      if(panes.get(id)===proc&&!sender.isDestroyed())sender.send('pty-output',id,text);
    };
    proc.stdin.on('error',()=>proc.kill());
    proc.on('error',err=>output(err.message));
    for(const pipe of [proc.stdout,proc.stderr])pipe.setEncoding('utf8').on('data',output);
    proc.on('close',()=>{output('\r\n[终端已退出]');if(panes.get(id)===proc)panes.delete(id);});
    sender.send('pty-title',project.cwd);
    return;
  }
  if(!child)return;
  if(action==='close'){panes.delete(id);child.stdin.end();}
  if(action==='input'&&typeof value==='string'&&value.length<=65536||
    action==='resize'&&Array.isArray(value)&&value.length===2&&value.every(n=>Number.isInteger(n)&&n>0&&n<65536))
    child.stdin.write(JSON.stringify(value)+'\n');
});
