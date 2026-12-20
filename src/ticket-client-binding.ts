import * as db from './db';
import * as team from './team';
import * as visibility from './ticket-visibility';
import * as ui from './ticket-ui';
import { Context } from './interfaces';
import { isManualTicket } from './manual-ticket-guard';
import * as ticketOrganization from './ticket-organization';

const validId = (id: string) => /^[a-f0-9]{24}$/i.test(id || '');
/** A profile is discoverable only through tickets the actor can currently read. */
export async function accessibleClient(actor: string, id: string): Promise<db.IClientProfile | null> {
  if (!team.getStaffRole(actor) || !validId(id)) return null;
  const profile = await db.ClientProfile.findById(id);
  if (!profile) return null;
  const tickets = await db.Supportee.find({ userid: profile.userid, messenger: profile.messenger });
  return tickets.some(t => visibility.canViewTicket(actor, t)) && team.getStaffRole(actor) ? profile : null;
}

/** Page distinct visible clients, not the global directory. Recheck access after the join. */
export async function clientChoices(actor: string, page: number, query = '') {
  if (!team.getStaffRole(actor) || !Number.isSafeInteger(page) || page < 0 || page > 100000) return [];
  const scope = visibility.listScope(actor, false);
  const search = query.trim().slice(0, 80).replace(/[.*+?^{}()|[\]\\]/g, '\\$&');
  const candidates = await db.Supportee.aggregate([
    { $match: { $or: [db.staffTicketFilter('active', actor, scope), db.staffTicketFilter('closed', actor, scope)] } },
    { $group: { _id: { userid: '$userid', messenger: '$messenger' }, recent: { $max: '$updated_at' } } },
    { $lookup: { from: db.ClientProfile.collection.name, localField: '_id.userid', foreignField: 'userid', as: 'p' } },
    { $unwind: '$p' }, { $match: { $expr: { $eq: ['$p.messenger','$_id.messenger'] },
      ...(search ? { 'p.organization': { $regex: search, $options: 'i' } } : {}) } },
    { $sort: { recent: -1, 'p._id': 1 } }, { $skip: page * 6 }, { $limit: 7 }, { $project: { id: '$p._id' } },
  ]);
  const checked = await Promise.all(candidates.map(x => accessibleClient(actor, String(x.id))));
  return checked.filter((p): p is db.IClientProfile => !!p);
}

export async function showClients(ctx: Context, actor: string, page: number,
  select: (id: string) => string, navigate: (page: number) => string, extra: ui.Button[][] = [],
  include: (id: string) => boolean = () => true) {
  if (!ui.isStaffPrivate(ctx) || !Number.isSafeInteger(page) || page < 0 || page > 100000) return;
  const profiles = await clientChoices(actor, page);
  const rows: ui.Button[][] = [];
  for (const profile of profiles.slice(0, 6)) {
    if (!include(String(profile._id))) continue;
    rows.push([{
      text: String(profile.organization || 'Клиент').slice(0, 70) + ' · ' + profile.messenger + ':' + profile.userid,
      callback_data: select(String(profile._id)),
    }]);
  }
  rows.push([
    ...(page ? [{ text: '◀️', callback_data: navigate(page - 1) }] : []),
    ...(profiles.length > 6 ? [{ text: '▶️', callback_data: navigate(page + 1) }] : []),
  ]);
  rows.push(...extra);
  if (!extra.length) rows.push([ui.STAFF_HOME]);
  if (!team.getStaffRole(actor)) return;
  const hint = extra.length
    ? 'Можно отправить название текстом без привязки профиля или нажать «Без клиента».'
    : 'Привязать можно профиль из доступных вам заявок.';
  await ui.answer(ctx, (profiles.length ? '<b>Выберите клиента</b>\nНажмите на профиль и подтвердите выбор.'
    : 'Нет доступных профилей.') + '\n' + hint, rows.filter(r => r.length));
}

