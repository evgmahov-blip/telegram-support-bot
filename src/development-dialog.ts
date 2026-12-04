import { Context, Messenger } from './interfaces';
import { canPerformAction } from './team';
import { sendMessage } from './middleware';
import { answer, Button, STAFF_HOME } from './ticket-ui';
import { developmentToken, fetchDevelopment, Operation } from './development-gateway';

const heading = 'Разработка · сообщение в диалог';
const menu: Button[][] = [
  [{ text: 'Новая задача', callback_data: 'dev:new' }],
  [{ text: 'Мои диалоги', callback_data: 'dev:dialogs' }, { text: 'Требуют ответа', callback_data: 'dev:waiting' }],
  [ { text: '🏠 Главная', callback_data: 'tm:home:0' } ],
];
const back = { text: '⬅ Разработка', callback_data: 'dev:home' };
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function permitted(ctx: Context) {
  return ctx.messenger === Messenger.TELEGRAM && ctx.chat?.type === 'private' &&
    String(ctx.chat.id) === String(ctx.from?.id) && canPerformAction(String(ctx.from.id), 'manage_team');
}

async function request(ctx: Context, operation: Operation, token?: string, text?: string) {
  const cb = ctx.callbackQuery;
  const actor = String(ctx.from.id);
  const thread = cb?.message?.message_thread_id ?? ctx.message?.message_thread_id ?? 0;
  const requestId = cb?.id ? 'cb-' + cb.id : 'msg-' + ctx.message.message_id;
  let view;
  try {
    view = await fetchDevelopment({ actor_id: actor, thread_id: String(thread), request_id: requestId,
      operation, token, text });
  } catch (error) {
    if (!permitted(ctx)) return;
    const code = error instanceof Error ? error.message : '';
    let message = 'AOR не подтвердил результат. Откройте «Мои диалоги», чтобы проверить состояние задачи.';
    if (code === 'development_unconfigured') message = 'Связь с AOR ещё не настроена.';
    if (code === 'development_http_403') message = 'AOR не предоставил доступ к этому проекту.';
    if (code === 'development_http_409' || code === 'development_http_410')
      message = 'Диалог изменился. Откройте его заново через «Мои диалоги».';
    await answer(ctx, message, menu);
    return;
  }
  if (!permitted(ctx)) return;
  const rows = view.actions.map(choice => [{ text: choice.label, callback_data:
    (choice.kind === 'reply' ? 'dev:r:' : 'dev:a:') + choice.token }]);
  await answer(ctx, '<b>' + escape(view.title) + '</b>\n' + escape(view.body), [...rows, [back, STAFF_HOME]]);
}

export async function developmentCallback(ctx: Context) {
  const cb = ctx.callbackQuery;
  if (!permitted(ctx) || String(cb.message?.chat.id) !== String(ctx.from.id)) {
    await ctx.answerCbQuery('Только для администратора в личном чате.', true);
    return true;
  }
  const action = cb.data.slice(4);
  await ctx.answerCbQuery();
  if (action === 'home') {
    await answer(ctx, '<b>Разработка</b>\nОбсудите задачу с AOR, выберите исполнителя и подтвердите передачу в работу.', menu);
    return true;
  }
  if (action === 'new' || action === 'dialogs' || action === 'waiting') await request(ctx, action);
  else {
    const [kind, token, extra] = action.split(':');
    if (extra !== undefined || !token || !developmentToken.test(token) || !['a', 'r'].includes(kind)) {
      await answer(ctx, 'Кнопка устарела. Откройте диалог заново.', menu);
    } else if (kind === 'a') await request(ctx, 'action', token);
    else {
      const id = await sendMessage(String(ctx.from.id), ctx.messenger, heading + '\nНапишите ответ на это сообщение.', {
        message_thread_id: cb.message?.message_thread_id, reply_markup: { force_reply: true },
      });
      if (id) ctx.session.developmentPrompt = { messageId: id, token };
      else await answer(ctx, 'Не удалось открыть ввод. Нажмите кнопку ещё раз.', [[back]]);
    }
  }
  return true;
}

/** Intercept even media and commands replying to our prompt before ticket intake. */
export async function developmentInput(ctx: Context) {
  const original = ctx.message?.reply_to_message as { text?: string; message_id?: number; from?: { is_bot?: boolean } } | undefined;
  if (ctx.chat?.type !== 'private' || !original?.from?.is_bot || !original.text?.startsWith(heading + '\n')) return false;
  const prompt = ctx.session.developmentPrompt;
  if (!permitted(ctx) || !prompt || prompt.messageId !== String(original.message_id)) {
    await sendMessage(String(ctx.from.id), ctx.messenger, 'Этот запрос ввода закрыт.', { message_thread_id: ctx.message.message_thread_id });
    return true;
  }
  const text = ctx.message.text?.trim();
  if (!text || text.length > 4000) {
    await sendMessage(String(ctx.from.id), ctx.messenger, 'Ответьте на запрос текстом до 4000 символов.', { message_thread_id: ctx.message.message_thread_id });
    return true;
  }
  delete ctx.session.developmentPrompt;
  await request(ctx, 'reply', prompt.token, text);
  return true;
}
