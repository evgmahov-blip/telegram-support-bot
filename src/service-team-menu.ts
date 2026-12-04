import { randomBytes } from 'crypto';
import cache from './cache';
import * as db from './db';
import { Context, Messenger } from './interfaces';
import { reply, sendMessage } from './middleware';
import { readRoutingSettings, SettingsSnapshot } from './routing-settings';
import { attachOrganization, bindContact, resolveOrganization, saveMembers } from './service-team-changes';
import { ServiceTeam } from './service-teams';
import { staffDisplayName } from './staff-names';
import { canPerformAction, getStaffRole } from './team';
import { boundedText } from './ticket-rich-ui';
import { answer, e } from './ticket-ui';
import * as log from './logger';

type Action = (ctx: Context) => Promise<void>;
type Choice = [label: string, action: Action];
type Organization = ServiceTeam['organizations'][number];
type Page = { key: string; actions: Action[]; prompt?: { id: string; accept: Action } };
const pages = new Map<string, Page>();
const actor = (ctx: Context) => String(ctx.from.id);
const privateAdmin = (ctx: Context) => ctx.messenger === Messenger.TELEGRAM && ctx.chat?.type === 'private'
  && String(ctx.chat.id) === actor(ctx) && canPerformAction(actor(ctx), 'manage_team');
const sessionKey = (ctx: Context) => actor(ctx) + ':' + (ctx.message?.message_thread_id ?? ctx.callbackQuery?.message?.message_thread_id ?? 0);
const PAGE = 6;
const promptTitle = 'Команды поддержки · ';
const again = 'Откройте раздел заново: сведения изменились или кнопка устарела.';

export function leaveServiceMenu(ctx: Context) {
  if (ctx.from?.id && ctx.chat?.type === 'private') pages.delete(sessionKey(ctx));
}

async function screen(ctx: Context, body: string, choices: Choice[], back?: Choice) {
  const links = back ? [...choices, back] : choices;
  const page: Page = { key: randomBytes(9).toString('hex'), actions: links.map(c => c[1]) };
  pages.set(sessionKey(ctx), page);
  await answer(ctx, body, [...links.map(([text], i) => [{ text: boundedText(text, 100), callback_data: 'st:' + page.key + ':' + i }]),
    [{ text: '⬅️ Настройки', callback_data: 'cfg:home' }, { text: '🏠 Главная', callback_data: 'tm:home:0' }]]);
  return page;
}

function navigation(page: number, more: boolean, go: (ctx: Context, page: number) => Promise<void>): Choice[] {
  const rows: Choice[] = [];
  if (page > 0) rows.push(['◀ Предыдущие', c => go(c, page - 1)]);
  if (more) rows.push(['Следующие ▶', c => go(c, page + 1)]);
  return rows;
}

async function namePrompt(ctx: Context, label: string, max: number, next: (ctx: Context, name: string) => Promise<void>, back: Choice) {
  const page = await screen(ctx, 'Введите название в ответ на сообщение бота.', [], back);
  const id = await sendMessage(actor(ctx), ctx.messenger, promptTitle + label, {
    reply_markup: { force_reply: true, input_field_placeholder: 'Введите название' },
    message_thread_id: ctx.callbackQuery?.message?.message_thread_id ?? ctx.message?.message_thread_id,
  });
  if (!id) throw Error('prompt_unavailable');
  page.prompt = { id, accept: async c => {
    const name = c.message.text?.trim();
    if (!name || name.startsWith('/') || name.length > max || /[\x00-\x1f\x7f]/.test(name)) {
      await namePrompt(c, 'Введите название одной строкой, до ' + max + ' символов.', max, next, back);
    } else await next(c, name);
  } };
}

async function report(ctx: Context, err: unknown) {
  log.error('Service team menu:', err);
  const reason = err instanceof Error ? err.message : '';
  const text = reason === 'team_settings_durability_unknown' ? 'Изменение принято, но сохранение на диск не подтверждено.'
    : /^([А-ЯЁ])/.test(reason) ? reason : again;
  await answer(ctx, e(text), [[{ text: 'Открыть команды', callback_data: 'cfg:teams' }]]);
}

