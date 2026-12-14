export const boardPage = String.raw`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Поддержка · Доска заявок</title><link rel="stylesheet" href="/board/ui.css"><script defer src="/board/ui.js"></script></head>
<body><header><span class="logo">▥</span><strong>Поддержка</strong><span class="sep">/</span><h1>Заявки</h1>
<span class="spacer"></span><span id="name"></span><button id="logout">Выйти</button></header>
<main hidden id="workspace">
<section class="capture"><textarea id="entry" rows="2" maxlength="3000" aria-label="Быстрая заявка"
placeholder="Клиент — что случилось&#10;Что сделали или что осталось сделать"></textarea>
<div class="buttons"><button id="choose">＋ Клиент</button><button id="details">＋ Контакт</button>
<span class="spacer"></span><button id="queue">В очередь</button><button id="mine">Взять себе</button>
<select aria-label="Передать коллеге" id="give"></select>
<button class="primary" id="finish" title="Вторая строка или весь текст станет результатом">✓ Сразу закрыть <kbd>Ctrl ↵</kbd></button></div>
<div class="buttons" id="contactRow" hidden><input id="contact" maxlength="200" placeholder="Телефон, email или @username"></div>
</section>
<nav><input id="search" type="search" aria-label="Поиск" placeholder="Поиск на доске  /"><select id="owner" aria-label="Исполнитель"></select>
<select id="priority" aria-label="Приоритет"><option value="">Все приоритеты</option><option value="urgent">Срочный</option>
<option value="high">Высокий</option><option value="normal">Обычный</option><option value="low">Низкий</option></select>
<span class="spacer"></span><small id="sync"></small><button id="refresh">↻ Обновить</button></nav>
<section id="board" aria-label="Доска"></section><button id="more" hidden>Загрузить ещё</button>
</main><p id="status" role="status">Открываем доску…</p>
<dialog id="modal"><div class="buttons"><h2 id="heading"></h2><span class="spacer"></span><button id="dismiss" aria-label="Закрыть окно">✕</button></div>
<div id="inside"></div><p id="error" role="alert"></p></dialog>
</body></html>`;

