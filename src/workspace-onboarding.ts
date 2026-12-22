import { randomBytes } from 'crypto';

/**
 * «Подключить кабинет АИНОК2»: a registered staff member, in their own private chat with the bot, proves a work email
 * with a one-time code sent by the Workspace mail account; Workspace then links that address to the Workspace
 * principal of the same Telegram user (AINOK spikes/runtime/staff_onboarding.py over the private support channel).
 *
 * This module holds no authority. The trusted private binding (organization-private.cjs) supplies the client; the
 * glue supplies the Telegram-verified sender and the bot's own staff check, which is repeated on every step. The bot
 * never sees or stores the code beyond forwarding the staff member's message once, never logs the address or the
 * code, and never grants rights: Workspace links an identity only. Rights and MSI access stay with the operator.
 */
export const ONBOARDING_INTERFACE = 'ainok2.staff_onboarding.v1';
export type OnboardingAnswer = { status: number; state?: unknown; error?: unknown; [k: string]: unknown };
export interface OnboardingClient {
  readonly interface_version: typeof ONBOARDING_INTERFACE;
  readonly org_id: string;
  readonly workspace_url: string;
  status(subject: string): Promise<OnboardingAnswer>;
  request(subject: string, email: string, flow: string): Promise<OnboardingAnswer>;
  verify(subject: string, challenge: string, flow: string, code: string): Promise<OnboardingAnswer>;
  revoke(subject: string, reason: 'self' | 'staff_removed'): Promise<OnboardingAnswer>;
}
export type Button = { text: string; callback_data?: string; url?: string };
/** Telegram glue for one update. eligible() re-checks private chat + active staff registry on every call. */
export interface Surface {
  readonly actor: string;
  eligible(): boolean;
  show(text: string, rows: Button[][]): Promise<void>;
  ack(text?: string, alert?: boolean): Promise<void>;
  /** Best effort: remove the staff member's message that carried the address or code. */
  forgetInput(): Promise<void>;
  home: Button;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EMAIL = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const KEYS = ['interface_version', 'org_id', 'request', 'revoke', 'status', 'verify', 'workspace_url'].join(',');
const INTENT_MS = 15 * 60 * 1000;
const MAX_INTENTS = 200;

/** Absent: feature off. Present: exactly the current shape, copied and frozen; anything else throws (closed). */
export function parseOnboardingClient(value: unknown): Readonly<OnboardingClient> | null {
  if (value === undefined || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v !== 'object' || Object.keys(v).sort().join(',') !== KEYS || v.interface_version !== ONBOARDING_INTERFACE
    || typeof v.org_id !== 'string' || !UUID.test(v.org_id) || typeof v.workspace_url !== 'string'
    || !['status', 'request', 'verify', 'revoke'].every((k) => typeof v[k] === 'function')) {
    throw new Error('invalid staff onboarding binding');
  }
  let url: URL;
  try { url = new URL(v.workspace_url); } catch { throw new Error('invalid staff onboarding binding'); }
  if (url.protocol !== 'https:' || url.href !== v.workspace_url || url.search || url.hash || url.username || url.password) {
    throw new Error('invalid staff onboarding binding');
  }
  const c = v as unknown as OnboardingClient;
  return Object.freeze({ interface_version: ONBOARDING_INTERFACE, org_id: c.org_id, workspace_url: c.workspace_url,
    status: c.status.bind(c), request: c.request.bind(c), verify: c.verify.bind(c), revoke: c.revoke.bind(c) });
}

let client: Readonly<OnboardingClient> | null = null;
export function setOnboardingClient(c: Readonly<OnboardingClient> | null): void { client = c; intents.clear(); }
export function onboardingOffered(): boolean { return client !== null; }

type Intent = { stage: 'email' | 'code' | 'off'; token: string; flow?: string; challenge?: string; email?: string; hint?: string;
  until: number; org: string };
const intents = new Map<string, Intent>();
const token = () => randomBytes(8).toString('hex');
const flowSecret = () => randomBytes(32).toString('base64url');
const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const e = (s: string) => s.replace(/[&<>"]/g, (c) => ESCAPES[c]);
export function canonicalEmail(text: string): string | null {
  const email = text.trim().toLowerCase();
  return email.length <= 254 && EMAIL.test(email) ? email : null;
}
export function cancelOnboarding(actor: string): void { intents.delete(actor); }
/** Cheap pre-check for the text router: an unexpired address/code step exists for this actor. */
export function awaitingInput(actor: string): boolean { const i = current(actor); return !!i && i.stage !== 'off'; }

function current(actor: string): Intent | null {
  const i = intents.get(actor);
  if (!i) return null;
  if (i.until < Date.now() || !client || i.org !== client.org_id) { intents.delete(actor); return null; }
  return i;
}
function arm(actor: string, stage: Intent['stage'], extra: Partial<Intent> = {}): Intent {
  for (const [k, v] of intents) if (v.until < Date.now()) intents.delete(k);
  if (!intents.has(actor) && intents.size >= MAX_INTENTS) throw new Error('onboarding_busy');
  const i: Intent = { stage, token: token(), until: Date.now() + INTENT_MS, org: client!.org_id, ...extra };
  intents.set(actor, i);
  return i;
}

/** The exact organization of this binding on every answer (the binding module checks it too). */
function sameOrg(r: OnboardingAnswer): boolean {
  const o = r.org_ref as Record<string, unknown> | undefined;
  return r.status === 200 && !!client && !!o && o.id === client.org_id && o.authority === 'support-bot';
}
function cabinet(r: OnboardingAnswer): Button[] {
  return client && r.workspace_url === client.workspace_url ? [{ text: 'Открыть кабинет АИНОК2', url: client.workspace_url }] : [];
}
const hint = (r: OnboardingAnswer) => typeof r.email_hint === 'string' ? ` (${e(r.email_hint)})` : '';
const UNAVAILABLE = 'Сервис подключения сейчас недоступен. Ничего не изменено, повторите позже.';
const LOGIN = 'Вход: откройте кабинет, укажите эту почту и код из письма. Права в кабинете выдаёт администратор; '
  + 'подключение само по себе доступа к данным клиентов и MSI не даёт.';

async function call<T>(s: Surface, fn: () => Promise<T>): Promise<T | null> {
  try { return await fn(); } catch { await s.show(UNAVAILABLE, [[s.home]]); return null; }
}

async function showStatus(s: Surface, r: OnboardingAnswer): Promise<boolean> {
  const state = r.state;
  if (state === 'connected') {
    intents.delete(s.actor);
    const open = cabinet(r);
    await s.show(`<b>Кабинет АИНОК2 подключён</b>${hint(r)}\n${LOGIN}`,
      [...(open.length ? [open] : []), [{ text: 'Отключить кабинет', callback_data: 'wo:off' }], [s.home]]);
    return true;
  }
  if (state === 'conflict') {
    intents.delete(s.actor);
    await s.show(`Подключение остановлено: у вашей учётной записи АИНОК2 уже есть другая привязка${hint(r)}. `
      + 'Ничего не изменено. Обратитесь к администратору.', [[s.home]]);
    return true;
  }
  if (state === 'operator_required') {
    intents.delete(s.actor);
    await s.show('Эту учётную запись подключает администратор Workspace штатной процедурой. Ничего не изменено.', [[s.home]]);
    return true;
  }
  return false;
}

function codeScreen(s: Surface, i: Intent, note = ''): Promise<void> {
  return s.show(`${note}Код отправлен на ${e(i.hint || 'указанную почту')}, если адрес подходит для подключения. `
    + 'Отправьте 6 цифр из письма сообщением в этот чат. Код действует 5 минут, 5 попыток.', [
    [{ text: 'Отправить код повторно', callback_data: `wo:resend:${i.token}` }],
    [{ text: 'Другая почта', callback_data: `wo:email:${i.token}` }, { text: 'Отмена', callback_data: `wo:cancel:${i.token}` }],
    [s.home],
  ]);
}

async function sendCode(s: Surface, email: string, note = ''): Promise<void> {
  const flow = flowSecret();
  const r = await call(s, () => client!.request(s.actor, email, flow));
  if (!r) return;
  if (r.status === 403) { intents.delete(s.actor); await s.show('Организация привязки не совпадает. Ничего не изменено.', [[s.home]]); return; }
  if (!sameOrg(r)) { await s.show(UNAVAILABLE, [[s.home]]); return; }
  if (await showStatus(s, r)) return;
  if (r.state === 'rate_limited') {
    const wait = Number.isSafeInteger(r.retry_after) ? ` через ${r.retry_after} с` : ' позже';
    const i = current(s.actor);
    if (i?.stage === 'code') { await codeScreen(s, i, `Новый код можно запросить${wait}. `); return; }
    await s.show(`Слишком много запросов. Повторите${wait}.`, [[s.home]]);
    return;
  }
  if (r.state === 'delivery_failed') {
    await s.show('Письмо не отправлено. Код не выдан, повторите позже.', [[s.home]]);
    return;
  }
  if (r.state !== 'code_sent' || typeof r.challenge !== 'string' || !UUID.test(r.challenge)) {
    await s.show(UNAVAILABLE, [[s.home]]);
    return;
  }
  // Re-delivery replaces the challenge (the server invalidates the previous code) and starts a new bot-side flow.
  const i = arm(s.actor, 'code', { flow, challenge: r.challenge, email, hint: typeof r.email_hint === 'string' ? r.email_hint : undefined });
  await codeScreen(s, i, note);
}

export async function handleCallback(s: Surface, p: string[]): Promise<boolean> {
  if (!client) { await s.ack('Подключение кабинета не настроено.', true); return true; }
  if (!s.eligible()) { await s.ack('Доступно только действующему сотруднику в личном чате с ботом.', true); return true; }
  const action = p[1];
  try {
    if (action === 'home') {
      await s.ack();
      const r = await call(s, () => client!.status(s.actor));
      if (!r) return true;
      if (!sameOrg(r)) { await s.show(r.status === 403 ? 'Организация привязки не совпадает.' : UNAVAILABLE, [[s.home]]); return true; }
      if (await showStatus(s, r)) return true;
      const i = arm(s.actor, 'email');
      await s.show('<b>Подключить кабинет АИНОК2</b>\nОтправьте рабочую почту сообщением в этот чат. На неё придёт '
        + 'одноразовый код подтверждения.', [[{ text: 'Отмена', callback_data: `wo:cancel:${i.token}` }], [s.home]]);
      return true;
    }
    if (action === 'off') {
      await s.ack();
      const i = arm(s.actor, 'off');
      await s.show('Отключить кабинет АИНОК2? Привязка почты будет снята, открытые сеансы кабинета завершены.',
        [[{ text: 'Отключить', callback_data: `wo:offgo:${i.token}` }], [s.home]]);
      return true;
    }
    const i = current(s.actor);
    if (!i || p[2] !== i.token) { await s.ack('Кнопка устарела. Начните подключение заново.', true); return true; }
    if (action === 'cancel') { intents.delete(s.actor); await s.ack('Отменено.'); await s.show('Подключение отменено.', [[s.home]]); return true; }
    if (action === 'email') { await s.ack(); arm(s.actor, 'email'); await s.show('Отправьте рабочую почту сообщением в этот чат.', [[s.home]]); return true; }
    if (action === 'resend' && i.stage === 'code' && i.email) { await s.ack('Запрашиваю новый код.'); await sendCode(s, i.email, 'Предыдущий код больше не действует. '); return true; }
    if (action === 'offgo' && i.stage === 'off') {
      await s.ack();
      intents.delete(s.actor);
      const r = await call(s, () => client!.revoke(s.actor, 'self'));
      if (!r) return true;
      await s.show(sameOrg(r) && r.state === 'revoked' ? 'Кабинет отключён: привязка почты снята, сеансы завершены.'
        : sameOrg(r) && r.state === 'none' ? 'Подключения, выполненного через бота, нет. Ничего не изменено.' : UNAVAILABLE, [[s.home]]);
      return true;
    }
    await s.ack('Действие недоступно.', true);
    return true;
  } catch (err) {
    // Fixed message only: never the address, code or adapter text.
    await s.ack((err as Error)?.message === 'onboarding_busy' ? 'Слишком много незавершённых подключений. Повторите позже.'
      : 'Действие не выполнено.', true);
    return true;
  }
}

/** Consumes ordinary private text only while this staff member has an armed onboarding step. */
export async function handleText(s: Surface, text: unknown): Promise<boolean> {
  const i = current(s.actor);
  if (!i || i.stage === 'off' || typeof text !== 'string' || text.startsWith('/')) return false;
  if (!s.eligible()) { intents.delete(s.actor); return false; }
  await s.forgetInput();
  if (i.stage === 'email') {
    const email = canonicalEmail(text);
    if (!email) { await s.show('Это не похоже на адрес почты. Отправьте рабочую почту одной строкой.', [[s.home]]); return true; }
    await sendCode(s, email);
    return true;
  }
  const code = text.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) { await codeScreen(s, i, 'Нужны 6 цифр из письма. '); return true; }
  const r = await call(s, () => client!.verify(s.actor, i.challenge!, i.flow!, code));
  if (!r) return true;
  if (!sameOrg(r)) { intents.delete(s.actor); await s.show(r.status === 403 ? 'Организация привязки не совпадает.' : UNAVAILABLE, [[s.home]]); return true; }
  if (await showStatus(s, r)) return true;
  if (r.state === 'invalid_code' && Number.isSafeInteger(r.attempts_left)) {
    await codeScreen(s, i, `Код не подошёл. Осталось попыток: ${r.attempts_left}. `);
    return true;
  }
  await s.show('Код больше не действует. Запросите новый.', [
    [{ text: 'Отправить код повторно', callback_data: `wo:resend:${i.token}` }], [s.home]]);
  return true;
}

/**
 * Staff member disabled in the bot: ask Workspace to undo what onboarding linked. Returns the outcome for the admin
 * screen; 'unknown' means the effect is unconfirmed (no retry is made here: the admin repeats deliberately).
 */
export async function revokeForStaff(telegramId: string): Promise<'revoked' | 'none' | 'unknown' | 'off'> {
  intents.delete(telegramId);
  if (!client) return 'off';
  try {
    const r = await client.revoke(telegramId, 'staff_removed');
    return sameOrg(r) && (r.state === 'revoked' || r.state === 'none') ? r.state as 'revoked' | 'none' : 'unknown';
  } catch { return 'unknown'; }
}
