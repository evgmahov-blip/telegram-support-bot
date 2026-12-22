import { randomUUID } from 'crypto';
import * as db from './db';
import * as team from './team';
import * as visibility from './ticket-visibility';
import * as ui from './ticket-ui';
import { Context } from './interfaces';
import { createOrganizationModel } from './organization-model';
import { createMongooseOrganizationRepository, type OrganizationReadRepository } from './organization-repository';
import { ORGANIZATION_AUTHORITY, parseOrgRef, validateInstance, type OrgRef } from './organization-domain';

/**
 * Staff correction of ONE ticket's organization binding (organization_ref / organization_owner_version /
 * organization_binding_version). Only registered active organizations of the single registered authority
 * instance can be chosen. Client profile, other tickets, owner, team, visibility and routing stay untouched;
 * the client gets nothing. Audit lives in the same atomic ticket write (like client_link_audit).
 */
const PAGE = 6;
const UUID32 = /^[0-9a-f]{32}$/;
const compact = (id: string) => id.replace(/-/g, '');
const expand = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

/** Established authority for organization bindings (same as profile organization confirmation). */
export const canEditTicketOrganization = (actor: string) => team.canPerformAction(actor, 'manage_team');

interface Directory { instance: string; repository: OrganizationReadRepository; model: ReturnType<typeof createOrganizationModel>; }
/**
 * The registry written by the registration CLI. Exactly one authority instance must be present; anything else
 * (empty, foreign authority, several instances) is ambiguous and fails closed.
 */
export async function organizationDirectory(): Promise<Directory | null> {
  try {
    const model = createOrganizationModel(db.Supportee);
    const [authorities, instances] = await Promise.all([
      model.distinct('org_ref.authority'), model.distinct('org_ref.instance')]);
    if (instances.length !== 1 || authorities.length !== 1 || authorities[0] !== ORGANIZATION_AUTHORITY) return null;
    const instance = validateInstance(instances[0]);
    return { instance, model, repository: createMongooseOrganizationRepository({
      organizationModel: model, ticketModel: db.Supportee, registeredInstance: instance }) };
  } catch { return null; }
}

/** Page of registered active organizations, each re-read through the owner repository (exact OrgRef). */
export async function activeOrganizations(dir: Directory, page: number) {
  const rows = await dir.model.find({ 'org_ref.authority': ORGANIZATION_AUTHORITY, 'org_ref.instance': dir.instance, status: 'active' },
    { _id: 0, org_ref: 1 }).sort({ display_name: 1, 'org_ref.id': 1 }).skip(page * PAGE).limit(PAGE + 1).lean().exec();
  const checked = await Promise.all(rows.map(async (r: any) => {
    try { const org = await dir.repository.getOrganization(parseOrgRef(r.org_ref, dir.instance)); return org?.status === 'active' ? org : null; }
    catch { return null; }
  }));
  return { items: checked.slice(0, PAGE).filter((o): o is NonNullable<typeof o> => o !== null), more: rows.length > PAGE };
}

type Current = { ref: OrgRef | null; name: string | null };
/** The ticket's existing binding must belong to the same authority instance and exist in the registry. */
async function currentOrganization(dir: Directory, t: db.ISupportee): Promise<Current | 'foreign' | 'missing'> {
  if (t.organization_ref == null) return { ref: null, name: null };
  let ref: OrgRef;
  try { ref = parseOrgRef(t.organization_ref, dir.instance); } catch { return 'foreign'; }
  try { const org = await dir.repository.getOrganization(ref); return org ? { ref, name: org.display_name } : 'missing'; }
  catch { return 'missing'; }
}

export type ChangeResult = { ok: true; ticket: db.ISupportee; before: string | null; after: string }
  | { ok: false; reason: 'forbidden' | 'unavailable' | 'stale' | 'registry' | 'foreign' | 'current_missing'
      | 'target_unavailable' | 'unchanged' | 'concurrent' };

/**
 * Re-verifies authority, ticket version, registry instance, existing and target organizations, then writes with a
 * CAS on every binding field, owner, status and ai_epoch. A stale or replayed callback cannot match.
 */
