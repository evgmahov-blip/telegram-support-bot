import { Context, Config } from './interfaces';
import * as db from './db';
import * as team from './team';
import cache from './cache';
import { withStaffAccess } from './staff-access-gate';
import * as log from './logger'

/**
 * Returns true when a staff chat message is outside the configured forum topic (#183).
 * Without staffchat_thread_id every topic of the staff chat is accepted.
 */
function isOutsideStaffThread(ctx: Context, staffchatId: string | number): boolean {
  const threadId = cache.config?.staffchat_thread_id;
  if (!threadId || ctx.chat.id.toString() !== staffchatId.toString()) return false;
  const msg = ctx.message?.message_id ? ctx.message : ctx.editedMessage;
  // Callback queries and other non-message updates carry no thread id; leave them alone
  if (!msg) return false;
  return (msg.message_thread_id ?? null) !== threadId;
}

/**
 * Checks permissions for group and admin.
 */
async function checkRights(
  ctx: Context,
  config: { categories: Array<{ group_id: number | string; name?: string; subgroups?: Array<{ group_id: number | string; name: string }> }>; staffchat_id: string | number },
): Promise<boolean> {
  const { categories, staffchat_id } = config;
  ctx.session.groupAdmin = undefined;

  if (categories) {
    for (const category of categories) {
      if (!category.subgroups) {
        if (category.group_id === ctx.chat.id) {
          ctx.session.groupAdmin = category.name;
          break;
        }
      } else {
        for (const subgroup of category.subgroups) {
          if (subgroup.group_id === ctx.chat.id) {
            ctx.session.groupAdmin = subgroup.name;
            break;
          }
        }
        if (ctx.session.groupAdmin) break;
      }
    }
  }

  if (ctx.session.groupAdmin && ctx.chat.type === 'private') {
    ctx.session.groupAdmin = undefined;
  }

  let hasPermission =
    ctx.chat.id.toString() === staffchat_id.toString() || Boolean(ctx.session.groupAdmin);
  if (hasPermission && isOutsideStaffThread(ctx, staffchat_id)) {
    hasPermission = false;
  }
  if (hasPermission) {
    log.info(`Permission granted for @${ctx.from.username ?? '-'} (${ctx.from.id})`);
  }
  return hasPermission;
}

/**
 * Defines user permissions by checking group/admin rights and account ban state.
 * Ban state is stored separately from ticket lifecycle, so any checkBan hit blocks
 * the update regardless of the shape of the returned compatibility record.
 */
async function checkPermissions(ctx: Context, next: () => any, config: Config) {
  const changingTeam = /^\/service_(team|org|contact)(?:@\w+)?(?:\s|$)/.test(ctx.message?.text || '')
    || /^st:/.test(ctx.callbackQuery?.data || '')
    || /^cfg:(undo|restore):/.test(ctx.callbackQuery?.data || '') || /^sn:(apply|undoapply|join):/.test(ctx.callbackQuery?.data || '');
  return withStaffAccess(changingTeam ? 'write' : 'read', () => checkPermissionsLocked(ctx, next, config));
}
async function checkPermissionsLocked(ctx: Context, next: () => any, config: Config) {
  ctx.session.admin = false;
  ctx.session.staffRole = undefined;
  try {
    const access = await checkRights(ctx, config);
    const role = team.getStaffRole(String(ctx.from.id));
    const privateStaff = ctx.chat.type === 'private' && String(ctx.chat.id) === String(ctx.from.id);
    if (role && (access || privateStaff)) {
      ctx.session.admin = true; // Staff surface marker; action-specific guards still apply.
      ctx.session.staffRole = role;
    }
  } catch (error) {
    log.error('Error checking rights:', error);
  } finally {
    const ban = await db.checkBan(ctx.chat.id, ctx.messenger);
    if (ban) {
      return;
    }
    // Preserve grammY middleware completion semantics: callers such as the
    // Telegram dedupe guard must not finish before downstream handlers finish.
    return await next();
  }
}

export { checkRights, checkPermissions, isOutsideStaffThread };
