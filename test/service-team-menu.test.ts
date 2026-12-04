const render = jest.fn(), send = jest.fn(), read = jest.fn(), save = jest.fn(), update = jest.fn(), exists = jest.fn();
const profile = { userid: '9001', messenger: 'telegram', organization: 'Завод', org_input: null, org_binding_version: 3 };
function query(result: unknown) {
  const q = { sort: () => q, select: () => q, skip: () => q, limit: () => q, lean: async () => result }; return q;
}
jest.mock('../src/db', () => ({
  ClientProfile: {find: () => query([profile]), updateOne: (...a: any[]) => update(...a)},
  Supportee: {exists: (...a: any[]) => exists(...a), findOne: () => query({name: 'Ольга'})},
}));
jest.mock('../src/ticket-ui', () => ({answer: (...a: any[]) => render(...a), e: (s: string) => s}));
jest.mock('../src/middleware', () => ({sendMessage: (...a: any[]) => send(...a), reply: jest.fn()}));
jest.mock('../src/routing-settings', () => ({
  readRoutingSettings: (...a: any[]) => read(...a), saveRoutingSetting: (...a: any[]) => save(...a),
}));
import { renderClassic } from '../src/ticket-rich-ui';
import cache from '../src/cache';
import { openServiceMenu, serviceMenuCallback, serviceMenuInput } from '../src/service-team-menu';
const ctx = (id = '1'): any => ({messenger: 'telegram', from: {id}, chat: {id, type: 'private'}, answerCbQuery: jest.fn()});
const admin = ctx();
function button(label: string) {
  const rows = render.mock.calls.at(-1)[2];
  return rows.flat().find((b: any) => b.text === label).callback_data;
}
async function tap(label: string) {
  const data = button(label); await serviceMenuCallback({...admin, callbackQuery: { data }}); return data;
}
async function enter(text: string, id = 19) {
  const msg = { text, reply_to_message: { from: {is_bot: true}, text: send.mock.calls.at(-1)[2], message_id: id } };
  return serviceMenuInput({ ...admin, message: msg });
}
let settings: any;
beforeEach(() => {
  jest.clearAllMocks(); settings = { etag: 'r1', service_teams: [] };
  cache.staffMembers = new Map([['1', {telegram_id: '1', name: 'Админ', role: 'admin'}], ['2', {telegram_id: '2', name: 'Ирина', role: 'agent'}]] as any);
  read.mockImplementation(async () => settings);
  save.mockImplementation(async (_actor, etag, field, all) => {
    if (etag !== settings.etag) throw Error('settings_stale');
    settings = {etag: etag + 'r', [field]: all}; return settings;
  });
  exists.mockResolvedValue(false); send.mockResolvedValue('19'); update.mockResolvedValue({modifiedCount: 1});
});
it('creates a team, attaches an organization and binds a checked profile without typing identifiers', async () => {
  await openServiceMenu(admin);
  await tap('➕ Создать команду');
  expect(await enter('Первая линия', 18)).toBe(true);
  expect(save).not.toHaveBeenCalled();
  await enter('Первая линия'); await tap('☐ Ирина'); const replay = await tap('Сохранить состав');
  expect(settings.service_teams[0]).toMatchObject({name: 'Первая линия', members: ['2']});
  await serviceMenuCallback({...admin, callbackQuery: {data: replay}});
  expect(save).toHaveBeenCalledTimes(1);
  await tap('Организации'); await tap('➕ Добавить организацию'); await enter('Завод');
  await tap('Подтвердить'); await tap('Завод'); await tap('Ольга · Завод');
  expect(update).not.toHaveBeenCalled();
  expect(render.mock.calls.at(-1)[1]).toContain('tg://user?id=9001');
  await tap('Подтвердить');
  expect(update).toHaveBeenCalledWith(expect.objectContaining({userid:'9001',organization:'Завод',$or:[{org_binding_version:3}]}),
    expect.objectContaining({$set:{service_org_ref:{authority:'support-bot',instance:'service-queue',id:settings.service_teams[0].organizations[0].id}}}));
});
it('rejects foreign, group and revoked callbacks, and stale settings at save', async () => {
  await openServiceMenu(admin); const data = button('➕ Создать команду');
  for (const other of [ctx('2'), {...ctx(), chat:{id:'-123',type:'supergroup'}}]) {
    await serviceMenuCallback({...other, callbackQuery:{data}}); expect(send).not.toHaveBeenCalled();
  }
  await tap('➕ Создать команду'); await enter('Вторая'); await tap('☐ Ирина');
  const write = button('Сохранить состав');
  cache.staffMembers.get('1')!.active = false;
  await serviceMenuCallback({...admin,callbackQuery:{data:write}});
  expect(save).not.toHaveBeenCalled();
  cache.staffMembers.get('1')!.active = true;
  settings = { ...settings, etag:'external' };
  await serviceMenuCallback({...admin,callbackQuery:{data:write}});
  expect(settings.service_teams).toEqual([]);
});
it('protects engineers with active tickets and consumes only its own ForceReply', async () => {
  settings.service_teams = [{id:'ops',name:'Линия',members:['1','2'],organizations:[]}];
  await openServiceMenu(admin); await tap('Линия'); await tap('👥 Состав команды'); await tap('☑ Ирина');
  exists.mockResolvedValue(true); await tap('Сохранить состав');
  expect(save).not.toHaveBeenCalled(); expect(render.mock.calls.at(-1)[1]).toContain('Сначала передайте');
  expect(await serviceMenuInput({...admin, message:{text:'ответ инженера'}})).toBe(false);
});

it('renders long contact labels within Telegram limits and keeps their full organization on confirmation', async () => {
  settings.service_teams = [{id:'ops',name:'Линия',members:['1'],organizations:[{authority:'support-bot',instance:'service-queue',id:'1133aaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',name:'Завод'}]}];
  const old = profile.organization;
  try {
    profile.organization = 'Я'.repeat(120);
    await openServiceMenu(admin, 'contacts');
    const [,body,buttons] = render.mock.calls.at(-1);
    expect(() => renderClassic({bodyHtml:body,buttons})).not.toThrow();
    await tap(buttons[0][0].text); await tap('Завод · Линия');
    expect(render.mock.calls.at(-1)[1]).toContain(profile.organization);
  } finally { profile.organization = old; }
});
it('consumes replies to a stale administrative prompt after the role has been revoked', async () => {
  await openServiceMenu(admin); await tap('➕ Создать команду');
  cache.staffMembers.delete('1');
  expect(await enter('Название команды')).toBe(true);
  expect(save).not.toHaveBeenCalled();
});