export async function changeTicketOrganization(actor: string, ticketId: number, version: number, targetId: string, now = new Date()): Promise<ChangeResult> {
  if (!canEditTicketOrganization(actor)) return { ok: false, reason: 'forbidden' };
  const t = Number.isSafeInteger(ticketId) && ticketId > 0 ? await db.getTicketById(ticketId, null) : null;
  if (!t || !visibility.canViewTicket(actor, t)) return { ok: false, reason: 'unavailable' };
  if (!Number.isSafeInteger(version) || +new Date(t.updated_at) !== version) return { ok: false, reason: 'stale' };
  const dir = await organizationDirectory();
  if (!dir) return { ok: false, reason: 'registry' };
  const current = await currentOrganization(dir, t);
  if (current === 'foreign') return { ok: false, reason: 'foreign' };
  if (current === 'missing') return { ok: false, reason: 'current_missing' };
  let targetRef: OrgRef;
  try { targetRef = parseOrgRef({ authority: ORGANIZATION_AUTHORITY, instance: dir.instance, id: targetId }, dir.instance); }
  catch { return { ok: false, reason: 'target_unavailable' }; }
  if (current.ref?.id === targetRef.id) return { ok: false, reason: 'unchanged' };
  const readTarget = async () => { try { return await dir.repository.getOrganization(targetRef); } catch { return null; } };
  const target = await readTarget();
  if (!target || target.status !== 'active' || !Number.isSafeInteger(target.owner_version) || target.owner_version < 1) {
    return { ok: false, reason: 'target_unavailable' };
  }
  if (!canEditTicketOrganization(actor)) return { ok: false, reason: 'forbidden' };
  const oldBinding = t.organization_binding_version ?? null;
  const nextBinding = (typeof oldBinding === 'number' && Number.isSafeInteger(oldBinding) && oldBinding > 0 ? oldBinding : 0) + 1;
  const ref = { authority: ORGANIZATION_AUTHORITY, instance: dir.instance, id: target.org_ref.id };
  const refFilter = current.ref ? { 'organization_ref.authority': current.ref.authority,
    'organization_ref.instance': current.ref.instance, 'organization_ref.id': current.ref.id } : { organization_ref: null };
  const audit = { event_id: randomUUID(), action: current.ref ? 'changed' : 'added', actor, at: now,
    before: current.ref ? { org_ref: current.ref, name: current.name, owner_version: t.organization_owner_version ?? null, binding_version: oldBinding } : null,
    after: { org_ref: ref, name: target.display_name, owner_version: target.owner_version, binding_version: nextBinding } };
  const changed = await db.Supportee.findOneAndUpdate({
    ticketId, updated_at: t.updated_at, status: t.status, assigned_to: t.assigned_to ?? null, ...refFilter,
    organization_owner_version: t.organization_owner_version ?? null, organization_binding_version: oldBinding,
    $expr: { $eq: [{ $ifNull: ['$ai_epoch', 0] }, t.ai_epoch ?? 0] },
  }, {
    $set: { organization_ref: ref, organization_owner_version: target.owner_version, organization_binding_version: nextBinding },
    // In-flight AI tasks and drafts were admitted for the old organization: the epoch fence retires them.
    $inc: { ai_epoch: 1 },
    $push: { organization_audit: audit },
  }, { new: true }) as db.ISupportee | null;
  if (!changed) return { ok: false, reason: 'concurrent' };
  // The registry is a separate document: re-check after the write and undo on a concurrent archive/version bump.
  const again = await readTarget();
  if (!again || again.status !== 'active' || again.owner_version !== target.owner_version) {
    await db.Supportee.updateOne({ ticketId, 'organization_ref.id': ref.id, organization_binding_version: nextBinding,
      organization_owner_version: target.owner_version }, {
      $set: { organization_ref: current.ref, organization_owner_version: t.organization_owner_version ?? null,
        organization_binding_version: nextBinding + 1 },
      $push: { organization_audit: { event_id: randomUUID(), action: 'reverted', actor, at: new Date(),
        before: audit.after, after: audit.before } },
    });
    return { ok: false, reason: 'concurrent' };
  }
  return { ok: true, ticket: changed, before: current.name, after: target.display_name };
}

const REASONS: Record<string, string> = {
  forbidden: 'Изменять организацию заявки может только администратор.',
  unavailable: 'Заявка недоступна.',
  stale: 'Кнопка устарела: заявка изменилась. Откройте организацию заявки заново.',
  registry: 'Реестр организаций недоступен или неоднозначен. Изменение невозможно.',
  foreign: 'Текущая организация заявки относится к другому источнику. Изменение здесь недоступно.',
  current_missing: 'Текущая организация заявки не найдена в реестре. Обратитесь к владельцу реестра.',
  target_unavailable: 'Организация недоступна: не зарегистрирована или не активна.',
  unchanged: 'Эта организация уже указана в заявке.',
  concurrent: 'Заявка или организация изменились одновременно. Ничего не изменено, откройте заново.',
};
const back = (id: number): ui.Button[] => [{ text: '⬅️ К заявке', callback_data: `tc:open:${id}` }, ui.STAFF_HOME];

