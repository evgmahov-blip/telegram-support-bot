import { randomBytes, randomUUID } from 'crypto';
import cache from './cache';
import * as db from './db';
import * as ai from './ai-engineer';
import * as middleware from './middleware';
import { Context } from './interfaces';
import { EngineerStore, EngineerTicket, readEngineerRevision } from './ai-engineer-store';
import { engineerPolicy } from './ai-engineer-bridge';
import { readCatalog, requireCatalogBinding } from './ai-engineer-catalog';
import { engineerReady } from './ai-engineer-readiness';
import { canViewTicket, isCommonTicket } from './ticket-visibility';
import { refreshStaffCard, isStaffPrivate } from './ticket-ui';
import { ticketVersion } from './board-api';
import { telegramAdmissionTag, telegramVersionTag, telegramCanaryRevisionEligible } from './ainok-ticket-gateway';

export interface EngineerDraft {
  token: string; version: number; compose_version: number; mode: 'new' | 'rework';
  step: 'input' | 'binding' | 'preview'; goal: string; options: ai.Binding[]; selected: ai.Binding | null;
  owner: string | null; epoch: number; fingerprint: string; base_request: string | null;
  task_id: string; request_id: string; operation_id: string;
}
const store = new EngineerStore(engineerPolicy);
const escape = (v: unknown) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const actor = (ctx: Context) => String(ctx.from.id);
const thread = (ctx: Context) => ctx.callbackQuery?.message?.message_thread_id ?? ctx.message?.message_thread_id ?? null;
type Button = { text: string; callback_data: string };
async function panel(ctx: Context, text: string, rows: Button[][] = []) {
  await middleware.reply(ctx, text, { parse_mode: 'HTML', message_thread_id: thread(ctx) ?? undefined,
    reply_markup: { inline_keyboard: rows } });
}
function surface(ctx: Context): boolean {
  return Boolean(ctx.session.admin && String(ctx.chat.id) === String(cache.config.staffchat_id)
    && (!cache.config.staffchat_thread_id || thread(ctx) === cache.config.staffchat_thread_id));
}
function access(ctx: Context, ticket: EngineerTicket): void {
  ai.requireEngineer(surface(ctx) && isCommonTicket(ticket as db.ISupportee), 'not_authorized');
  ai.requireEngineer(engineerReady(), 'not_ready');
  ai.requireEngineer(ai.authorized(engineerPolicy(), ticket, actor(ctx)), 'not_authorized');
}
function draftAccess(ctx: Context, ticket: db.ISupportee & EngineerTicket, token: string, version?: number): EngineerDraft {
  access(ctx, ticket);
  const draft = ticket.ai_engineer_draft;
  ai.requireEngineer(draft && draft.token === token && (version === undefined || draft.version === version)
    && ticket.pending_reply_staff_id === actor(ctx) && ticket.pending_reply_kind === 'note'
    && ticket.pending_reply_chat_id === String(ctx.chat.id) && ticket.pending_reply_thread_id === thread(ctx)
    && draft.compose_version === ticket.pending_reply_version
    && +new Date(ticket.pending_reply_expires_at!) > Date.now()
    && draft.owner === (ticket.assigned_to ?? null) && draft.epoch === (ticket.ai_epoch ?? 0)
    && draft.fingerprint === ai.policyFingerprint(engineerPolicy())
    && (draft.base_request === (ticket.ai_engineer?.request_id ?? null)
      || (draft.mode === 'new' && draft.request_id === ticket.ai_engineer?.request_id
        && ticket.ai_engineer.requested_by === actor(ctx))), 'draft_stale');
  return draft;
}
async function saveDraft(ticket: db.ISupportee, draft: EngineerDraft, next: EngineerDraft): Promise<void> {
  const changed = await db.Supportee.findOneAndUpdate({ ticketId: ticket.ticketId,
    assigned_to: ticket.assigned_to ?? null, status: ticket.status,
    $expr: { $eq: [{ $ifNull: ['$ai_epoch', 0] }, draft.epoch] },
    pending_reply_staff_id: ticket.pending_reply_staff_id, pending_reply_kind: 'note',
    pending_reply_version: draft.compose_version, pending_reply_expires_at: { $gt: new Date() },
    'ai_engineer_draft.token': draft.token, 'ai_engineer_draft.version': draft.version,
  }, { $set: { ai_engineer_draft: next } }, { new: true });
  ai.requireEngineer(changed, 'draft_stale');
}
const back = (id: number): Button[] => [{ text: 'К заявке', callback_data: `tc:open:${id}` }];
function cancelButton(id: number, draft: EngineerDraft): Button[] {
  return [{ text: 'Отменить ввод', callback_data: `ae:abort:${id}:${draft.token}:${draft.version}` }];
}
async function showDraft(ctx: Context, id: number, d: EngineerDraft, page = 0): Promise<void> {
  access(ctx, await store.read(id));
  if (d.step === 'input') {
    await panel(ctx, `Задание ИИ · заявка №${id}\n${d.mode === 'rework' ? 'Опишите, что исправить в заключении' : 'Опишите симптомы и вопрос для диагностики'} одним обычным сообщением в этой теме. До 1000 символов. Не включайте пароли и ключи.`, [cancelButton(id, d)]);
    return;
  }
  if (d.step === 'binding') {
    const start = page * 6;
    await panel(ctx, 'Выберите объект из каталога АИНОК. Доступна только проверка сведений о хосте.', [
      ...d.options.slice(start, start + 6).map((b, i) => [{ text: b.display_label,
        callback_data: `ae:bind:${id}:${d.token}:${d.version}:${start + i}` }]),
      [...(page > 0 ? [{ text: '◀', callback_data: `ae:page:${id}:${d.token}:${d.version}:${page - 1}` }] : []),
        ...(start + 6 < d.options.length ? [{ text: '▶', callback_data: `ae:page:${id}:${d.token}:${d.version}:${page + 1}` }] : [])],
      cancelButton(id, d),
    ].filter(r => r.length));
    return;
  }
  await panel(ctx, `<b>${d.mode === 'rework' ? 'Доработка заключения' : 'Передача задания ИИ'}</b> · №${id}\nОбъект: ${escape(d.selected?.display_label)}\nПроверка: сведения о хосте, только чтение.\n\n${escape(d.goal)}\n\nИстория переписки не передаётся. Заключение останется внутри команды. Ответственный оператор сохраняется.`, [
    [{ text: 'Подтвердить задание', callback_data: `ae:confirm:${id}:${d.token}:${d.version}` }], cancelButton(id, d),
  ]);
}
async function begin(ctx: Context, ticket: db.ISupportee & EngineerTicket, mode: 'new' | 'rework'): Promise<void> {
  access(ctx, ticket);
  const chat = String(ctx.chat.id), topic = thread(ctx), who = actor(ctx);
  const collisions = await Promise.all([
    db.findActiveReplyCompose(who, chat, topic), db.findAnyActiveManualDraft(who, chat, topic),
    db.findStaffNameEdit(who, chat, topic), db.findResolutionIntent(who, chat, topic),
  ]);
  ai.requireEngineer(!collisions.some(Boolean), 'compose_exists');
  const catalog = await readCatalog(engineerPolicy().scope);
  ai.requireEngineer(catalog.entries.length, 'catalog_unavailable');
  const job = await store.repair(ticket.ticketId);
  ai.requireEngineer(!job?.projection_pending, 'not_ready');
  if (mode === 'new') ai.requireEngineer(!job || ai.TERMINAL.has(job.state), 'task_exists');
  else ai.requireEngineer(job && ['awaiting_operator', 'handed_off', 'failed'].includes(job.state)
    && !job.continuation && ai.current(job, ticket, engineerPolicy()), 'not_ready');
  if (mode === 'rework') await requireCatalogBinding(engineerPolicy().scope, job!.binding);
  // Canary: this ordinary staff path carries the owner-approved request UUID and binding,
  // only for the admitted actor/ticket/owner/epoch/revision. Store.submit re-checks all of it.
  const policy = engineerPolicy(), admission = ai.canaryWindow(policy, Date.now());
  let options = catalog.entries;
  if (admission) {
    ai.requireEngineer(mode === 'new', 'canary_rework_denied');
    options = options.filter(b => b.binding_id === admission.binding_id && b.binding_version === admission.binding_version
      && b.profile_id === admission.profile_id);
    ai.requireEngineer(options.length === 1 && ai.canaryMatches(policy, { scope: policy.scope, ticket_id: ticket.ticketId,
      request_id: admission.request_id, revision: (job?.revision ?? 0) + 1, expected_owner: ticket.assigned_to ?? null,
      ticket_epoch: ticket.ai_epoch ?? 0, requested_by: who, binding: options[0] }), 'canary_not_admitted');
  }
  const draft: EngineerDraft = { token: randomBytes(8).toString('hex'), version: 1, compose_version: 0,
    mode, step: 'input', goal: '', options, selected: mode === 'rework' ? job!.binding : null,
    owner: ticket.assigned_to ?? null, epoch: ticket.ai_epoch ?? 0, fingerprint: ai.policyFingerprint(policy),
    base_request: job?.request_id ?? null, task_id: job?.task_id ?? randomUUID(),
    request_id: admission ? admission.request_id : randomUUID(), operation_id: randomUUID() };
  access(ctx, await store.read(ticket.ticketId));
  const prompt = await middleware.sendMessage(chat, cache.config.staffchat_type,
    `Задание ИИ · заявка №${ticket.ticketId}. Внутренний ввод для оператора.`, { message_thread_id: topic ?? undefined });
  ai.requireEngineer(prompt, 'prompt_unavailable');
  const bound = await db.setReplyPrompt(ticket.ticketId, who, Number(prompt), new Date(Date.now() + ai.REQUEST_MS), 'note',
    ticket.assigned_to ?? undefined, chat, topic, ctx.callbackQuery.message!.message_id, draft);
  ai.requireEngineer(bound?.ai_engineer_draft, 'draft_stale');
  await showDraft(ctx, ticket.ticketId, bound.ai_engineer_draft);
}
const FAILURE_STATUS: Record<string, string> = {
  request_expired: 'Срок задания истёк',
  facts_stale: 'Данные диагностики устарели',
  attempts_exhausted: 'Попытки исчерпаны',
  model_unavailable: 'Модель недоступна',
  model_output_invalid: 'Ответ модели не принят',
  checks_denied: 'Диагностика отклонена',
  checks_failed: 'Диагностика не удалась',
};
const CALLBACK_HINT: Record<string, string> = {
  compose_exists: 'Сначала завершите или отмените текущий ввод.',
  catalog_unavailable: 'Каталог АИНОК недоступен. Повторите позже.',
  binding_unavailable: 'Каталог АИНОК недоступен. Повторите позже.',
  canary_not_started: 'Окно проверки ещё не открыто.',
  canary_expired: 'Окно проверки завершено.',
  canary_admission_missing: 'Пробный режим не настроен.',
  canary_admission_invalid: 'Неверные параметры пробного режима.',
  canary_policy_mismatch: 'Политика пробного режима не совпадает с конфигурацией.',
  canary_not_admitted: 'Эта заявка не входит в пробный режим.',
  canary_rework_denied: 'Доработка в пробном режиме недоступна.',
  not_ready: 'ИИ-инженер ещё не готов. Повторите через минуту.',
  task_exists: 'Задание уже передано.',
  canary_v2_only: 'В пробном режиме эта заявка передаётся ИИ только кнопкой v2 в личном чате с ботом.',
};
const STALE_ACTION = 'Откройте актуальную карточку и повторите.';
function manualFollowUp(ticket: db.ISupportee, job: ai.EngineerTask): string {
  const policy = engineerPolicy();
  const canRework = !policy.canary && ai.current(job, ticket, policy)
    && ['awaiting_operator', 'handed_off', 'failed'].includes(job.state) && !job.continuation;
  return canRework ? 'можно повторить или продолжить вручную' : 'можно продолжить вручную';
}
export function engineerStatus(ticket: db.ISupportee): string {
  const job = ticket.ai_engineer;
  if (!job) return 'Задание не передано';
  if (!ai.current(job, ticket, engineerPolicy())) return 'Задание устарело';
  if (job.state === 'failed' && job.failure_code) {
    const reason = FAILURE_STATUS[job.failure_code] || 'Диагностика не завершена';
    return `${reason} · ${manualFollowUp(ticket, job)} · редакция ${job.revision}`;
  }
  const labels: Record<ai.EngineerState, string> = { queued: 'В очереди', collecting: 'Диагностика АИНОК',
    summarizing: 'Готовится заключение', awaiting_operator: 'Заключение готово — ждёт оператора',
    handed_off: 'Принято оператором', reworked: 'Возвращено на доработку', failed: 'Диагностика не завершена',
    cancelled: 'Задание отменено', stale: 'Задание устарело' };
  return `${labels[job.state]} · редакция ${job.revision}`;
}
// --- Canary v2 handoff from Telegram: the gateway's own in-process entry (no HTTP route), set by the runtime mount ---
type TelegramHandoff = (telegramId: string, ticketId: number, versionTag: string)
  => Promise<{ status: number; json: Record<string, unknown> }>;