const TICKET_ORG_ACTIONS = ['ov', 'ol', 'op', 'oo'];
function canBind(actor: string, t: db.ISupportee) {
  return visibility.canViewTicket(actor, t) && team.canPerformAction(actor, 'reply')
    && (team.canManageTicket(actor, t.assigned_to, t.routing?.team_id) || (!t.assigned_to && t.created_by === actor && isManualTicket(t)));
}
export async function handleCallback(ctx: Context, p: string[]): Promise<boolean> {
  const actor = String(ctx.from.id), id = Number(p[2]);
  const privateSurface = ui.isStaffPrivate(ctx);
  if (!privateSurface && !ui.staffSurface(ctx)) {
    await ctx.answerCbQuery('Недоступно вне рабочей группы/темы.', true); return true;
  }
  const t = Number.isSafeInteger(id) && id > 0 ? await db.getTicketById(id, null) : null;
  if (!t || !visibility.canViewTicket(actor, t)) {
    await ctx.answerCbQuery('Заявка недоступна.', true); return true;
  }
  const ticketOrg = TICKET_ORG_ACTIONS.includes(p[1]);
  if (!privateSurface) {
    const sent = await visibility.sendToStaffPrivate(actor, 'Продолжить работу со связью заявки № ' + id + ' в личном чате.', {
      reply_markup: { inline_keyboard: [[{ text: 'Открыть заявку', callback_data: `tc:open:${id}` },
        ticketOrg ? { text: 'Организация заявки', callback_data: `cl:ov:${id}` }
          : p[1] === 'org' ? { text: 'Проверка организации профиля', callback_data: `cl:org:${id}` }
            : { text: 'Клиент заявки', callback_data: `cl:cv:${id}` }]] },
    });
    await ctx.answerCbQuery(sent ? 'Продолжите в личном чате с ботом.' : visibility.PRIVATE_UNAVAILABLE, true);
    return true;
  }
  // Ticket organization binding: its own authority (manage_team) and CAS, independent of the client link.
  if (ticketOrg) return ticketOrganization.handleCallback(ctx, p, t);
  if (p[1] === 'org') {
    await ui.answer(ctx, 'Связь заявки с клиентом не подтверждает принадлежность профиля организации. Проверку доверенного контакта и подтверждение выполняет администратор.',
      [...(team.canPerformAction(actor, 'manage_team') ? [[{ text: 'Проверка профилей организаций', callback_data: 'cfg:bindings' }]] : []), [ui.STAFF_HOME]]);
    await ctx.answerCbQuery(); return true;
  }
  const version = +new Date(t.updated_at);
  const current = t.linked_client_id || null;
  if (p[1] === 'cv') {
    const editable = canBind(actor, t);
    await ui.answer(ctx, `<b>Клиент заявки № ${id}</b>\nТекущая связь: ${current ? await clientLabel(actor, current) : 'без клиента'}\n\n`
      + 'Меняется только связь этой заявки: профиль клиента, канал доставки, другие заявки и организация не меняются. Клиенту ничего не отправляется.'
      + (editable ? '' : '\nИзменять связь может ответственный за заявку или руководитель.'), [
      ...(editable ? [[{ text: current ? '🔁 Заменить клиента' : '➕ Привязать клиента', callback_data: `cl:list:${id}:0` }]] : []),
      ...(editable && current ? [[{ text: '✖️ Отвязать клиента', callback_data: `cl:rm:${id}:${version}` }]] : []),
      [{ text: '⬅️ К заявке', callback_data: `tc:open:${id}` }, ui.STAFF_HOME]]);
    await ctx.answerCbQuery(); return true;
  }
  if (!canBind(actor, t)) {
    await ctx.answerCbQuery('Нет прав на изменение связи с клиентом.', true); return true;
  }
  if (p[1] === 'list') {
    await showClients(ctx, actor, Number(p[3]), cid => `cl:pick:${id}:${version}:${cid}`, page => `cl:list:${id}:${page}`,
      [], cid => cid !== current);
    await ctx.answerCbQuery(); return true;
  }
  if (!['pick', 'ok', 'rm', 'rmok'].includes(p[1]) || Number(p[3]) !== version) {
    await ctx.answerCbQuery('Кнопка устарела. Обновите карточку.', true); return true;
  }
  const removing = p[1] === 'rm' || p[1] === 'rmok';
  if (removing && !current) { await ctx.answerCbQuery('Клиент уже не привязан.', true); return true; }
  const target: string | null = removing ? null : String(p[4] || '');
  if (target !== null) {
    const profile = await accessibleClient(actor, target);
    if (!profile) { await ctx.answerCbQuery('Клиент недоступен.', true); return true; }
    if (target === current) { await ctx.answerCbQuery('Этот клиент уже привязан к заявке.', true); return true; }
  }
  if (p[1] === 'pick' || p[1] === 'rm') {
    const before = current ? await clientLabel(actor, current) : 'без клиента';
    const after = target ? await clientLabel(actor, target) : 'без клиента';
    await ui.answer(ctx, `<b>Заявка № ${id}</b>\nКлиент: ${before} → ${after}\n`
      + 'Сообщение клиенту не отправляется. Организация не подтверждается и не меняется. Номер и история сохраняются.',
    [[{ text: removing ? '✅ Подтвердить отвязку' : '✅ Подтвердить связь', callback_data: removing ? `cl:rmok:${id}:${version}` : `cl:ok:${id}:${version}:${target}` }],
      ...(removing ? [] : [[{ text: '⬅️ К списку клиентов', callback_data: `cl:list:${id}:0` }]]),
      [{ text: '⬅️ К заявке', callback_data: `tc:open:${id}` }, ui.STAFF_HOME]]);
    await ctx.answerCbQuery(); return true;
  }
  const result = await changeTicketClient(actor, id, version, target);
  if (!result.ok) { await ctx.answerCbQuery(CHANGE_REASONS[result.reason], true); return true; }
  await ui.refreshStaffCard(id);
  await ui.answer(ctx, (target ? (current ? 'Клиент заявки заменён.' : 'Клиент привязан.') : 'Клиент отвязан от заявки.')
    + ' Номер и история сохранены. Клиенту ничего не отправлено.',
  [[{ text: 'Открыть заявку', callback_data: `tc:open:${id}` }, ui.STAFF_HOME]]);
  await ctx.answerCbQuery(); return true;
}

