import { Context } from './interfaces';
import * as team from './team';
import * as ticketUi from './ticket-ui';
import * as onboarding from './workspace-onboarding';

/**
 * Telegram glue for «Подключить кабинет АИНОК2». The actor is the Telegram-verified sender of THIS update; eligibility
 * (own private chat, registered active staff member who may reply) is re-evaluated on every step.
 */
export function surface(ctx: Context): onboarding.Surface {
  const actor = String(ctx.from?.id);
  return {
    actor,
    eligible: () => ticketUi.isStaffPrivate(ctx) && team.canPerformAction(actor, 'reply'),
    show: async (text, rows) => { await ticketUi.answer(ctx, text, rows as ticketUi.Button[][]); },
    ack: async (text, alert) => { if (ctx.callbackQuery) await ctx.answerCbQuery(text, alert); },
    // The address or code should not stay in the chat; failure to delete changes nothing else.
    forgetInput: async () => {
      try { await (ctx as unknown as { deleteMessage?: () => Promise<unknown> }).deleteMessage?.(); } catch { /* best effort */ }
    },
    home: ticketUi.STAFF_HOME,
  };
}

export function handleCallback(ctx: Context, p: string[]): Promise<boolean> {
  return onboarding.handleCallback(surface(ctx), p);
}

export async function handleTextInput(ctx: Context): Promise<boolean> {
  if (!ctx.message || ctx.message.reply_to_message || !ticketUi.isStaffPrivate(ctx)) return false;
  return onboarding.handleText(surface(ctx), ctx.message.text);
}

export const BUTTON: ticketUi.Button = { text: '🔑 Подключить кабинет АИНОК2', callback_data: 'wo:home' };