let telegramHandoff: TelegramHandoff | null = null;
export function setTelegramHandoff(fn: TelegramHandoff | null): void { telegramHandoff = fn; }
/**
 * Only with the staff gateway mounted, in a valid canary window, on the admitted ticket: before any AI task (revision 1),
 * or for an explicit revision-2 admission exactly after one expired stale v2 revision 1 (telegramCanaryRevisionEligible).
 */
export function telegramHandoffOffered(ticket: db.ISupportee): boolean {
  const policy = engineerPolicy(), admission = policy.canary?.admission;
  if (!telegramHandoff || !policy.canary || policy.canary.error || !admission || admission.ticket_id !== ticket.ticketId) return false;
  try { ai.canaryWindow(policy, Date.now()); } catch { return false; }
  return telegramCanaryRevisionEligible(ticket, admission, Date.now());
}
/** With the staff gateway mounted, the canary-admitted ticket belongs to the v2 handoff: no v1 start/rework/submit. */
function v2CanaryOwns(ticketId: number): boolean {
  return !!telegramHandoff && engineerPolicy().canary?.admission?.ticket_id === ticketId;
}
/**
 * av:ask:<id> shows the fixed request for confirmation; av:go:<id>:<tag> sends it. Only in the staff member's own
 * private chat with the bot, as the Telegram-verified sender of THIS update. Authority is decided only by the gateway;
 * the panel and the button grant nothing by themselves. The tag binds the ticket version AND the current admission window
 * (request id, issued_at, expires_at).
 */
