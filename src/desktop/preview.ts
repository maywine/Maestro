import {BrowserWindow,Menu} from 'electron';
import {randomUUID} from 'node:crypto';
import {inspectPoint,previewURL} from '../core/preview.ts';

export function preview(parent:BrowserWindow,address:string){
  const url=previewURL(address);
  const view=new BrowserWindow({parent,width:1040,height:760,autoHideMenuBar:true,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:'preview-'+randomUUID(),webSecurity:true}});
  const web=view.webContents;
  web.session.setPermissionRequestHandler((_contents,_permission,reply)=>reply(false));
  web.session.setPermissionCheckHandler(()=>false);
  web.session.on('will-download',event=>event.preventDefault());
  web.setWindowOpenHandler(()=>({action:'deny'}));
  web.on('will-navigate',(event,location)=>{try{previewURL(location);}catch{event.preventDefault();}});
  web.on('will-redirect',(event,location)=>{try{previewURL(location);}catch{event.preventDefault();}});
  web.on('page-title-updated',event=>event.preventDefault());
  web.on('did-navigate',(_,location)=>view.setTitle('右键选取元素 · '+new URL(location).origin));
  return new Promise<string>((resolve,reject)=>{
    function finish(value:string,error?:unknown){
      if(error)reject(error);else resolve(value);
      if(!view.isDestroyed())view.destroy();
    }
    view.once('closed',()=>resolve(''));
    web.on('context-menu',(event,params)=>{
      event.preventDefault();
      const {x,y}=params;
      Menu.buildFromTemplate([
        {label:'选取此元素',enabled:!params.isEditable,click:async()=>{
          try{
            const source='('+inspectPoint.toString()+')('+Number(x)+','+Number(y)+')';
            const text=await web.executeJavaScriptInIsolatedWorld(121,[{code:source}]);
            if(typeof text!=='string'||!text)throw new Error('请选择主页面上的非输入元素。');
            finish(text.slice(0,6000));
          }catch(error){finish('',error);}
        }},
        {label:'重新加载',click:()=>web.reload()},
        {label:'返回',enabled:web.navigationHistory.canGoBack(),click:()=>web.navigationHistory.goBack()},
      ]).popup({window:view});
    });
    view.loadURL(url).catch(error=>finish('',error));
  });
}