/** cl:ov:<id> | cl:ol:<id>:<page> | cl:op:<id>:<ver>:<uuid32> | cl:oo:<id>:<ver>:<uuid32>; private staff chat only. */
export async function handleCallback(ctx: Context, p: string[], t: db.ISupportee): Promise<boolean> {
  const actor = String(ctx.from.id), id = t.ticketId;
  const fail = async (reason: string) => { await ctx.answerCbQuery(REASONS[reason] || REASONS.stale, true); return true; };
  if (p[1] !== 'ov' && !canEditTicketOrganization(actor)) return fail('forbidden');
  const dir = await organizationDirectory();
  const current = dir ? await currentOrganization(dir, t) : null;
  if (p[1] === 'ov') {
    const label = !dir ? 'реестр недоступен' : current === 'foreign' ? 'другой источник' : current === 'missing' ? 'не найдена в реестре'
      : current?.name ? `«${ui.e(current.name)}»` : 'не указана';
    const editable = canEditTicketOrganization(actor) && dir && current && typeof current === 'object';
    await ui.answer(ctx, `<b>Организация заявки #${id}</b>\nТекущая: ${label}`
      + (t.declared_organization ? `\nСо слов клиента: ${ui.e(t.declared_organization)} (не подтверждено)` : '')
      + '\n\nМеняется только эта заявка: профиль клиента, другие заявки, исполнитель, команда и видимость не меняются. Клиенту ничего не отправляется.'
      + (editable ? '' : '\nИзменять может только администратор.'), [
      ...(editable ? [[{ text: current.ref ? '✏️ Изменить организацию' : '➕ Указать организацию', callback_data: `cl:ol:${id}:0` }]] : []),
      back(id)]);
    await ctx.answerCbQuery(); return true;
  }
  if (!dir) return fail('registry');
  if (current === 'foreign' || current === 'missing') return fail(current === 'foreign' ? 'foreign' : 'current_missing');
  const version = +new Date(t.updated_at);
  if (p[1] === 'ol') {
    const page = Number(p[3]);
    if (!Number.isSafeInteger(page) || page < 0 || page > 100000) return fail('stale');
    const { items, more } = await activeOrganizations(dir, page);
    const rows: ui.Button[][] = items.filter(o => o.org_ref.id !== current?.ref?.id).map(o =>
      [{ text: String(o.display_name).slice(0, 70), callback_data: `cl:op:${id}:${version}:${compact(o.org_ref.id)}` }]);
    const nav = [...(page ? [{ text: '◀️', callback_data: `cl:ol:${id}:${page - 1}` }] : []),
      ...(more ? [{ text: '▶️', callback_data: `cl:ol:${id}:${page + 1}` }] : [])];
    await ui.answer(ctx, rows.length ? `<b>Организация заявки #${id}</b>\nВыберите зарегистрированную активную организацию.`
      : 'Нет других зарегистрированных активных организаций.', [...rows, ...(nav.length ? [nav] : []), back(id)]);
    await ctx.answerCbQuery(); return true;
  }
  if (!['op', 'oo'].includes(p[1]) || Number(p[3]) !== version || !UUID32.test(p[4] || '')) return fail('stale');
  if (p[1] === 'op') {
    const ref = { authority: ORGANIZATION_AUTHORITY, instance: dir.instance, id: expand(p[4]) };
    let target = null;
    try { target = await dir.repository.getOrganization(parseOrgRef(ref, dir.instance)); } catch { target = null; }
    if (!target || target.status !== 'active') return fail('target_unavailable');
    if (current?.ref?.id === target.org_ref.id) return fail('unchanged');
    await ui.answer(ctx, `<b>Заявка #${id}</b>\nОрганизация: ${current?.name ? `«${ui.e(current.name)}»` : 'не указана'} → «${ui.e(target.display_name)}»\n`
      + 'Подтвердите после проверки принадлежности. Клиенту ничего не отправляется; ответственный не назначается. Начатые ИИ-задачи по заявке станут устаревшими.',
    [[{ text: '✅ Подтвердить', callback_data: `cl:oo:${id}:${version}:${p[4]}` }],
      [{ text: '⬅️ К списку', callback_data: `cl:ol:${id}:0` }], back(id)]);
    await ctx.answerCbQuery(); return true;
  }
  const result = await changeTicketOrganization(actor, id, version, expand(p[4]));
  if (!result.ok) return fail(result.reason);
  await ui.refreshStaffCard(id);
  await ui.answer(ctx, `Организация заявки #${id}: ${result.before ? `«${ui.e(result.before)}» → ` : ''}«${ui.e(result.after)}».\nЗаписано во внутреннюю историю. Клиенту ничего не отправлено.`, [back(id)]);
  await ctx.answerCbQuery('Сохранено.'); return true;
}