export async function handleTelegramHandoffCallback(ctx: Context, p: string[]): Promise<boolean> {
  const id = Number(p[2]);
  try {
    ai.requireEngineer(telegramHandoff && isStaffPrivate(ctx) && typeof ctx.from?.id === 'number' && Number.isSafeInteger(ctx.from.id) && ctx.from.id > 0
      && ctx.session?.admin && Number.isSafeInteger(id) && id > 0, 'not_authorized');
    const who = actor(ctx);
    if (p[1] === 'ask' && p.length === 3) {
      const ticket = await db.getTicketById(id, null), admission = engineerPolicy().canary?.admission;
      ai.requireEngineer(ticket && admission && telegramHandoffOffered(ticket) && admission.requested_by === who, 'canary_not_admitted');
      await panel(ctx, `<b>ИИ-черновик (v2, пробный режим)</b> · №${id}\n${admission.revision === 2 ? 'Редакция 2. Подтверждение разрешает один новый вызов модели.\n' : ''}ИИ получит только статус заявки и последнее сообщение клиента `
        + '(без секретов). Результат — внутренний черновик; клиенту ничего не отправляется, ответственный не меняется.',
        [[{ text: 'Подтвердить', callback_data: `av:go:${id}:${telegramVersionTag(ticketVersion(ticket!), admission!)}` }], back(id)]);
    } else if (p[1] === 'go' && p.length === 4 && /^[0-9a-f]{32}$/.test(p[3])) {
      const admission = engineerPolicy().canary?.admission;
      const expected = admission && admission.ticket_id === id && admission.requested_by === who
        && telegramAdmissionTag(admission) === p[3].slice(0, 16) ? admission.request_id : null;
      const r = await telegramHandoff!(who, id, p[3]);
      const e = r.json.ai_engineer, rc = r.json.receipt as Record<string, unknown> | undefined;
      // Concurrent-press recovery: the duplicate saw a pending ledger, and this request's own receipt proves the effect applied.
      const recovered = r.status === 200 && e === undefined && r.json.op === 'ai_handoff' && r.json.ticket_id === id
        && r.json.replayed === true && r.json.recovered === true && !!rc && typeof rc === 'object'
        && rc.kind === 'ai_request' && rc.applied === true && typeof rc.request_id === 'string'
        && rc.request_id === expected;
      const error = String(r.json.error ?? '');
      await panel(ctx, r.status === 200 && e && typeof e === 'object' && typeof (e as { state?: unknown }).state === 'string'
        ? `Задание v2 передано ИИ-инженеру${r.json.replayed ? ' (повтор, без нового задания)' : ''}. Клиенту ничего не отправляется.`
        : recovered
          ? 'Задание v2 уже передано ИИ-инженеру (повторное нажатие, без нового задания). Проверьте статус в карточке заявки. Не повторяйте передачу.'
        : r.status === 200 || error === 'operation_outcome_unknown'
          ? 'Результат передачи неизвестен: задание могло быть уже передано. Проверьте статус заявки в карточке. Не повторяйте передачу.'
        : `Не передано. ${escape(Object.prototype.hasOwnProperty.call(CALLBACK_HINT, error) ? CALLBACK_HINT[error] : `Действие недоступно или устарело. ${STALE_ACTION}`)}`, [back(id)]);
      if (r.status === 200) await refreshStaffCard(id);
    } else throw new ai.EngineerError('unknown_action');
    await ctx.answerCbQuery();
  } catch (error) {
    const code = error instanceof ai.EngineerError ? error.code : '';
    await ctx.answerCbQuery(CALLBACK_HINT[code] || `Действие недоступно или устарело. ${STALE_ACTION}`, true);
  }
  return true;
}
// --- Read-only view of an existing AI result from the private staff card (gateway-authorized, no actions) ---
type ResultView = { revision: number; version: number; state: ai.EngineerState; failure_code: string | null; current: boolean;
  /** The gateway proved a retained, completed result for this reader after the AI was switched off. */
  historical?: boolean;
  conclusion: ai.EngineerTask['conclusion'] };
