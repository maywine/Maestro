export function previewURL(value:string){
  const url=new URL(value);
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password)
    throw new Error('请使用不含登录信息的 HTTP 或 HTTPS 地址。');
  return url.href;
}

export function inspectPoint(x:number,y:number) {
  const node=document.elementFromPoint(x,y);
  if(!node||node.closest('input,textarea,select,[contenteditable],iframe'))return '';
  const path:string[]=[];
  let current:Element|null=node;
  while(current&&path.length<12){
    if(current.id){path.unshift('#'+CSS.escape(current.id));break;}
    const siblings=Array.from(current.parentElement?.children??[]).filter(el=>el.localName===current!.localName);
    path.unshift(CSS.escape(current.localName)+(siblings.length>1?':nth-of-type('+(siblings.indexOf(current)+1)+')':''));
    current=current.parentElement;
  }
  const style=getComputedStyle(node);
  const properties=['display','width','height','margin','padding','font-size','font-weight','color','background-color','border','border-radius','gap','align-items'];
  const copy=document.createElement('div');
  const tag=document.createElement(node.localName);
  for(const name of ['class','id','role','aria-label'])if(node.hasAttribute(name))tag.setAttribute(name,node.getAttribute(name)!.slice(0,300));
  tag.textContent=Array.from(node.childNodes).filter(child=>child.nodeType===Node.TEXT_NODE).map(child=>child.textContent).join(' ').trim().slice(0,400);
  copy.append(tag);
  return ['页面 '+location.origin+location.pathname,'选择器 '+path.join(' > ').slice(0,1000),copy.innerHTML,
    properties.map(key=>key+': '+style.getPropertyValue(key)+';').join('\n')].join('\n');
}
