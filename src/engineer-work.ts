import { createHash } from 'crypto';
import * as db from './db';
import * as team from './team';
import * as visibility from './ticket-visibility';
import * as routing from './ticket-routing';
import { closeTicketLifecycle } from './ticket-state';
import { isManualTicket, MANUAL_MESSENGER } from './manual-ticket-guard';
import { serviceTeams } from './service-teams';
import { accessibleClient } from './ticket-client-binding';
import { refreshStaffCard } from './ticket-ui';
import { staffDisplayName } from './staff-names';

export class WorkError extends Error {}
export const conflict = 'Заявка изменилась или недоступна. Обновите доску.';
export function requireWork(ok: unknown, message = conflict): asserts ok {
  if (!ok) throw new WorkError(message);
}
export function validContact(value: string, source: string) {
  if (!value) return true;
  if (value.length > 200 || /[\u0000-\u001f]/.test(value)) return false;
  const phone = /^\+?[\d ()-]+$/.test(value) && /^\d{7,15}$/.test(value.replace(/\D/g, ''));
  const email = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(value);
  return source === 'phone' ? phone : source === 'email' ? email : phone || email || /^@[a-zA-Z]\w{4,31}$/.test(value);
}
export function summary(value: string) {
  const [title, ...lines] = value.trim().split(/\r?\n/);
  const split = title.indexOf(' — ');
  const client = split > 0 && split <= 200 && title.slice(split + 3).trim() ? title.slice(0, split).trim() : '';
  const problem = client ? title.slice(split + 3).trim() : title.trim();
  const detail = lines.join('\n').trim();
  return {
    client,
    problem,
    detail,
    actions: detail || problem,
    description: [problem, detail].filter(Boolean).join('\n'),
  };
}

export async function finishWork(
  actor: string,
  t: db.ISupportee,
  key: string,
  actions: string,
  base: number,
  cause = '',
  check = '',
  options: { notifyUser?: boolean } = {},
) {
  requireWork(
    actions.trim() && actions.length <= 2000 && cause.length <= 1000 && check.length <= 1000,
    'Укажите выполненную работу до 2000 символов. Причина и проверка — до 1000 каждая.',
  );
  const current = await visibility.freshTicket(t);
  requireWork(
    current &&
      +new Date(current.updated_at) === +new Date(t.updated_at) &&
      ['open', 'waiting_user'].includes(current.status) &&
      current.assigned_to &&
      team.canPerformAction(actor, 'reply') &&
      visibility.canViewTicket(actor, current) &&
      team.canManageTicket(actor, current.assigned_to, current.routing?.team_id),
  );
  const saved = await db.saveClaimedResolution({
    mode: 'close',
    ticketId: t.ticketId,
    token: key,
    actor_id: actor,
    base_version: base,
    cause: cause.trim() || 'Не указана',
    actions: actions.trim(),
    check: check.trim(),
  });
  const confirmed = saved?.versions.find((v) => v.intent_token === key);
  requireWork(
    confirmed &&
      confirmed.author_id === actor &&
      confirmed.actions === actions.trim() &&
      confirmed.cause === (cause.trim() || 'Не указана') &&
      confirmed.check === check.trim(),
  );
  const version = confirmed.version;
  requireWork(version && version === saved?.current_version && version === base + 1);
  const result = await closeTicketLifecycle(current, actor, current.assigned_to, {
    notifyUser: options.notifyUser !== false && !isManualTicket(current),
    resolutionVersion: version,
    metadata: { resolution_version: version },
  });
  requireWork(result.outcome === 'closed', 'Состояние изменилось. Проверьте решение и статус заявки.');
  db.recordAnalyticsEventBestEffort('ticket.resolution_saved', t.ticketId, actor, { version, closure: true });
  return result.notificationFailed ? 'Закрыта. Уведомление клиенту не доставлено.' : 'Закрыта. Решение сохранено.';
}

export async function notifyOwner(t: db.ISupportee) {
  if (t.routing) {
    await routing.flushRoutingAudit(t);
    if (t.routing.state === 'common') return 'Достигнут предел передач. Заявка вернулась в очередь.';
    await routing.deliverOffer(t);
    const current = (await db.getTicketById(t.ticketId, null))?.routing;
    if (current?.state === 'common') return 'Заявка возвращена в очередь. Назначение не подтверждено.';
    if (current?.state !== 'offered' || current.offered_to !== t.routing.offered_to)
      return 'Назначение изменилось. Обновите доску.';
    return current.delivery === 'delivered'
      ? 'Предложено инженеру. Ожидается принятие.'
      : 'Предложение записано. Доставка не подтверждена.';
  }
  const owner = t.assigned_to;
  if (!owner || !visibility.canViewTicket(owner, t) || !(await visibility.freshTicket(t)))
    return 'Проверьте назначение.';
  const sent = await visibility.sendToStaffPrivate(owner, 'Вам передана заявка № ' + t.ticketId, {
    disable_notification: false,
    reply_markup: { inline_keyboard: [[{ text: 'Открыть заявку', callback_data: 'tc:open:' + t.ticketId }]] },
  });
  return 'Назначено: ' + staffDisplayName(owner) + (sent ? '' : '. Доставка уведомления не подтверждена.');
}