const RETAINED_MAX = 3000;
/** Escaped text of at most `max` characters, cut on whole code points, never inside an HTML entity. */
function clipEscaped(raw: string, max: number): string {
  if (max < 1) return '';
  const full = escape(raw);
  if (full.length <= max) return full;
  const suffix = '…', room = max - suffix.length;
  let out = '';
  for (const point of raw) {
    const encoded = escape(point);
    if (out.length + encoded.length > room) break;
    out += encoded;
  }
  return out + suffix;
}
/** Retained result: summary and draft always shown (bounded); other sections only while space remains. */
export function retainedResultText(revision: number, c: ai.Conclusion): string {
  let out = `<b>ИИ-черновик · редакция ${revision}</b>\n\n${clipEscaped(c.summary, 900)}`
    + `\n\n<b>Черновик ответа — клиенту не отправлен</b>\n${clipEscaped(c.customer_reply_draft, 1200)}`;
  for (const [title, list] of [['Гипотезы', c.hypotheses], ['Неизвестно', c.unknowns], ['Рекомендации оператору', c.recommended_next_steps]] as const) {
    const block = `<b>${title}</b>\n${clipEscaped(list.join('\n') || 'Нет', 600)}`;
    const notice = '\n\nЧасть разделов скрыта из-за длины.';
    if (out.length + block.length + 2 + notice.length > RETAINED_MAX) {
      if (out.length + notice.length <= RETAINED_MAX) out += notice;
      break;
    }
    out += `\n\n${block}`;
  }
  return out;
}
type TelegramResultView = (telegramId: string, ticketId: number) => Promise<ResultView>;
let telegramResultView: TelegramResultView | null = null;
export function setTelegramResultView(fn: TelegramResultView | null): void { telegramResultView = fn; }
const VIEW_DENIED: Record<number, string> = {
  403: 'просмотр разрешён только оператору, запросившему задание и по-прежнему ответственному за заявку, при действующих правах',
  404: 'сохранённый результат недоступен',
  409: 'данные заявки или условия доступа изменились. Откройте актуальную карточку',
  503: 'центральная проверка прав временно недоступна — повторите позже',
};
/**
 * ae:view from the staff member's own private chat. The caller (ticket-ui) has already required isStaffPrivate and
 * ticket visibility. Text is shown only after the gateway's fresh central read authorization; otherwise only the status.
 * Never writes, never offers handoff/rework/cancel, never treats a stale result as current.
 */
