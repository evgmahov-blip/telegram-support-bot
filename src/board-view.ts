export const boardPage = String.raw`<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Поддержка · Доска заявок</title><link rel="stylesheet" href="/board/ui.css"><script defer src="/board/ui.js"></script></head>
<body>
<svg id="scene" aria-hidden="true" viewBox="0 0 1600 960" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
<defs>
<linearGradient id="sky" x2="0" y2="1">
<stop stop-color="#5264ba"/><stop offset=".27" stop-color="#938cdb"/><stop offset=".46" stop-color="#ebb2ce"/>
<stop offset=".60" stop-color="#ffdcba"/><stop offset=".68" stop-color="#f8c6ba"/><stop offset="1" stop-color="#746ab4"/>
</linearGradient>
<radialGradient id="glow"><stop stop-color="#ffecbd"/><stop offset="1" stop-color="#ffd1ab" stop-opacity="0"/></radialGradient>
<linearGradient id="lake" x2="0" y2="1"><stop stop-color="#ffc7b6"/><stop offset=".45" stop-color="#aa92cc"/><stop offset="1" stop-color="#6168ac"/></linearGradient>
<linearGradient id="ridge" x2="0" y2="1"><stop stop-color="#5a559c"/><stop offset="1" stop-color="#363e80"/></linearGradient>
<linearGradient id="shore" x2="0" y2="1"><stop stop-color="#3d4079"/><stop offset="1" stop-color="#242b5a"/></linearGradient>
<path id="pine" d="M0 0l-4 18 2-1-5 12 4-2-7 15 6-3-9 17 10-3-1 8h7l-1-8 10 3-7-15 6 2-7-16 4 2-6-13 3 2Z"/>
<g id="forest"><use href="#pine" x="0" y="12"/><use href="#pine" x="13" y="4"/><use href="#pine" x="22" y="17"/><use href="#pine" x="34" y="1"/><use href="#pine" x="48" y="11"/><use href="#pine" x="56" y="16"/><use href="#pine" x="65" y="5"/><use href="#pine" x="77" y="18"/><use href="#pine" x="87" y="11"/><use href="#pine" x="96" y="18"/></g>
</defs>
<path fill="url(#sky)" d="M0 0h1600v960H0z"/>
<ellipse cx="985" cy="573" rx="770" ry="540" fill="url(#glow)"/>
<path fill="#fff1d3" opacity=".34" d="M1100 389l307-24 193 2v10zm-1100-3 253 24 226 2-205 6L0 400zm0 58 371 5 221 18-305-8zm1030 50 326-18 244 6v10z"/>
<path id="sun" stroke="#ffefcb" stroke-linecap="round" vector-effect="non-scaling-stroke" d="M985 547h.01"/>
<path fill="#bf91b6" d="M0 480l210 33 107 49 151-88 42 17 38-23 84 54 68 19 39 25 65 3 109 43 90-18 109-65 46 7 110-79 84 58 248-94v253H0z"/>
<path fill="#917db6" d="M0 456l116 63 120-6 69 36 83-6 51 20 60-7 121 46 73 4 113 31 204-16 163-47 104-55 38 8 130-63 85 59 70-18v167H0z"/>
<path fill="#7067a8" d="M0 476l104 28 59 37 39 2 52 33 71 4 93 27 120 12 106 23 162 12 283-16 77-19 48-5 92-44 90-5 89-62 115-35v201H0z"/>
<path fill="url(#lake)" d="M0 654h1600v306H0z"/>
<path fill="#ffe1ba" opacity=".6" d="M680 654h609l-337 5zm102 16 370-2-191 6zm133 10h153l-73 7zm-70 29 265-3-148 6zm75 22 221-2-164 5zm-201 42 272 5-130 1zm186 40 310-2-222 7z"/>
<path fill="url(#ridge)" d="M0 540l121 31 81 51 104 7 67 26 192 22 110 20-675 7zm1600-19-81 19-112 67-96 45-195 31 484-1z"/>
<path fill="#594f95" opacity=".36" d="M0 704l683-7-180 25-203 74L0 861zm1600-22-484 1 190 44 294 83z"/>
<g fill="url(#shore)">
<path d="M0 644l86 27 126 36 80 46 159 31 56 24 90 15 104 4-166 15-206 11-140 31L0 886zm1600-45-107 64-106 54-27 4-83 40-114 19 93 9 170 8 174 51z"/>
<use href="#forest" transform="translate(0 599) skewY(16)"/><use href="#forest" transform="translate(93 642) skewY(18) scale(.8)"/>
<use href="#forest" transform="translate(170 674) skewY(19) scale(.75)"/><use href="#forest" transform="translate(236 699) skewY(23) scale(.8)"/>
<use href="#forest" transform="translate(310 730) skewY(10) scale(.65)"/><use href="#forest" transform="translate(372 748) skewY(12) scale(.5)"/>
<use href="#forest" transform="translate(1599 546) scale(-1 1) skewY(31)"/><use href="#forest" transform="translate(1504 618) scale(-.84 .84) skewY(23)"/>
<use href="#forest" transform="translate(1426 658) scale(-.75 .75) skewY(24)"/><use href="#forest" transform="translate(1357 699) scale(-.57 .57) skewY(24)"/>
</g>
<path fill="#262b5c" opacity=".5" d="M0 885l699-58-280 45-90 46L0 960zm1600-36-432-68 139 77 161 32 132 66z"/>
<path fill="#dfc1de" opacity=".48" d="M200 866l548-22-124 13zm236 22 547-9-295 14zm564-37 440 17-275-4zm-382 76 540-15-197 13z"/>
</svg>
<header><div class="bar">
<svg class="logo" aria-hidden="true" viewBox="0 0 36 36"><rect width="36" height="36" rx="10" fill="#5c50cf"/><path d="M9 10v12m9-12v17m9-17v8" stroke="white" stroke-width="4" stroke-linecap="round"/></svg>
<h1>Доска заявок</h1><span class="spacer"></span>
<button id="theme" title="Однотонный фон" aria-label="Однотонный фон" aria-pressed="false"></button>
<div id="profile" hidden><span id="avatar"></span><span id="name"></span></div><button id="logout" hidden title="Выйти" aria-label="Выйти"></button>
</div></header>
<main hidden id="workspace">
<nav aria-label="Фильтры">
<label class="search"><span data-icon="search"></span><input id="search" type="search" aria-label="Поиск" placeholder="Поиск по заявкам"><kbd>/</kbd></label>
<label class="filter"><span data-icon="person"></span><select id="owner" aria-label="Исполнитель"></select></label>
<label class="filter"><span data-icon="priority"></span><select id="priority" aria-label="Приоритет"><option value="">Все приоритеты</option><option value="urgent">Срочный</option>
<option value="high">Высокий</option><option value="normal">Обычный</option><option value="low">Низкий</option></select></label>
<span class="spacer"></span><small id="sync"></small><button id="refresh" title="Обновить" aria-label="Обновить"></button></nav>
<section class="capture">
<div class="composer"><span data-icon="pen"></span><textarea id="entry" rows="1" maxlength="3000" aria-label="Быстрая заявка"
placeholder="Новая заявка…"></textarea></div>
<div class="links"><button id="choose"><span data-icon="client"></span><span id="chosen">Клиент</span></button><button id="details"><span data-icon="phone"></span>Контакт</button></div>
<div class="send"><button id="queue">В очередь</button><button id="mine">Взять себе</button>
<select aria-label="Передать коллеге" id="give"></select>
<button class="primary" id="finish" title="Вторая строка или весь текст станет результатом"><span data-icon="check"></span>Сразу закрыть <kbd>Ctrl ↵</kbd></button></div>
<div id="contactRow" hidden><input aria-label="Контакт" id="contact" maxlength="200" placeholder="Телефон, email или @username"></div>
</section>
<section id="board" aria-label="Доска"></section><button id="more" hidden>Загрузить ещё</button>
</main>
<section id="gate"><span data-icon="lock"></span><h2>Открываем доску…</h2><p></p></section>
<p id="status" role="status"></p>
<dialog id="modal"><div class="buttons"><h2 id="heading"></h2><span class="spacer"></span><button id="dismiss" aria-label="Закрыть окно">✕</button></div>
<div id="inside"></div><p id="error" role="alert"></p></dialog>
</body></html>`;