/** Profile label for a viewer who may read it; otherwise only the opaque id (no directory disclosure). */
async function clientLabel(actor: string, cid: string): Promise<string> {
  const profile = await accessibleClient(actor, cid);
  return profile ? `${ui.e(profile.organization || 'Клиент')} · ${ui.e(profile.messenger)}:${ui.e(profile.userid)}`
    : `профиль ${ui.e(cid)} (нет доступа к профилю)`;
}

const CHANGE_REASONS = {
  forbidden: 'Права изменились.', target: 'Клиент недоступен.', stale: 'Кнопка устарела. Обновите карточку.',
  unchanged: 'Связь уже такая.', concurrent: 'Заявка изменилась. Обновите карточку.',
} as const;
export type ClientChange = { ok: true; ticket: db.ISupportee; from: string | null; to: string | null }
  | { ok: false; reason: keyof typeof CHANGE_REASONS };
/**
 * Add, replace or remove the link of ONE ticket to a client profile (target null = remove). Re-reads the ticket,
 * rechecks rights and target scope, then writes link and audit in one CAS on version, current link, owner and
 * visibility. Profiles, delivery channel (userid/messenger), organization, routing and other tickets stay intact.
 */
export async function changeTicketClient(actor: string, ticketId: number, version: number, target: string | null): Promise<ClientChange> {
  const t = Number.isSafeInteger(ticketId) && ticketId > 0 ? await db.getTicketById(ticketId, null) : null;
  if (!t || !canBind(actor, t)) return { ok: false, reason: 'forbidden' };
  if (!Number.isSafeInteger(version) || +new Date(t.updated_at) !== version) return { ok: false, reason: 'stale' };
  if (target !== null && !await accessibleClient(actor, target)) return { ok: false, reason: 'target' };
  const from = t.linked_client_id || null;
  if (from === target) return { ok: false, reason: 'unchanged' };
  const action = !from ? 'linked' : target ? 'changed' : 'unlinked';
  const changed = await db.Supportee.findOneAndUpdate({
    ticketId, updated_at: t.updated_at,
    // Mongo null equality matches both explicit null and a missing legacy field.
    linked_client_id: from, assigned_to: t.assigned_to ?? null,
    // Mongoose hydrates the absent legacy field as false; match its stored form too.
    common_visible: t.common_visible === true ? true : { $ne: true },
  }, { $set: { linked_client_id: target }, $push: {
    client_link_audit: { actor, at: new Date(), action, from, to: target },
  } }, { new: true }) as db.ISupportee | null;
  return changed ? { ok: true, ticket: changed, from, to: target } : { ok: false, reason: 'concurrent' };
}