export async function handlePrivateResultView(ctx: Context, p: string[]): Promise<boolean> {
  const id = Number(p[2]);
  try {
    ai.requireEngineer(p[1] === 'view' && p.length === 3 && String(id) === p[2] && Number.isSafeInteger(id) && id > 0 && isStaffPrivate(ctx)
      && ctx.session?.admin && typeof ctx.from?.id === 'number' && Number.isSafeInteger(ctx.from.id) && ctx.from.id > 0, 'not_authorized');
    const ticket = await db.getTicketById(id, null);
    ai.requireEngineer(ticket?.ai_engineer && canViewTicket(actor(ctx), ticket), 'task_missing');
    const status = escape(engineerStatus(ticket!));
    let view: ResultView | null = null, reason = 'проверка прав через центральный доступ сейчас не подключена';
    if (telegramResultView) {
      try { view = await telegramResultView(actor(ctx), id); }
      catch (error) { reason = VIEW_DENIED[(error as { status?: number }).status ?? 0] || VIEW_DENIED[503]; }
    }
    if (!view) {
      await panel(ctx, `<b>Заключение ИИ</b> · №${id}\nСтатус: ${status}.\nТекст здесь не показан: ${escape(reason)}.\n`
        + 'Не запускайте ИИ повторно. Если доступ не восстановился, продолжайте работу по заявке вручную.', [back(id)]);
    } else if (view.historical && view.conclusion) {
      // Two separate facts: the saved result can be read; the AI task itself is no longer active.
      await panel(ctx, `📄 <b>Сохранённый результат ИИ</b> · №${id}\n`
        + 'Черновик сохранён и доступен только для чтения.\n'
        + 'Задание ИИ завершено. Клиенту ничего не отправлено.\n\n'
        + retainedResultText(view.revision, view.conclusion), [back(id)]);
    } else {
      const head = view.current ? '' : '⚠️ <b>Только чтение: задание устарело</b> (права или настройки ИИ изменились после него). '
        + 'Это не актуальное заключение; действия по нему недоступны.\n\n';
      await panel(ctx, head + (view.conclusion ? conclusionText({ ...view, input: { goal: 'Внутреннее заключение', history: '', feedback: '' }, checks: null })
        : `<b>ИИ-инженер · редакция ${view.revision}</b>\nСтатус: ${status}. Заключение не сохранено.`)
        + '\n\nДальше: продолжайте работу по заявке вручную.', [back(id)]);
    }
    await ctx.answerCbQuery();
  } catch {
    await ctx.answerCbQuery(`Действие недоступно или устарело. ${STALE_ACTION}`, true);
  }
  return true;
}
/** In canary mode the start entry is shown only on the admitted ticket inside a valid window when ready. */
export function engineerOffered(ticket: db.ISupportee): boolean {
  if (cache.config.ai_engineer_enabled !== true) return false;
  const policy = engineerPolicy(), canary = policy.canary;
  if (!canary) return true;
  if (canary.error || canary.admission?.ticket_id !== ticket.ticketId) return false;
  const job = ticket.ai_engineer;
  if (job && ai.current(job, ticket, policy)) return true;
  try { ai.canaryWindow(policy, Date.now()); } catch { return false; }
  return engineerReady();
}
export function engineerCanStart(ticket: db.ISupportee): boolean {
  const job = ticket.ai_engineer, policy = engineerPolicy();
  if (job && ai.current(job, ticket, policy)) return !policy.canary && ai.TERMINAL.has(job.state);
  if (policy.canary) {
    try { ai.canaryWindow(policy, Date.now()); } catch { return false; }
    if (!engineerReady()) return false;
  }
  return true;
}
export function conclusionText(job: Pick<ai.EngineerTask, 'revision' | 'state' | 'input' | 'conclusion' | 'checks'>): string {
  const c = job.conclusion;
  const lines = [`<b>ИИ-инженер · редакция ${job.revision}</b>`, `Задание: ${escape(job.input.goal)}`,
    job.input.feedback ? `Доработка: ${escape(job.input.feedback)}` : '',
    c ? escape(c.summary) : 'Заключение пока недоступно. Можно повторить диагностику или продолжить вручную.',
    c ? `<b>Подтверждено</b>\n${c.verified_findings.map(f => `${escape(f.text)} [${escape(f.evidence_refs.join(', '))}]`).join('\n') || 'Нет'}` : '',
    c ? `<b>Гипотезы</b>\n${escape(c.hypotheses.join('\n')) || 'Нет'}` : '',
    c ? `<b>Неизвестно</b>\n${escape(c.unknowns.join('\n')) || 'Нет'}` : '',
    c ? `<b>Рекомендации оператору</b>\n${escape(c.recommended_next_steps.join('\n')) || 'Нет'}` : '',
    c ? `<b>Черновик ответа — клиенту не отправлен</b>\n${escape(c.customer_reply_draft)}` : '',
  ];
  // Paragraph-level truncation preserves valid HTML; full sections remain in the stored revision.
  let output = '';
  for (const line of lines.filter(Boolean)) {
    if (output.length + line.length + 2 > 3600) { output += '\n\nЧасть разделов скрыта из-за длины.'; break; }
    output += `${output ? '\n\n' : ''}${line}`;
  }
  return output;
}
export async function handleEngineerCallback(ctx: Context, p: string[]): Promise<boolean> {
  try {
    ai.requireEngineer(surface(ctx), 'not_authorized');
    const id = Number(p[2]), action = p[1];
    const ticket = await store.read(id) as db.ISupportee & EngineerTicket;
    if (!isCommonTicket(ticket)) {
      await ctx.answerCbQuery('Откройте личную карточку в боте.', true); return true;
    }
    ai.requireEngineer(engineerPolicy().staff.some(s => s.telegram_id === actor(ctx)), 'not_authorized');
    if (action === 'view') {
      const job = ticket.ai_engineer;
      ai.requireEngineer(job, 'task_missing');
      const token = randomBytes(8).toString('hex');
      const canAct = engineerReady() && ai.authorized(engineerPolicy(), ticket, actor(ctx)) && ai.current(job, ticket, engineerPolicy());
      if (canAct) await db.setPendingTicketAction(id, `ae:${job.request_id}`, token, actor(ctx), new Date(Date.now() + ai.REQUEST_MS));
      await panel(ctx, conclusionText(job), [
        ...(canAct && job.state === 'awaiting_operator' ? [[{ text: 'Принять оператору', callback_data: `ae:handoff:${id}:${token}` }]] : []),
        ...(canAct && ['awaiting_operator', 'handed_off', 'failed'].includes(job.state) && !job.continuation
          && !engineerPolicy().canary ? [[{ text: 'Вернуть на доработку', callback_data: `ae:rework:${id}:${token}` }]] : []),
        ...(canAct && !ai.TERMINAL.has(job.state) ? [[{ text: 'Отменить задание', callback_data: `ae:cancel:${id}:${token}` }]] : []),
        [{ text: 'Все разделы заключения', callback_data: `ae:section:${id}:${job.revision}:0` }],
        ...(job.revision > 1 ? [[{ text: 'Предыдущая редакция', callback_data: `ae:section:${id}:${job.revision - 1}:0` }]] : []),
        back(id),
      ]);
    } else if (action === 'section') {
      const revision = Number(p[3]), section = Number(p[4]), current = ticket.ai_engineer;
      ai.requireEngineer(current && Number.isSafeInteger(revision) && revision > 0 && revision <= current.revision, 'invalid_revision');
      const job = revision === current.revision ? current : await readEngineerRevision(current.scope, id, current.task_id, revision);
      ai.requireEngineer(job && Number.isSafeInteger(section) && section >= 0 && section < 9, 'invalid_section');
      const c = job.conclusion;
      const sections = [job.input.goal, job.input.feedback || 'Нет', c?.summary || 'Заключение недоступно',
        c?.verified_findings.map((f: any) => `${f.text} [${f.evidence_refs.join(', ')}]`).join('\n') || 'Нет',
        c?.hypotheses.join('\n') || 'Нет', c?.unknowns.join('\n') || 'Нет',
        c?.recommended_next_steps.join('\n') || 'Нет', c?.customer_reply_draft || 'Нет',
        ai.checksSectionText(job as ai.EngineerTask)];
      const labels = ['Задание', 'Доработка', 'Итог', 'Подтверждено', 'Гипотезы', 'Неизвестно', 'Рекомендации', 'Черновик ответа — не отправлен', 'Технические детали — разрешённые факты'];
      // Each contract section is bounded; escape before splitting to keep entities intact.
      const raw = String(sections[section]);
      const chunks = raw.match(/[\s\S]{1,650}/g) || ['Нет'];
      const page = p[5] === undefined ? 0 : Number(p[5]);
      ai.requireEngineer(Number.isSafeInteger(page) && page >= 0 && page < chunks.length, 'invalid_page');
      await panel(ctx, `<b>Редакция ${revision} · ${labels[section]}</b>\n${escape(chunks[page])}`, [
        [...(page > 0 ? [{ text: '◀ Страница', callback_data: `ae:section:${id}:${revision}:${section}:${page - 1}` }] : []),
          ...(page + 1 < chunks.length ? [{ text: 'Страница ▶', callback_data: `ae:section:${id}:${revision}:${section}:${page + 1}` }] : [])],
        [...(section > 0 ? [{ text: '◀ Раздел', callback_data: `ae:section:${id}:${revision}:${section - 1}` }] : []),
          ...(section < 8 ? [{ text: 'Раздел ▶', callback_data: `ae:section:${id}:${revision}:${section + 1}` }] : [])],
        [...(revision > 1 ? [{ text: '◀ Редакция', callback_data: `ae:section:${id}:${revision - 1}:0` }] : []),
          ...(revision < current.revision ? [{ text: 'Редакция ▶', callback_data: `ae:section:${id}:${revision + 1}:0` }] : [])], back(id),
      ].filter(r => r.length));
    } else if (action === 'start') {
      ai.requireEngineer(!v2CanaryOwns(id), 'canary_v2_only');
      const q = ctx.callbackQuery.message;
      ai.requireEngineer(q && String(q.chat.id) === ticket.staff_card_chat_id && q.message_id === ticket.staff_card_message_id
        && (q.message_thread_id ?? null) === (ticket.staff_card_thread_id ?? null), 'card_stale');
      await begin(ctx, ticket, 'new');
    } else if (['handoff', 'rework', 'cancel'].includes(action)) {
      access(ctx, ticket);
      const job = ticket.ai_engineer; ai.requireEngineer(job, 'task_missing');
      ai.requireEngineer(await db.consumePendingTicketAction(id, `ae:${job.request_id}`, p[3], actor(ctx)), 'action_stale');
      if (action === 'rework') { ai.requireEngineer(!v2CanaryOwns(id), 'canary_v2_only'); await begin(ctx, ticket, 'rework'); }
      else {
        if (action === 'handoff') await store.handoff(id, job.request_id, actor(ctx));
        else await store.cancel(id, job.request_id, actor(ctx));
        await panel(ctx, action === 'handoff' ? 'Заключение принято оператором. Дальнейшие действия выполняются вручную.'
          + (!ticket.assigned_to ? ' У заявки пока нет ответственного: откройте карточку и нажмите «Взять».' : '') : 'Задание отменено.', [back(id)]);
        await refreshStaffCard(id);
      }
    } else {
      if (action === 'abort') {
        const d = ticket.ai_engineer_draft;
        ai.requireEngineer(d && d.token === p[3] && d.version === Number(p[4])
          && d.compose_version === ticket.pending_reply_version && ticket.pending_reply_staff_id === actor(ctx)
          && ticket.pending_reply_chat_id === String(ctx.chat.id) && ticket.pending_reply_thread_id === thread(ctx), 'draft_stale');
        await db.clearReplyPrompt(id, actor(ctx), d.compose_version);
        await panel(ctx, 'Ввод задания отменён.', [back(id)]);
        await ctx.answerCbQuery(); return true;
      }
      ai.requireEngineer(!v2CanaryOwns(id), 'canary_v2_only');
      const d = draftAccess(ctx, ticket, p[3], Number(p[4]));
      if (action === 'page') {
        const page = Number(p[5]); ai.requireEngineer(d.step === 'binding' && Number.isSafeInteger(page)
          && page >= 0 && page * 6 < d.options.length, 'invalid_page');
        await showDraft(ctx, id, d, page);
      } else if (action === 'bind') {
        const index = Number(p[5]); ai.requireEngineer(d.step === 'binding' && Number.isSafeInteger(index) && d.options[index], 'binding_missing');
        const binding = d.options[index]; await requireCatalogBinding(engineerPolicy().scope, binding);
        const next: EngineerDraft = { ...d, selected: binding, step: 'preview', version: d.version + 1 };
        await saveDraft(ticket, d, next); await showDraft(ctx, id, next);
      } else if (action === 'confirm') {
        ai.requireEngineer(d.step === 'preview' && d.selected, 'draft_stale');
        await requireCatalogBinding(engineerPolicy().scope, d.selected);
        const fence = { owner: d.owner, epoch: d.epoch, base_request: d.base_request,
          draft: { token: d.token, version: d.version, compose_version: d.compose_version,
            actor: actor(ctx), chat: String(ctx.chat.id), thread: thread(ctx) } };
        if (d.mode === 'new') await store.submit(id, actor(ctx), d.selected, { goal: d.goal, history: '', feedback: '' },
          { task_id: d.task_id, request_id: d.request_id }, fence);
        else await store.rework(id, d.base_request!, actor(ctx), d.operation_id, d.goal,
          fence);
        await db.clearReplyPrompt(id, actor(ctx), d.compose_version);
        await panel(ctx, 'Задание передано ИИ-инженеру. АИНОК выполнит только проверку на чтение; заключение появится в этой заявке.', [back(id)]);
        await refreshStaffCard(id);
      } else throw new ai.EngineerError('unknown_action');
    }
    await ctx.answerCbQuery();
  } catch (error) {
    const code = error instanceof ai.EngineerError ? error.code : 'temporarily_unavailable';
    const message = CALLBACK_HINT[code]
      || `Действие недоступно или устарело. ${STALE_ACTION}`;
    await ctx.answerCbQuery(message, true);
  }
  return true;
}
/** Intercept before generic note/reply handling. An AI form can never become a customer reply. */
export async function handleEngineerText(ctx: Context): Promise<boolean> {
  if (!surface(ctx) || !db.Supportee || typeof ctx.message?.text !== 'string' || ctx.message.text.startsWith('/')) return false;
  const replied = (ctx.message.reply_to_message as { message_id?: number } | undefined)?.message_id;
  const ticket = await db.Supportee.findOne({ pending_reply_staff_id: actor(ctx), pending_reply_chat_id: String(ctx.chat.id),
    pending_reply_thread_id: thread(ctx), pending_reply_kind: 'note', ai_engineer_draft: { $ne: null },
    ...(replied ? { pending_reply_prompt_id: replied } : {}),
    $expr: { $eq: ['$ai_engineer_draft.compose_version', '$pending_reply_version'] },
  }).lean() as db.ISupportee | null;
  if (!ticket?.ai_engineer_draft) return false;
  if (!isCommonTicket(ticket)) {
    await db.clearReplyPrompt(ticket.ticketId, actor(ctx), ticket.pending_reply_version ?? undefined);
    await panel(ctx, 'Ввод недоступен. Откройте личную карточку в боте.', []);
    return true;
  }
  try {
    const live = await store.read(ticket.ticketId) as db.ISupportee & EngineerTicket;
    const d = draftAccess(ctx, live, ticket.ai_engineer_draft.token);
    ai.requireEngineer(d.step === 'input', 'input_not_expected');
    const goal = ai.text(ai.redactEngineerText(ctx.message.text, [cache.config.bot_token, cache.config.llm_api_key]), 1000);
    const next: EngineerDraft = { ...d, goal, version: d.version + 1, step: d.mode === 'new' ? 'binding' : 'preview' };
    await saveDraft(live, d, next); await showDraft(ctx, ticket.ticketId, next);
  } catch (error) {
    // Retire expired/disabled/invalidated AI compose before returning: otherwise
    // it would intercept every later staff text and block ordinary support.
    if (!(error instanceof ai.EngineerError) || !['invalid_text', 'input_not_expected'].includes(error.code)) {
      await db.clearReplyPrompt(ticket.ticketId, actor(ctx), ticket.pending_reply_version ?? undefined).catch(() => undefined);
    }
    await panel(ctx, 'Текст для задания ИИ не принят. Проверьте права, срок ввода и длину текста; откройте карточку для повтора.', [back(ticket.ticketId)]);
  }
  return true;
}