export const boardStyle = String.raw`
*{box-sizing:border-box} [hidden]{display:none!important}
:root{font:15px/1.45 system-ui,sans-serif;color:#1c2b43;background:#f4f6fb;--line:#dce2ed;--blue:#284dc0}
body{margin:0} header,.buttons,nav,.meta,h3{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
header{height:64px;background:#fff;border-bottom:1px solid var(--line);padding:0 2.4vw}
.logo{display:grid;place-items:center;width:34px;height:34px;background:var(--blue);color:white;border-radius:10px;font-size:23px}
h1,strong,h2{font-size:18px;margin:0}h2{font-size:21px}h3{margin:1px 3px 14px;font-size:16px}
.sep{color:#bcc5d4;margin:0 5px}.spacer{flex:1}
main{padding:22px 2.4vw}button,input,textarea,select{font:inherit;color:inherit;border:1px solid var(--line);background:white;border-radius:8px;padding:8px 12px;max-width:100%}
button,select{cursor:pointer;font-size:14px;font-weight:550}button:hover,select:hover{border-color:#9cadd3;background:#f1f5ff}
button:disabled,select:disabled{opacity:.55;cursor:progress}button.primary{color:white;background:var(--blue);border-color:var(--blue)}
button.primary:hover{background:#1b3c9f}kbd{font:12px system-ui;opacity:.82;margin-left:10px}
:focus-visible{outline:2px solid #85a5f8;outline-offset:2px}
textarea{display:block;width:100%;resize:vertical;min-height:62px}#entry{border:none;outline:none;padding:3px 5px 10px;font-size:17px}
.capture,article,dialog{background:white;border-radius:13px;border:1px solid var(--line);box-shadow:0 2px 3px #1c365007}
.capture{padding:14px}.capture:focus-within{border-color:#95b3ff;box-shadow:0 0 0 3px #284dc00b}
#contactRow{margin-top:8px}#contact{width:360px}nav{margin:20px 0 14px}small,.meta,#sync{color:#596a82;font-size:13px}
#board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;align-items:start}
.lane{--accent:#d59713;min-height:320px;background:#eaedf4;padding:16px 10px;border-radius:13px;border-top:4px solid var(--accent)}
.work{--accent:#5875e3}.wait{--accent:#a071cd}.done{--accent:#17947e}
.lane.over{outline:2px solid var(--accent)}h3 span,.tag,.person{font-size:12px;background:#fff;border-radius:6px;padding:2px 7px}
article{padding:14px;margin-top:10px;cursor:pointer;overflow-wrap:anywhere;transition:box-shadow .12s}
article:hover{box-shadow:0 3px 14px #34567916;border-color:#a9b9d5}
.meta{gap:7px}.meta b{color:#394e6e}.tag{background:#edf1f8}.high,.urgent{background:#ffeadf;color:#9e3f17}.low{background:#eef6e6;color:#356735}
.person{background:#e8efff;color:#294c9e;font-weight:600}.title{font-weight:600;font-size:16px;margin:10px 0;white-space:pre-line}
.note{background:#fff7d9;padding:9px;border-radius:7px;color:#68531c;font-size:14px;margin:10px 0}
article button,article select{padding:5px 8px;font-size:13px}article .buttons{margin-top:12px;gap:6px}
.lane>button{width:100%;background:transparent;border:1px dashed #bdc7da;color:#425880}
.lane>small{display:block;text-align:center;padding:35px 0}#more{display:block;margin:18px auto}
#status{position:fixed;bottom:15px;left:50%;transform:translateX(-50%);background:#172a47;color:#fff;padding:12px 18px;border-radius:10px;max-width:92vw;z-index:3}
#status:empty,#error:empty{display:none}#error{color:#a32b25}
dialog{width:min(600px,95vw);max-height:90dvh;padding:21px;color:inherit;box-shadow:0 24px 70px #11213d33}
dialog::backdrop{background:#0d214452}dialog p{overflow-wrap:anywhere;white-space:pre-wrap}dialog input{width:100%}
#inside>*{margin-top:12px}#inside>button{display:block;width:100%;text-align:left}
.history{border-top:1px solid var(--line);padding:12px 2px;margin:0}.history p{margin:5px 0}
@media(min-width:2000px){:root{font-size:17px}.title{font-size:18px}article{padding:19px}}
@media(max-width:1110px){#board{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:640px){#board{grid-template-columns:minmax(0,1fr)}.lane{min-height:110px}.spacer,kbd,.sep,header strong,#sync{display:none}
header #name{margin-left:auto}nav,.buttons{gap:6px}button,select,input{font-size:14px;padding:7px 9px}#search{width:100%}#status{width:90%}}
`;

