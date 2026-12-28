const form=document.querySelector('form'),list=document.querySelector('main'),statusLine=document.querySelector('#status'),logout=document.querySelector('#logout');
let token='',generation=0,last='',posting=false,loading=false;
const states={running:'运行中',waiting:'待处理',idle:'空闲',recovering:'核对中',connecting:'连接中',stopping:'停止中',unknown:'待核对'};
const outcomes={completed:'已完成',failed:'失败',interrupted:'已停止',goalNeedsResume:'目标待恢复'};
function append(parent,tag,text){
  const node=document.createElement(tag);
  node.textContent=text;
  parent.append(node);
  return node;
}
async function call(method,body={}){
  const response=await fetch('/'+method,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw new Error(await response.text());
  return response.json();
}
async function reply(item,question,answer,label){
  if(posting||!confirm('确认发送「'+label+'」？'))return;
  posting=true;
  const current=++generation;
  try{
    await call('answer',{id:item.id,turn:item.turn,key:question.key,answer,operation:crypto.randomUUID()});
    last='';
  }catch(error){if(current===generation)alert(error.message);}
  finally{posting=false;void refresh();}
}
function render(items){
  const pending=items.filter(item=>item.requests?.length).length;
  statusLine.textContent=pending+' 个会话待处理 · 共 '+items.length+' 个会话';
  const next=JSON.stringify(items);
  if(last===next)return;
  last=next;
  list.replaceChildren();
  for(const item of items.sort((a,b)=>Number(!!b.requests)-Number(!!a.requests))){
    const card=append(list,'article','');
    if(item.requests)card.className='wait';
    append(card,'small',item.agent+' · '+(item.state==='idle'&&outcomes[item.outcome]||states[item.state]||item.state)+' · 事件 '+item.seq);
    append(card,'h2',item.title||'未命名会话');
    append(card,'small',item.cwd);
    for(const question of item.requests||[]){
      append(card,'p',question.title);
      if(question.details)append(card,'pre',question.details);
      for(const option of question.options||[]){
        const label=option.label+(option.description?' · '+option.description:'');
        append(card,'button',label).onclick=()=>reply(item,question,option.id,label);
      }
      if(question.freeText)append(card,'button','输入回复').onclick=()=>{
        const answer=prompt(question.title);
        if(answer)void reply(item,question,answer,answer);
      };
    }
  }
}
async function refresh(){
  if(!token||loading||posting)return;
  loading=true;
  const current=generation;
  try{
    const items=await call('list');
    if(current!==generation)return;
    form.hidden=true;
    logout.hidden=false;
    form.reset();
    render(items);
  }catch(error){
    if(current===generation){statusLine.textContent=error.message;list.replaceChildren();last='';if(!form.hidden)token='';}
  }finally{loading=false;}
}
form.onsubmit=event=>{event.preventDefault();generation++;token=form.querySelector('input').value.trim();void refresh();};
logout.onclick=()=>{generation++;token='';last='';list.replaceChildren();statusLine.textContent='';logout.hidden=true;form.hidden=false;};
setInterval(()=>{if(!document.hidden)void refresh();},4000);
