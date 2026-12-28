const {contextBridge,ipcRenderer}=require('electron') as typeof import('electron');
ipcRenderer.on('pty-title',(_,path)=>{document.title='终端 · '+path;});
contextBridge.exposeInMainWorld('pty',{
  send:(id:string,action:string,value:unknown)=>ipcRenderer.send('pty',id,action,value),
  listen:(callback:(id:string,text:string)=>void)=>{
    const receive=(_:unknown,id:string,text:string)=>callback(id,text);
    ipcRenderer.on('pty-output',receive);
    return ()=>{ipcRenderer.off('pty-output',receive);};
  },
});