export const boardScript = String.raw`
'use strict';
const $=id=>document.getElementById(id);
const lanes={new:'Нужно сделать',work:'В работе',wait:'Ждём клиента',done:'Готово'};
const priorities={low:'Низкий',normal:'Обычный',high:'Высокий',urgent:'Срочно'};
const labels={'ticket.created':'Создана','ticket.taken':'Взята в работу','ticket.closed':'Закрыта','ticket.transferred':'Передана',
  'ticket.resolution_saved':'Решение сохранено','ticket.waiting':'Ожидание клиента','ticket.resumed':'Работа продолжена',
  'ticket.reopened':'Открыта повторно','ticket.client_linked':'Привязан клиент','ticket.assigned':'Назначен инженер'};
let actor='',tickets=[],clientId='',page=0,busy=false,loading=false,drag=null,notice,modalId=0;
let createKey=crypto.randomUUID(),lastAction='',actionKey='',generation=0;
function el(tag,text,cls){
  const n=document.createElement(tag); if(text!=null)n.textContent=text; if(cls)n.className=cls; return n;
}
function btn(label,fn,cls){
  const n=el('button',label,cls); n.onclick=e=>{e.stopPropagation();fn()}; return n;
}
function option(n,value,text){n.add(new Option(text,value))}
function people(n,items,label){
  n.replaceChildren();option(n,'',label);items.forEach(p=>option(n,p.ref,p.name));
}
function report(text,persistent=false){
  clearTimeout(notice);
  if($('modal').open){$('error').textContent=text;return}
  $('status').textContent=text;
  if(!persistent)notice=setTimeout(()=>$('status').textContent='',4500);
}
function lock(){
  generation++; actor=''; tickets=[]; $('modal').close();$('inside').replaceChildren();
  $('workspace').remove();$('name').textContent='';$('logout').hidden=true;
  report('Войдите через «Доска заявок» в личном чате с ботом.',true);
}
async function api(op,args={}){
  const r=await fetch('/board/action',{method:'POST',headers:{'Content-Type':'application/json','X-Support-Board':'1'},
    body:JSON.stringify({op,actor,...args}),signal:AbortSignal.timeout(20000)});
  if(r.status===401){lock();throw Error('Сеанс завершён. Откройте доску из бота.')}
  const data=await r.json().catch(()=>({}));
  if(!r.ok)throw Error(data.error||'Доска недоступна. Обновите страницу.');
  return data;
}
async function reload(more=false){
  if(!$('workspace'))return;
  const g=++generation;loading=true;
  try{
    const next=more?page+1:0, data=await api('list',{page:next});
    if(g!==generation)return;
    if(actor&&actor!==data.actor){location.reload();return}
    actor=data.actor; page=next;
    tickets=Array.from(new Map((more?tickets:[]).concat(data.tickets).map(t=>[t.id,t])).values());
    $('name').textContent=data.name; $('workspace').hidden=false;
    const was=$('owner').value;
    people($('owner'),data.people,'Все исполнители');option($('owner'),actor,'Только мои');option($('owner'),'free','Без исполнителя');
    $('owner').value=was; if($('owner').selectedIndex<0)$('owner').value='';
    people($('give'),data.people,'Передать…');$('give').hidden=!data.people.length;
    $('more').hidden=!data.more;
    $('sync').textContent='Обновлено в '+new Date().toLocaleTimeString('ru-RU');draw();
  }catch(e){if($('workspace')){$('sync').textContent='Данные устарели';report(e.message,true)}}
  finally{if(g===generation)loading=false}
}
function show(title){
  modalId++;$('heading').textContent=title;$('error').textContent='';$('inside').replaceChildren();
  if(!$('modal').open)$('modal').showModal();return $('inside');
}
function idOf(t){return {id:t.id,version:t.version,base:t.base}}
async function save(op,args){
  if(busy||!actor)return;
  busy=true; const inModal=$('modal').open;
  const value=JSON.stringify([op,args]);
  if(value!==lastAction){lastAction=value;actionKey=crypto.randomUUID()}
  document.querySelectorAll('button,select,input,textarea').forEach(n=>n.disabled=true);
  try{
    const data=await api(op,{...args,key:op==='create'?createKey:actionKey});
    lastAction='';
    if(inModal)$('modal').close();
    if(op==='create'){
      createKey=crypto.randomUUID();$('entry').value='';$('contact').value='';$('contactRow').hidden=true;choose(null);
    }
    report('№ '+data.id+' · '+data.message);await reload();
  }catch(e){if($('workspace'))report(e.message,true)}
  finally{
    busy=false;document.querySelectorAll('button,select,input,textarea').forEach(n=>n.disabled=false);
    if($('give'))$('give').value='';
    if($('workspace')&&!$('modal').open&&op==='create')$('entry').focus();
  }
}
function create(mode,target){
  const text=$('entry').value.trim();
  if(!text){$('entry').focus();report('Опишите заявку.');$('give').value='';return}
  save('create',{text,mode,target,contact:$('contact').value.trim(),clientId});
}
function choose(c){clientId=c?.id||'';$('choose').textContent=c?'✓ '+c.name:'＋ Клиент'}
function clients(){
  const box=show('Выбор клиента'),field=el('input'),list=el('div'),id=modalId;
  field.placeholder='Найти организацию';box.append(field,btn('Без привязки',()=>{choose(null);$('modal').close()}),list);
  let timer,seq=0;
  async function load(p=0){
    const n=++seq;
    try{
      const data=await api('clients',{query:field.value,page:p});
      if(id!==modalId||seq!==n)return;
      list.replaceChildren();list.className='buttons';
      data.clients.forEach(c=>list.append(btn(c.name,()=>{choose(c);$('modal').close()})));
      if(!data.clients.length)list.append(el('p','Нет доступных совпадений.'));
      if(p)list.append(btn('Назад',()=>load(p-1)));if(data.more)list.append(btn('Дальше',()=>load(p+1)));
    }catch(e){if(id===modalId)report(e.message)}
  }
  field.oninput=()=>{seq++;clearTimeout(timer);timer=setTimeout(()=>load(),250)};field.focus();load();
}
function edit(t,done){
  const box=show((done?'Закрыть':'Внутренняя заметка')+' · № '+t.id);
  const input=el('textarea');input.rows=4;input.maxLength=2000;
  input.placeholder=done?'Что сделали?':'Что уже сделали и с чего продолжить?';
  box.append(el('p',t.title),input);
  const cause=el('input'),check=el('input');
  if(done){
    cause.placeholder='Причина, если известна';check.placeholder='Как проверили, если проверяли';
    cause.maxLength=check.maxLength=1000;box.append(cause,check);
  }
  box.append(el('small',done&&!t.manual?'Клиенту придёт уведомление о закрытии без текста решения.':'Только для сотрудников. Клиенту ничего не отправится.'));
  const submit=()=>{
    if(!input.value.trim()){input.focus();return}
    save(done?'done':'note',{...idOf(t),text:input.value,cause:cause.value,check:check.value,confirm:done,notify:done&&!t.manual});
  };
  box.append(btn(done?'Закрыть заявку · Ctrl ↵':'Сохранить · Ctrl ↵',submit,'primary'));
  input.onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter')submit()};input.focus();
}
async function detail(t){
  const box=show('Заявка № '+t.id),id=modalId;
  box.append(el('small',[t.client,t.owner,lanes[t.lane]].filter(Boolean).join(' · ')),el('p',t.title));
  if(t.note)box.append(el('p',t.note,'note'));
  const actions=el('div',null,'buttons'),history=el('div');
  box.append(actions,history);
  async function load(p){
    try{
      const d=await api('detail',{...idOf(t),page:p});if(id!==modalId)return;
      if(!p){
        if(d.contact)box.insertBefore(el('p',d.contact),actions);
        if(d.result)box.insertBefore(el('p',['Решение',d.result.actions,d.result.cause,d.result.check].filter(Boolean).join('\n'),'note'),actions);
        if(t.take)actions.append(btn('Взять себе',()=>save('take',idOf(t)),'primary'));
        if(t.manage){
          actions.append(btn('Заметка',()=>edit(t,false)),btn(t.lane==='wait'?'Продолжить':'Ждём клиента',()=>save(t.lane==='wait'?'work':'wait',idOf(t))),
            btn('Закрыть',()=>edit(t,true),'primary'));
          if(d.people.length){
            const s=el('select');people(s,d.people,'Передать…');
            s.onchange=()=>{if(s.value)save('give',{...idOf(t),target:s.value})};actions.append(s);
          }
        }
        history.append(el('h3','История'));
      }
      for(const h of d.history){
        const row=el('div',null,'history');
        row.append(el('small',h.by+' · '+new Date(h.at).toLocaleString('ru-RU')),
          el('p',h.kind==='event'?(labels[h.text]||'Изменение заявки'):h.text,h.kind==='note'?'note':''));history.append(row);
      }
      if(d.more){const next=btn('Следующие записи',()=>{next.remove();load(p+1)});history.append(next)}
    }catch(e){if(id===modalId)report(e.message)}
  }
  await load(0);
}
function move(t,lane){
  if(!t||t.lane===lane||busy)return;
  if(t.take&&lane==='work')return save('take',idOf(t));
  if(t.manage&&lane==='done')return edit(t,true);
  if(t.manage&&(lane==='work'||lane==='wait'))return save(lane,idOf(t));
  report('Переход недоступен. Откройте карточку для доступных действий.');
}
function card(t){
  const a=el('article');a.tabIndex=0;a.draggable=t.manage||t.take;
  a.ondragstart=e=>{drag=t;e.dataTransfer.setData('text/plain',String(t.id))};
  a.ondragend=()=>{drag=null;document.querySelectorAll('.over').forEach(n=>n.classList.remove('over'))};
  a.onclick=()=>detail(t);a.onkeydown=e=>{if(e.target===a&&e.key==='Enter')detail(t)};
  const meta=el('div',null,'meta');meta.append(el('small','№ '+t.id),el('b',t.client),el('span',null,'spacer'));
  if(t.priority&&t.priority!=='normal')meta.append(el('span',priorities[t.priority],'tag '+t.priority));
  a.append(meta,el('div',t.title,'title'));
  if(t.note)a.append(el('p','Заметка · '+t.note,'note'));
  const foot=el('div',null,'meta');
  if(t.team)foot.append(el('span',t.team,'tag'));
  foot.append(el('span',(t.offered?'Предложено · ':'')+(t.owner||'Без исполнителя'),'person'));a.append(foot);
  const actions=el('div',null,'buttons');
  if(t.take)actions.append(btn('Взять',()=>save('take',idOf(t))));
  if(t.manage)actions.append(btn('Заметка',()=>edit(t,false)),btn('Передать',()=>detail(t)),btn('✓ Готово',()=>edit(t,true)));
  if(actions.childNodes.length)a.append(actions);
  return a;
}
function draw(){
  const q=$('search').value.toLowerCase(),owner=$('owner').value,priority=$('priority').value;
  const visible=tickets.filter(t=>(!owner||(owner==='free'?!t.ownerRef:t.ownerRef===owner))&&(!priority||priority===t.priority)
    &&[t.title,t.client,t.note,t.owner,t.team,t.id].join(' ').toLowerCase().includes(q));
  $('board').replaceChildren();
  for(const [lane,title] of Object.entries(lanes)){
    const col=el('section',null,'lane '+lane),items=visible.filter(t=>t.lane===lane),h=el('h3',title);
    h.append(el('span',items.length));col.append(h);
    col.ondragover=e=>{if(drag){e.preventDefault();col.classList.add('over')}};
    col.ondragleave=e=>{if(!col.contains(e.relatedTarget))col.classList.remove('over')};
    col.ondrop=e=>{e.preventDefault();col.classList.remove('over');move(drag,lane);drag=null};
    if(lane!=='wait')col.append(btn(lane==='done'?'＋ Записать выполненную':'＋ Добавить заявку',()=>{
      $('entry').focus();$('entry').scrollIntoView({block:'center'});
      report('Введите текст и нажмите «'+({new:'В очередь',work:'Взять себе',done:'Сразу закрыть'})[lane]+'».');
    }));
    items.forEach(t=>col.append(card(t)));if(!items.length)col.append(el('small','Нет заявок'));
    $('board').append(col);
  }
}
$('dismiss').onclick=()=>$('modal').close();$('modal').onclose=()=>{modalId++};
$('modal').oncancel=e=>{if(busy)e.preventDefault()};
$('queue').onclick=()=>create('new');$('mine').onclick=()=>create('mine');$('finish').onclick=()=>create('done');
$('give').onchange=e=>{if(e.target.value)create('give',e.target.value)};
$('details').onclick=()=>{$('contactRow').hidden=false;$('contact').focus()};
$('choose').onclick=clients;$('more').onclick=()=>reload(true);$('refresh').onclick=()=>reload();
$('search').oninput=draw;$('owner').onchange=draw;$('priority').onchange=draw;
$('entry').onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();create('done')}};
document.onkeydown=e=>{
  if(!actor||$('modal').open||/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)||e.ctrlKey||e.altKey||e.metaKey)return;
  if(e.code==='Slash'||e.code==='KeyN'){e.preventDefault();$(e.code==='Slash'?'search':'entry').focus()}
};
$('logout').onclick=async()=>{try{await api('logout');lock()}catch(e){report(e.message,true)}};
(async()=>{
  const grant=location.hash.slice(1);
  history.replaceState(null,'','/board/');
  if(grant)await api('login',{grant});
  report('');await reload();
  if(actor)$('entry').focus();
  setInterval(()=>{if(actor&&!busy&&!loading&&!drag&&!document.hidden&&!$('modal').open&&!page&&document.activeElement?.tagName!=='SELECT')reload()},30000);
})().catch(e=>{if($('workspace'))report(e.message,true)});
`;