export const boardStyle = String.raw`
*{box-sizing:border-box}[hidden],:empty:is(#status,#error){display:none!important}
:root{font:15px/1.45 system-ui,sans-serif;color:#202538;background:#bdb5e5;--line:#dfe3ef;--blue:#574bcb;--ink:#57617a;--lift:0 2px 6px #241d5114,0 1px 2px #241d5112;--gap:clamp(12px,1.15vw,24px)}
body{margin:0;min-height:100vh}
#scene{position:fixed;inset:0;z-index:-1;width:100%;height:100%;pointer-events:none}
#sun{stroke-width:clamp(54px,10vh,135px)}
header{background:#fffffff5;box-shadow:0 2px 10px #241d5114}
.bar,main{width:96%;margin:auto;max-width:2480px}
.bar,.buttons,.meta,.line,nav,.filter,.search,h3,.links,.send,.composer,#profile,button,.person,.tag,.empty,.who{display:flex;align-items:center;gap:8px}
.bar{height:62px;gap:12px}.logo{width:32px}h1,h2,h3,p{margin:0}
h1,h2{font-size:20px;letter-spacing:-.55px}h3{font-size:16px;letter-spacing:-.3px;min-height:34px;margin:0 4px 10px;gap:9px}
.spacer{flex:1}
.ico,[data-icon]{display:inline-flex;flex:none;width:18px;height:18px}
button,input,textarea,select{font:inherit;color:inherit;background:white;border-radius:9px;border:1px solid var(--line);padding:8px 11px;max-width:100%;min-width:0}
button,select{font-size:14px;font-weight:550;cursor:pointer;justify-content:center;transition:background .12s,box-shadow .12s}
button:hover,select:hover{background:#f0efff;color:#493dbb}button:disabled,select:disabled{opacity:.55;cursor:progress}
.primary{color:white;background:var(--blue);border-color:transparent;box-shadow:0 2px 3px #31269920}
.primary:hover{background:#4436b7;color:white}
:focus-visible{outline:3px solid #8781f2;outline-offset:2px}
kbd{font:12px system-ui;border-radius:5px;padding:1px 5px;background:#ffffff24}
#logout,#theme,#dismiss{color:var(--ink);border:0;background:none;width:35px;height:35px;padding:6px}
#logout:hover,#theme:hover,#dismiss:hover{background:#e8e8f4}
#profile{border-left:1px solid var(--line);padding-left:17px;font-size:14px;font-weight:600}
#name,#chosen,.who,.client{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:16ch}
#avatar,.avatar,.count,.state,.empty .ico,#gate>span{display:grid;place-items:center;flex:none}
#avatar,.avatar{font-size:11px;font-weight:700;width:26px;height:26px;border-radius:50%;background:#e9e5ff;color:#5a42b4}
#avatar{width:32px;height:32px;font-size:13px}
nav{margin:17px 0 12px;gap:10px}
nav>label,#refresh{height:38px;border-radius:10px;background:#ffffffef;box-shadow:var(--lift);border:0;color:#333d59}
nav>label{padding:0 10px 0 12px}
nav select,#search{background:transparent;border:none;height:100%;padding:0;outline:none}
nav select{padding-right:3px;max-width:185px}
nav label:focus-within{box-shadow:0 0 0 3px #bebaff}
nav [data-icon]{color:var(--ink)}
.search{width:clamp(260px,23vw,500px)}#search{flex:1;font-size:14px}
.search kbd{background:#e8eaf3;color:#56607b;padding:1px 7px}
#refresh{padding:10px}#refresh:hover{background:white}
#sync{color:white;text-shadow:0 1px 4px #28306190;font-size:13px}
.capture{display:grid;grid-template-columns:minmax(230px,1fr) auto auto;align-items:center;gap:10px;background:white;border-radius:14px;box-shadow:var(--lift);padding:11px 12px 11px 18px;margin-bottom:var(--gap)}
.composer{gap:12px;color:var(--blue);min-width:0}
.composer>span,.composer .ico{width:21px;height:21px}
textarea{display:block;width:100%;resize:vertical}
#entry{padding:5px 0;border:0;font-size:16px;line-height:24px;color:#202538;resize:none;outline:none;min-height:34px;max-height:160px;field-sizing:content}
@supports not (field-sizing:content){#entry{resize:vertical;min-height:58px}}
#entry:focus::placeholder{color:#626985}
.capture:has(#entry:focus-visible){box-shadow:0 0 0 2px #cfcafe,var(--lift)}
.links{gap:2px;padding-right:10px;border-right:1px solid var(--line)}
.links button{color:var(--ink);border:0;gap:5px;padding-inline:8px}
.links button.active{background:#eeebff;color:#5143bd}
.send{gap:6px}#give{max-width:145px}#contactRow{grid-column:1/-1}#contact{width:min(100%,460px)}
#board{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--gap);align-items:start;padding-bottom:24px}
.lane{--color:#f3b822;--tint:#fff9eaea;--soft:#ffedb9;--ink2:#91620b;
background:var(--tint);border-radius:16px;border-top:5px solid var(--color);padding:12px 10px 11px;box-shadow:0 6px 22px #15184824;min-height:135px}
.work{--color:#a67aff;--tint:#f5efffea;--soft:#e6d9ff;--ink2:#6740bc}
.wait{--color:#61b8f5;--tint:#e9f6ffee;--soft:#cfebff;--ink2:#246598}
.done{--color:#31c79a;--tint:#e6faf4eb;--soft:#c6f2e3;--ink2:#117557}
.lane.over{outline:3px solid var(--color);background:var(--soft)}
.state{color:var(--ink2)}.state .ico{width:20px;height:20px;stroke-width:2.1}
.count{background:var(--soft);color:var(--ink2);font-size:12px;min-width:23px;border-radius:8px;padding:2px 6px}
.add{margin-left:auto;border:0;color:var(--ink2);background:transparent;padding:5px}
.add:hover{background:var(--soft);color:var(--ink2)}
.add .ico{width:20px;height:20px}
article{background:white;border-radius:12px;box-shadow:var(--lift);border:1px solid #3c465310;padding:14px;margin-top:10px;cursor:pointer;overflow-wrap:anywhere;transition:box-shadow .15s,transform .15s}
article:hover{box-shadow:0 4px 12px #29254920;transform:translateY(-1px)}
article:active{transform:none}
.meta,small{font-size:13px;color:var(--ink)}
.meta{gap:7px;min-width:0}
.client{max-width:none;flex:1;font-weight:600;color:#525c76}
.number{color:#727c90;font-variant-numeric:tabular-nums;flex:none}
.tag{background:#eef1f7;color:#515e7a;font-size:12px;font-weight:600;padding:3px 7px;gap:4px;border-radius:6px}
.tag .ico{width:14px;height:14px;stroke-width:2.3}
.high{background:#fff0d6;color:#994900}.urgent{background:#ffe5e5;color:#b52832}.low{background:#e5f6e8;color:#296843}
.title{font-size:16px;font-weight:620;letter-spacing:-.2px;line-height:1.35;margin:10px 0 0;white-space:pre-line}
.subtitle{margin-top:5px;font-size:14px;color:#515b73;white-space:pre-line}
.done .title{color:#465968}
.note{background:#fff5d8;border-radius:8px;padding:8px 10px;color:#765311;font-size:14px;margin-top:10px;white-space:pre-line}
.note .ico{vertical-align:-2px;width:15px;height:15px;margin-right:6px}
.line{flex-wrap:wrap;margin-top:14px;gap:5px}
.person{max-width:100%;gap:6px;font-size:13px;color:#45516b}
.person .avatar{background:var(--soft);color:var(--ink2)}
.person .who{display:block;max-width:24ch}
.actions{border-top:1px solid #ecedf3;margin-top:11px;padding-top:8px;display:flex;gap:2px;flex-wrap:wrap}
.actions button{font-size:13px;padding:5px 6px;border:0;color:var(--ink);gap:4px}
.actions .ico{width:15px;height:15px}
.actions .complete,.line .take{margin-left:auto;background:#ecf9f4;color:#127357}
.line .take{background:#eeebff;color:#5443bf;font-size:13px;padding:5px 10px;border:none}
.actions .complete:hover{background:#d0f4e3}.line .take:hover{background:#ddd8ff}
.empty{width:100%;padding:16px 5px 22px;gap:6px;font-size:14px;color:var(--ink2);background:transparent;border:0;justify-content:center}
.empty:hover{background:var(--soft);color:var(--ink2)}
#more{margin:0 auto 30px}
#status{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);background:#212340;color:white;padding:12px 18px;border-radius:10px;max-width:94vw;z-index:3;box-shadow:var(--lift)}
#error{color:#a32b25;margin-top:12px}
dialog,#gate{background:white;width:min(560px,94vw);max-height:90dvh;padding:24px;border:0;border-radius:20px;color:inherit;box-shadow:0 24px 70px #11213d33}
#gate{width:min(380px,93vw);margin:18vh auto;text-align:center;padding:35px}
#gate p{color:var(--ink);margin-top:10px}#gate>span{margin:0 auto 16px;background:#efedff;color:var(--blue);border-radius:16px;width:54px;height:54px}
#gate .ico{width:26px;height:26px}
dialog::backdrop{background:#11173166;backdrop-filter:blur(4px)}
dialog p{overflow-wrap:anywhere;white-space:pre-wrap}dialog input{width:100%}.buttons{flex-wrap:wrap}
#inside>*{margin-top:14px}#inside>button{width:100%}#inside h3{margin:20px 0 5px}
.history{border-top:1px solid var(--line);padding:12px 2px;margin:0}.history p{margin:5px 0}
.plain{background:#eef0f7}.plain #scene{display:none}.plain #sync{color:var(--ink);text-shadow:none}.plain .lane{box-shadow:0 2px 8px #2c224711}
@media(min-width:1900px){article{padding:18px}.title,h3{font-size:18px}.subtitle,.meta,button,select,.actions button,.person{font-size:15px}.lane{padding:14px}.capture{padding:16px 20px}}
@media(max-width:1440px){article{padding:12px}.actions button{padding:5px 4px}.actions button:not(.complete) .ico{display:none}}
@media(max-width:1220px){.capture{grid-template-columns:1fr auto}.send{grid-column:1/-1}.links{border:0;padding:0}.lane{padding:10px 7px}h3{font-size:15px;gap:6px}.actions button{font-size:12px}.title{font-size:15px}}
@media(max-width:1050px){#board{grid-template-columns:repeat(2,minmax(0,1fr))}#sync{display:none}.lane{padding:11px}.actions button{font-size:13px}.actions button:not(.complete) .ico{display:block}}
@media(max-width:820px){nav{flex-wrap:wrap;gap:7px}nav .spacer{display:none}.search{flex:1;min-width:180px}.send{flex-wrap:wrap}.links{flex-wrap:wrap}.capture{grid-template-columns:minmax(0,1fr);padding:12px}.actions button:not(.complete) .ico{display:none}}
@media(max-width:680px){
.bar{height:54px;gap:8px}.bar,main{width:94%}#name,kbd{display:none}#profile{padding-left:8px;gap:4px}h1{font-size:17px}.logo{width:28px}
nav{display:grid;grid-template-columns:1fr 1fr 38px;margin:12px 0}
.search{grid-column:1/3;grid-row:1;width:100%;min-width:0}#refresh{grid-row:1;grid-column:3}
.filter{padding:0 7px;gap:5px;min-width:0}.filter:last-of-type{grid-column:2/4}
nav select{width:100%;font-size:13px}#search,input{font-size:16px}
#board{grid-template-columns:minmax(0,1fr)}.lane{min-height:0}h3{margin-bottom:0;font-size:16px}
.capture{gap:4px}.send{display:grid;grid-template-columns:1fr 1fr;margin-top:6px}
.send>*{font-size:13px;min-height:38px;padding:6px 4px}#give{max-width:100%}.send:has(#give[hidden]) .primary{grid-column:1/-1}
#status{width:92%}.actions button{padding:8px;font-size:14px}
dialog{padding:16px}article{padding:14px}.empty{padding:10px}.title{font-size:16px}
}
@media(max-width:380px){nav [data-icon],#avatar,.send [data-icon]{display:none}.actions button{font-size:13px;padding:6px 4px}}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
`;