export async function serviceMenuInput(ctx: Context): Promise<boolean> {
  const replied = ctx.message?.reply_to_message as { message_id?: number; text?: string; from?: { is_bot?: boolean } };
  if (!replied?.from?.is_bot || !replied.text?.startsWith(promptTitle) || ctx.chat?.type !== 'private') return false;
  const page = pages.get(sessionKey(ctx));
  if (!privateAdmin(ctx) || !page?.prompt || String(replied.message_id) !== page.prompt.id) {
    await reply(ctx, 'Этот запрос ввода уже закрыт.'); return true;
  }
  leaveServiceMenu(ctx);
  try { await page.prompt.accept(ctx); } catch (err) { await report(ctx, err); }
  return true;
}

export async function serviceMenuCallback(ctx: Context): Promise<boolean> {
  const [, token, index] = ctx.callbackQuery.data.split(':');
  const page = pages.get(sessionKey(ctx));
  const action = page?.key === token && /^\d+$/.test(index) ? page.actions[Number(index)] : undefined;
  if (!privateAdmin(ctx) || !action) { await ctx.answerCbQuery(again, true); return true; }
  leaveServiceMenu(ctx); // Claim the action before awaiting. Replayed taps cannot commit twice.
  await ctx.answerCbQuery();
  try { await action(ctx); } catch (err) { await report(ctx, err); }
  return true;
}

export async function openServiceMenu(ctx: Context, entry: 'teams' | 'contacts' = 'teams') {
  if (!privateAdmin(ctx)) return;
  const s = await readRoutingSettings(actor(ctx));
  if (entry === 'contacts' && s.service_teams.some(t => t.organizations.length)) await contacts(ctx, s);
  else await teams(ctx, s, 0, entry === 'contacts' ? 'Для привязки контакта сначала закрепите организацию за командой.\n' : '');
}

async function teams(ctx: Context, s: SettingsSnapshot, page = 0, notice = '') {
  const all = s.service_teams;
  const choices: Choice[] = all.slice(page * PAGE, (page + 1) * PAGE).map(t => [t.name, c => detail(c, s, t)]);
  choices.push(...navigation(page, (page + 1) * PAGE < all.length, (c, n) => teams(c, s, n)));
  choices.push(['➕ Создать команду', c => namePrompt(c, 'Как назвать команду?', 64, (c, name) =>
    members(c, s, { id: 't' + randomBytes(7).toString('hex'), name, members: [], organizations: [] }), ['Отмена', c => teams(c, s)])]);
  await screen(ctx, '<b>Команды поддержки</b>\n' + notice + (all.length ? 'Выберите команду.' : 'Команд пока нет.'), choices);
}

async function detail(ctx: Context, s: SettingsSnapshot, t: ServiceTeam, notice = '') {
  await screen(ctx, '<b>' + e(t.name) + '</b>\n' + notice + 'Инженеры: ' + t.members.length + '\nОрганизации: ' + t.organizations.length, [
    ['👥 Состав команды', c => members(c, s, { ...t, members: [...t.members] })],
    ['Организации', c => organizations(c, s, t)],
    ['Изменить название', c => namePrompt(c, 'Новое название команды', 64, async (c, name) => {
      await screen(c, 'Переименовать команду в «' + e(name) + '»?', [['Сохранить', c => storeTeam(c, s, { ...t, name })]], ['Отмена', c => detail(c, s, t)]);
    }, ['Отмена', c => detail(c, s, t)])],
  ], ['⬅️ Все команды', c => teams(c, s)]);
}

