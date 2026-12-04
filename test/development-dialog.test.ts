import { Context } from '../src/interfaces';
import cache from '../src/cache';
import { developmentCallback, developmentInput } from '../src/development-dialog';
import * as gateway from '../src/development-gateway';

const draw = jest.fn(), send = jest.fn();
jest.mock('../src/ticket-ui', () => ({answer: (...args: unknown[]) => draw(...args), STAFF_HOME: {text:'Главная',callback_data:'tm:home:0'}}));
jest.mock('../src/middleware', () => ({sendMessage: (...args: unknown[]) => send(...args)}));

const call = jest.spyOn(gateway, 'fetchDevelopment');
const token = 'token_123456789';
const view = {title:'Задача <Мост>', body:'Исполнитель: Claude Code Max', actions:[
  {kind:'action' as const, label:'Передать в AOR', token},
  {kind:'reply' as const, label:'Уточнить', token:'reply_123456789'}
]};
const ctx = (data: string): Context => ({
  chat:{type:'private', id:'42'}, from:{id:'42'}, session:{}, messenger:'telegram', answerCbQuery:jest.fn(),
  callbackQuery:{id:'101', data, message:{chat:{id:'42'},message_id:5,message_thread_id:2}},
} as unknown as Context);
beforeEach(() => {
  jest.clearAllMocks(); call.mockResolvedValue(view); send.mockResolvedValue('19');
  cache.staffMembers = new Map([['42', {telegram_id:'42', name:'Админ', role:'admin'}]]);
});
test('menu opens locally, choice and explicit dispatch are separate scoped requests', async () => {
  const c = ctx('dev:home');
  await developmentCallback(c);
  expect(call).not.toHaveBeenCalled();
  expect(draw.mock.lastCall[2].flat().map((b: any) => b.callback_data)).toContain('dev:new');
  c.callbackQuery.data = 'dev:new'; await developmentCallback(c);
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({actor_id:'42',thread_id:'2',operation:'new',request_id:'cb-101'}));
  expect(draw.mock.lastCall[1]).toContain('&lt;Мост&gt;');
  c.callbackQuery.data = draw.mock.lastCall[2][0][0].callback_data;
  c.callbackQuery.id = '102'; await developmentCallback(c);
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({operation:'action',token,request_id:'cb-102'}));
});
test('claims the reply once and preserves its dialog and message identity', async () => {
  const c = ctx('dev:r:' + token); await developmentCallback(c);
  const original = {from:{is_bot:true},message_id:19,text:send.mock.lastCall[2]};
  const messageContext: any = {...c, callbackQuery:undefined,message:{message_thread_id:2,message_id:7,reply_to_message:original,text:'Добавь команду Тигр'}};
  await developmentInput(messageContext); await developmentInput(messageContext);
  expect(call).toHaveBeenCalledTimes(1);
  expect(call.mock.calls[0][0]).toMatchObject({operation:'reply',request_id:'msg-7',thread_id:'2',token,text:'Добавь команду Тигр'});
  for (const id of [1, 21]) {
    expect(await developmentInput({...messageContext,message:{...messageContext.message,reply_to_message:{...original,message_id:id}}})).toBe(true);
  }
  expect(await developmentInput({...messageContext, message:{text:'Обычное обращение'}})).toBe(false);
  cache.staffMembers.clear();
  expect(await developmentInput(messageContext)).toBe(true);
  expect(call).toHaveBeenCalledTimes(1);
});
test('shared, foreign, inactive and non-admin access is denied before contacting AOR', async () => {
  const c = ctx('dev:a:' + token);
  await developmentCallback({...c,chat:{...c.chat,type:'supergroup'}});
  await developmentCallback({...c,from:{...c.from,id:'50'}});
  for (const role of ['supervisor','agent'] as const) {
    cache.staffMembers.get('42')!.role = role; await developmentCallback(c);
  }
  cache.staffMembers.get('42')!.role = 'admin'; cache.staffMembers.get('42')!.active = false;
  await developmentCallback(c); expect(call).not.toHaveBeenCalled(); expect(draw).not.toHaveBeenCalled();
});
test('uncertain submission leads to status lookup and never automatic redispatch', async () => {
  call.mockRejectedValueOnce(Error('timeout')); const c = ctx('dev:a:' + token); await developmentCallback(c);
  expect(call).toHaveBeenCalledTimes(1); expect(draw.mock.lastCall[1]).toContain('не подтвердил результат');
  expect(draw.mock.lastCall[2].flat().map((b: any)=>b.callback_data)).toContain('dev:dialogs');
});