/** Opt-in default service team for an unowned manual ticket; null keeps the common queue. */
export function manualDefaultRouting() {
  return routing.defaultServiceTeamRouting(MANUAL_MESSENGER);
}
/** A team-queued ticket has no shared group card: audit and notify the team privately, like a team transfer. */
export async function announceTeamQueue(ticket: db.ISupportee): Promise<string | null> {
  const teamId = ticket.routing?.team_id;
  if (!teamId) return null;
  await routing.flushRoutingAudit(ticket);
  await visibility.notifyTicketStaff(ticket, 'В очередь команды поступила заявка № ' + ticket.ticketId, {
    reply_markup: { inline_keyboard: [[{ text: 'Открыть заявку', callback_data: 'tc:open:' + ticket.ticketId }]] },
  });
  return serviceTeams().find(t => t.id === teamId)?.name ?? teamId;
}

export type Intake = {
  text: string;
  mode: 'mine' | 'done' | 'give' | 'new';
  target?: string;
  clientId?: string;
  client?: string;
  contact?: string;
};
export async function quickWork(actor: string, request: string, input: Intake) {
  const { mode, target, clientId, text, contact = '' } = input;
  requireWork(team.canPerformAction(actor, 'reply') && team.canPerformAction(actor, 'take'));
  requireWork(
    ['mine', 'done', 'give', 'new'].includes(mode) && text.trim() && text.length <= 3000,
    'Введите до 3000 символов.',
  );
  const fields = summary(text);
  requireWork(mode !== 'done' || fields.actions.length <= 2000, 'Сократите результат до 2000 символов.');
  requireWork(validContact(contact, 'other'), 'Проверьте телефон, email или @username.');
  const profile = clientId ? await accessibleClient(actor, clientId) : null;
  requireWork(!clientId || profile, 'Клиент недоступен. Выберите заново.');
  if (mode === 'give')
    requireWork(
      target && target !== actor && team.canPerformAction(actor, 'transfer') && team.canPerformAction(target, 'take'),
      'Инженер недоступен.',
    );
  const owner = mode === 'new' ? undefined : mode === 'give' ? target : actor;
  const digest = createHash('sha256')
    .update(JSON.stringify([actor, mode, owner, text, clientId, input.client, contact]))
    .digest('hex');
  const { ticket, created } = await db.createManualTicket(request, {
    createdBy: actor,
    source: 'other',
    client: profile?.organization || input.client || fields.client || (profile ? 'Клиент' : 'Без клиента'),
    contact: contact || null,
    description: text.trim(),
    linkedClientId: clientId || null,
    initialOwner: owner,
    digest,
    routing: owner ? null : manualDefaultRouting(),
  });
  const id = ticket.ticketId;
  if (created && owner)
    db.recordAnalyticsEventBestEffort(mode === 'give' ? 'ticket.transferred' : 'ticket.taken', id, actor, { owner });
  let message = created ? (owner ? 'В работе.' : 'В очереди.') : 'Уже записана. Проверьте текущий статус.';
  if (created && !owner && ticket.routing?.team_id) {
    try {
      message = 'В очереди команды «' + (await announceTeamQueue(ticket)) + '».';
    } catch {
      message = 'В очереди команды. Уведомление команды не подтверждено.';
    }
  }
  if (
    mode === 'done' &&
    ticket.status === 'open' &&
    ticket.assigned_to === actor &&
    !ticket.routing &&
    !ticket.closure_resolution_version
  ) {
    try {
      message = await finishWork(actor, ticket, request, fields.actions, 0);
    } catch {
      message = 'Заявка создана. Закрытие не подтверждено, проверьте карточку.';
    }
  } else if (mode === 'give' && created) {
    try {
      message = await notifyOwner(ticket);
    } catch {
      message = 'Назначение сохранено. Доставка уведомления не подтверждена.';
    }
  }
  await refreshStaffCard(id);
  return { id, message };
}