export const boardScript = String.raw`
'use strict';
const $=id=>document.getElementById(id);
const lanes={new:'Нужно сделать',work:'В работе',wait:'Ждём клиента',done:'Готово'};
const priorities={low:'Низкий',normal:'Обычный',high:'Высокий',urgent:'Срочно'};
const labels={'ticket.created':'Создана','ticket.taken':'Взята в работу','ticket.closed':'Закрыта','ticket.transferred':'Передана',
  'ticket.resolution_saved':'Решение сохранено','ticket.waiting':'Ожидание клиента','ticket.resumed':'Работа продолжена',
  'ticket.reopened':'Открыта повторно','ticket.client_linked':'Привязан клиент','ticket.client_changed':'Заменён клиент','ticket.client_unlinked':'Отвязан клиент','ticket.organization_changed':'Изменена организация','ticket.assigned':'Назначен инженер'};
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
const paths={
  search:'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M16 16l5 5',
  pen:'M4 20l5-1L21 7l-4-4L5 15zM14 6l4 4M13 20h8',
  person:'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0',
  client:'M3 21h18M5 21V4h10v17M15 10h5v11M9 8h2M9 12h2M9 16h2',
  priority:'M5 19v-5M12 19V9M19 19V4',
  phone:'M4 3h4l2 5-2 2c1 3 3 5 6 6l2-2 5 2v4c0 3-9 0-13-4S1 3 4 3Z',
  theme:'M4 3h16q1 0 1 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 1-2M3 17l6-6 4 4 3-3 5 5M17 7a1 1 0 1 1-2 0 1 1 0 1 1 2 0',
  logout:'M10 4H4v16h6M10 12h11m-5-5 5 5-5 5',
  refresh:'M20 5v6h-6M20 11a8 8 0 1 0-1 6',
  check:'M5 12l5 5L20 7',plus:'M4 12h16M12 4v16',
  note:'M4 4h16v11l-5 5H4zM14 20v-6h6M8 9h8',
  send:'M4 17v-2q0-6 6-6h10M15 4l5 5-5 5',
  new:'M2 14l4-9h12l4 9v5H2zM2 14h6l1 2h6l1-2h6',
  work:'M12 3a9 9 0 1 1-9 9M3.3 9l.4-1M6 5.3l1-.8M12 8v4l3 2',
  wait:'M6 3h12M6 21h12M7 3v3c0 3 5 6 5 6s5-3 5-6V3M7 21v-3c0-3 5-6 5-6s5 3 5 6v3',
  done:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
  lock:'M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3M12 14v3'
};
function icon(key){
  const ns='http://www.w3.org/2000/svg',s=document.createElementNS(ns,'svg'),p=document.createElementNS(ns,'path');
  for(const [k,v] of Object.entries({viewBox:'0 0 24 24',class:'ico',fill:'none',stroke:'currentColor','stroke-width':'1.8','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))s.setAttribute(k,v);
  p.setAttribute('d',paths[key]);s.append(p);return s;
}
function initials(name){
  return String(name||'').trim().split(/\s+/).slice(0,2).map(s=>Array.from(s)[0]||'').join('').toUpperCase();
}
function theme(plain){
  document.body.classList.toggle('plain',plain);
  const b=$('theme');b.setAttribute('aria-pressed',String(plain));
  b.title=plain?'Вернуть пейзаж':'Однотонный фон';
}
document.querySelectorAll('[data-icon]').forEach(n=>n.append(icon(n.dataset.icon)));
for(const id of ['refresh','logout','theme'])$(id).append(icon(id));
try{theme(localStorage.getItem('board.plain')==='1')}catch{}
$('theme').onclick=()=>{
  const plain=!document.body.classList.contains('plain');theme(plain);
  try{localStorage.setItem('board.plain',plain?'1':'0')}catch{}
};
function gate(title,message){
  $('gate').hidden=false;
  $('gate').querySelector('h2').textContent=title;
  $('gate').querySelector('p').textContent=message;
}
function report(text,persistent=false){
  clearTimeout(notice);
  if($('modal').open){$('error').textContent=text;return}
  $('status').textContent=text;
  if(!persistent)notice=setTimeout(()=>$('status').textContent='',4500);
}
function lock(){
  generation++; actor=''; tickets=[]; $('modal').close();$('inside').replaceChildren();
  $('workspace')?.remove();$('name').textContent='';$('avatar').textContent='';$('profile').hidden=true;$('logout').hidden=true;
  $('status').textContent='';gate('Вход через Telegram','В личном чате с ботом нажмите «Доска заявок», затем «Открыть в браузере».');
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
    $('gate').hidden=true;$('avatar').textContent=initials(data.name);$('profile').hidden=false;
    $('name').textContent=data.name; $('workspace').hidden=false;
    const was=$('owner').value;
    people($('owner'),data.people,innerWidth<480?'Исполнитель':'Все исполнители');option($('owner'),actor,'Только мои');option($('owner'),'free','Без исполнителя');
    $('owner').value=was; if($('owner').selectedIndex<0)$('owner').value='';
    people($('give'),data.people,'Передать…');$('give').hidden=!data.people.length;
    $('more').hidden=!data.more;
    $('sync').textContent='Обновлено в '+new Date().toLocaleTimeString('ru-RU');draw();
  }catch(e){if(g!==generation)return;if($('workspace')?.hidden)gate('Доска недоступна',e.message);else if($('workspace')){$('sync').textContent='Данные устарели';report(e.message,true)}}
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
function choose(c){clientId=c?.id||'';$('chosen').textContent=c?c.name:'Клиент';$('choose').classList.toggle('active',!!c)}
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
  const meta=el('div',null,'meta');
  meta.append(el('span','№ '+t.id,'number'));
  if(t.client){
    const c=el('span',t.client,'client');c.title=t.client;meta.append(c);
  }else meta.append(el('span',null,'spacer'));
  if(Object.hasOwn(priorities,t.priority)&&t.priority!=='normal'){
    const badge=el('span',priorities[t.priority],'tag '+t.priority);
    badge.prepend(icon('priority'));meta.append(badge);
  }
  const lines=String(t.title||'').trim().split(/\r?\n/),first=lines.shift()||'Обращение';
  const prefix=t.client+' — ';
  a.append(meta,el('div',t.client&&first.startsWith(prefix)&&first.length>prefix.length?first.slice(prefix.length):first,'title'));
  if(lines.length)a.append(el('div',lines.join('\n'),'subtitle'));
  if(t.note){
    const n=el('p',t.note,'note');n.prepend(icon('note'));n.title='Внутренняя заметка';a.append(n);
  }
  const foot=el('div',null,'line');
  if(t.owner){
    const p=el('span',null,'person'),who=(t.offered?'Предложено · ':'')+t.owner;
    p.append(el('span',initials(t.owner),'avatar'),el('span',who,'who'));p.title=who;foot.append(p);
  }else foot.append(el('small','Без исполнителя'));
  if(t.team)foot.append(el('span',t.team,'tag'));
  if(t.take)foot.append(btn('Взять',()=>save('take',idOf(t)),'take'));
  a.append(foot);
  if(t.manage){
    const actions=el('div',null,'actions');
    for(const [label,key,fn,cls] of [['Заметка','note',()=>edit(t,false)],['Передать','send',()=>detail(t)],['Готово','check',()=>edit(t,true),'complete']]){
      const b=btn(label,fn,cls);b.prepend(icon(key));actions.append(b);
    }
    a.append(actions);
  }
  return a;
}
function draw(){
  const q=$('search').value.toLowerCase(),owner=$('owner').value,priority=$('priority').value;
  const visible=tickets.filter(t=>(!owner||(owner==='free'?!t.ownerRef:t.ownerRef===owner))&&(!priority||priority===t.priority)
    &&[t.title,t.client,t.note,t.owner,t.team,t.id].join(' ').toLowerCase().includes(q));
  $('board').replaceChildren();
  for(const [lane,title] of Object.entries(lanes)){
    const col=el('section',null,'lane '+lane),items=visible.filter(t=>t.lane===lane),h=el('h3',title);
    const state=el('span',null,'state');state.append(icon(lane));
    h.prepend(state);h.append(el('span',items.length,'count'));col.append(h);
    const label=lane==='done'?'Записать выполненную':lane==='work'?'Взять новую заявку себе':'Добавить заявку';
    const add=()=>{
      $('entry').focus();$('entry').scrollIntoView({block:'center'});
      report('Введите текст и нажмите «'+({new:'В очередь',work:'Взять себе',done:'Сразу закрыть'})[lane]+'».');
    };
    if(lane!=='wait'&&(items.length||q||owner||priority)){
      const b=btn(null,add,'add');b.title=label;b.setAttribute('aria-label',label);b.append(icon('plus'));h.append(b);
    }
    col.ondragover=e=>{if(drag){e.preventDefault();col.classList.add('over')}};
    col.ondragleave=e=>{if(!col.contains(e.relatedTarget))col.classList.remove('over')};
    col.ondrop=e=>{e.preventDefault();col.classList.remove('over');move(drag,lane);drag=null};
    items.forEach(t=>col.append(card(t)));
    if(!items.length){
      if(q||owner||priority)col.append(el('div','Нет совпадений','empty'));
      else if(lane==='wait')col.append(el('div','Нет заявок в ожидании','empty'));
      else {const b=btn(label,add,'empty');b.prepend(icon('plus'));col.append(b)}
    }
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
$('logout').onclick=async()=>{try{await api('logout');lock()}catch(e){if($('workspace'))report('Выход не подтверждён. Повторите попытку.',true)}};
(async()=>{
  const grant=location.hash.slice(1);
  history.replaceState(null,'','/board/');
  if(grant)await api('login',{grant});
  $('logout').hidden=false;
  report('');await reload();
  if(actor)$('entry').focus();
  setInterval(()=>{if(actor&&!busy&&!loading&&!drag&&!document.hidden&&!$('modal').open&&!page&&document.activeElement?.tagName!=='SELECT')reload()},30000);
})().catch(e=>{if($('workspace')){$('logout').hidden=false;gate('Не удалось войти',e.message)}});
`;