async function storeTeam(ctx: Context, s: SettingsSnapshot, t: ServiceTeam) {
  if (s.service_teams.some(other => other.id !== t.id && other.name.toLowerCase() === t.name.toLowerCase())) throw Error('Команда с таким названием уже есть');
  await saveMembers(actor(ctx), s, t);
  const fresh = await readRoutingSettings(actor(ctx));
  const saved = fresh.service_teams.find(x => x.id === t.id);
  if (!saved) throw Error('settings_stale');
  await detail(ctx, fresh, saved, 'Команда сохранена.\n');
}

async function members(ctx: Context, s: SettingsSnapshot, t: ServiceTeam, page = 0) {
  const ids = [...new Set([...cache.staffMembers.keys()].filter(id => getStaffRole(id)).concat(t.members))];
  const choices: Choice[] = ids.slice(page * PAGE, (page + 1) * PAGE).map(id => {
    const on = t.members.includes(id);
    return [(on ? '☑ ' : '☐ ') + staffDisplayName(id), c => members(c, s, { ...t,
      members: on ? t.members.filter(v => v !== id) : [...t.members, id] }, page)];
  });
  choices.push(...navigation(page, (page + 1) * PAGE < ids.length, (c, n) => members(c, s, t, n)));
  if (t.members.length) choices.push(['Сохранить состав', c => storeTeam(c, s, t)]);
  const old = s.service_teams.find(x => x.id === t.id);
  await screen(ctx, '<b>' + e(t.name) + '</b>\nОтметьте инженеров. Выбрано: ' + t.members.length, choices,
    ['Отмена', c => old ? detail(c, s, old) : teams(c, s)]);
}

const orgName = (o: Organization) => o.name || 'Организация без названия';
function allOrgs(s: SettingsSnapshot) { return s.service_teams.flatMap(team => team.organizations.map(org => ({ team, org }))); }

async function organizations(ctx: Context, s: SettingsSnapshot, t: ServiceTeam, page = 0) {
  const opts: Choice[] = t.organizations.slice(page * PAGE, (page + 1) * PAGE).map(o => [orgName(o), c => contacts(c, s, t, o)]);
  opts.push(...navigation(page, (page + 1) * PAGE < t.organizations.length, (c, n) => organizations(c, s, t, n)));
  opts.push(['➕ Добавить организацию', c => chooseOrg(c, s, t)]);
  await screen(ctx, '<b>' + e(t.name) + '</b>\n' + (t.organizations.length ? 'Выберите организацию для привязки контакта.' : 'Пока нет закреплённых организаций.'), opts, ['⬅️ К команде', c => detail(c, s, t)]);
}

async function chooseOrg(ctx: Context, s: SettingsSnapshot, t: ServiceTeam, page = 0) {
  const list = allOrgs(s).filter(x => x.team.id !== t.id);
  const opts: Choice[] = list.slice(page * PAGE, (page + 1) * PAGE).map(x => [orgName(x.org) + ' · ' + x.team.name, c => confirmOrg(c, s, t, x.org)]);
  opts.push(...navigation(page, (page + 1) * PAGE < list.length, (c, n) => chooseOrg(c, s, t, n)));
  const back: Choice = ['Отмена', c => organizations(c, s, t)];
  const create: Action = c => namePrompt(c, 'Как называется организация?', 80, (c, name) => confirmOrg(c, s, t, resolveOrganization(s, name)), back);
  if (!opts.length) { await create(ctx); return; }
  await screen(ctx, 'Выберите существующую организацию или добавьте новую.', [['➕ Новая организация', create], ...opts], back);
}

async function confirmOrg(ctx: Context, s: SettingsSnapshot, t: ServiceTeam, org: Organization) {
  const old = allOrgs(s).find(x => x.org.instance === org.instance && x.org.id === org.id);
  const body = old && old.team.id !== t.id ? 'Перенести «' + e(orgName(org)) + '» из команды «' + e(old.team.name) + '» в «' + e(t.name) + '»?'
    : 'Закрепить «' + e(orgName(org)) + '» за командой «' + e(t.name) + '»?';
  await screen(ctx, body, [['Подтвердить', async c => {
    await attachOrganization(actor(c), s, t, org);
    const fresh = await readRoutingSettings(actor(c));
    const owner = allOrgs(fresh).find(x => x.team.id === t.id && x.org.instance === org.instance && x.org.id === org.id);
    if (!owner) throw Error('settings_stale');
    await organizations(c, fresh, owner.team);
  }]], ['Отмена', c => organizations(c, s, t)]);
}

type Profile = Pick<db.IClientProfile, 'userid' | 'messenger' | 'organization' | 'org_input' | 'org_binding_version' | 'service_org_ref'>;
async function contacts(ctx: Context, s: SettingsSnapshot, t?: ServiceTeam, org?: Organization, page = 0) {
  const list = await db.ClientProfile.find({ messenger: Messenger.TELEGRAM, organization: { $type: 'string', $ne: '' }, org_input: null })
    .sort({ organization: 1, _id: 1 }).skip(page * PAGE).limit(PAGE + 1).lean();
  const opts: Choice[] = await Promise.all(list.slice(0, PAGE).map(async (p): Promise<Choice> => {
    const ticket = await db.Supportee.findOne({ userid: p.userid, messenger: p.messenger, name: { $type: 'string', $ne: '' } }).sort({ ticketId: -1 }).select('name').lean();
    const label = ticket?.name || 'Контакт …' + p.userid.slice(-4);
    return [label + ' · ' + p.organization, c => org ? confirmContact(c, s, p, label, t, org) : destinations(c, s, p, label)];
  }));
  opts.push(...navigation(page, list.length > PAGE, (c, n) => contacts(c, s, t, org, n)));
  await screen(ctx, (org ? '<b>' + e(orgName(org)) + '</b>\n' : '') + (list.length ? 'Выберите контакт Telegram.' : 'Пока нет клиентов с заполненной организацией.'), opts,
    ['⬅️ Назад', c => t ? organizations(c, s, t) : teams(c, s)]);
}

async function destinations(ctx: Context, s: SettingsSnapshot, p: Profile, label: string, page = 0) {
  const all = allOrgs(s);
  const opts: Choice[] = all.slice(page * PAGE, (page + 1) * PAGE).map(x => [orgName(x.org) + ' · ' + x.team.name, c => confirmContact(c, s, p, label, x.team, x.org)]);
  opts.push(...navigation(page, (page + 1) * PAGE < all.length, (c, n) => destinations(c, s, p, label, n)));
  if (p.service_org_ref) opts.push(['Снять привязку', c => confirmContact(c, s, p, label)]);
  await screen(ctx, 'Выберите организацию для контакта «' + e(label) + '».', opts, ['Отмена', c => contacts(c, s)]);
}

async function confirmContact(ctx: Context, s: SettingsSnapshot, p: Profile, label: string, t?: ServiceTeam, org?: Organization) {
  if (!/^[1-9]\d{0,15}$/.test(p.userid)) throw Error('Профиль изменился');
  const current = allOrgs(s).find(x => x.org.id === p.service_org_ref?.id && x.org.instance === p.service_org_ref?.instance);
  const body = '<a href="tg://user?id=' + p.userid + '">' + e(label) + '</a>\nВ профиле: ' + e(p.organization)
    + (current ? '\nТекущая привязка: ' + e(orgName(current.org)) : '')
    + (org && t ? '\nНовая привязка: ' + e(orgName(org)) + ' · ' + e(t.name) : '\nСнять привязку?')
    + '\nПодтвердите после проверки личности и организации клиента. Изменение действует для новых заявок.';
  await screen(ctx, body, [['Подтвердить', async c => {
    if ((await readRoutingSettings(actor(c))).etag !== s.etag) throw Error('settings_stale');
    await bindContact(actor(c), p, org ? { authority: org.authority, instance: org.instance, id: org.id } : null, p.org_binding_version ?? 0);
    await screen(c, 'Привязка для новых заявок сохранена.', [['К контактам', c => contacts(c, s)]]);
  }]], ['Отмена', c => contacts(c, s, t, org)]);
}
