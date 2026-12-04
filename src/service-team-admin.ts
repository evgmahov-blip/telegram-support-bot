import { attachOrganization, bindContact, resolveOrganization, saveMembers } from './service-team-changes';
import * as log from './logger';
import { Context, Messenger } from './interfaces';
import * as db from './db';
import { canPerformAction } from './team';
import { reply } from './middleware';
import { openServiceMenu } from './service-team-menu';
import { readRoutingSettings } from './routing-settings';
import { organizationTeam } from './service-teams';
import type { RoutingOrgRef } from './routing-contract';

const refFromText = (key: string): RoutingOrgRef => {
  const [instance, id, ...extra] = key.split('/');
  if (extra.length) throw new Error('invalid_org_ref');
  return { authority: 'support-bot', instance, id };
};

export async function serviceTeamCommand(ctx: Context, mode: 'team' | 'contact' | 'org' = 'team'): Promise<void> {
  const actor = String(ctx.from.id);
  if (ctx.messenger !== Messenger.TELEGRAM || ctx.chat.type !== 'private'
    || String(ctx.chat.id) !== actor || !canPerformAction(actor, 'manage_team')) return;
  const input = ctx.message.text.replace(/^\/\S+\s*/, '').trim();
  try {
    if (!input) { await openServiceMenu(ctx, mode === 'contact' ? 'contacts' : 'teams'); return; }
    if (mode === 'contact') {
      const [userid, key, revision, ...rest] = input.split(/\s+/);
      if (!/^[1-9]\d{0,15}$/.test(userid) || !key || rest.length) {
        await reply(ctx, 'Формат: /service_contact TELEGRAM_ID ИНСТАНС/UUID. Для снятия привязки укажите «-».'); return;
      }
      const org = key === '-' ? null : refFromText(key);
      const queue = org && organizationTeam(org);
      if (org && !queue) throw new Error('Организация не закреплена за командой');
      const profile = await db.getClientProfile(userid, Messenger.TELEGRAM);
      if (!profile?.organization || profile.org_input) throw new Error('Требуется заполненный профиль клиента');
      const version = profile.org_binding_version ?? 0;
      if (revision !== String(version)) {
        await reply(ctx, `Профиль Telegram ${userid}: ${profile.organization}. Команда: ${queue?.name ?? 'снять привязку'}. После проверки контакта подтвердите командой:\n/service_contact ${userid} ${key} ${version}`, { parse_mode: undefined }); return;
      }
      await bindContact(actor, profile, org, version);
      await reply(ctx, 'Привязка для новых заявок сохранена.'); return;
    }
    const settings = await readRoutingSettings(actor);
    if (mode === 'org') {
      const [teamId, name, ...rest] = input.split('|').map(v => v.trim());
      const target = settings.service_teams.find(t => t.id === teamId);
      if (!target || !name || name.length > 180 || rest.length) {
        await reply(ctx, 'Формат: /service_org КОД_КОМАНДЫ | Название организации или существующий ИНСТАНС/UUID'); return;
      }
      const org = resolveOrganization(settings, name);
      await attachOrganization(actor, settings, target, org);
      await reply(ctx, `Организация закреплена за командой ${target.name}. Для проверки контакта: /service_contact TELEGRAM_ID ${org.instance}/${org.id}`, { parse_mode: undefined }); return;
    }
    const parts = input.split('|').map(v => v.trim());
    if (parts.length !== 3) throw new Error('Проверьте формат /service_team');
    const [id, name, members] = parts;
    const old = settings.service_teams.find(t => t.id === id);
    const next = { id, name, members: members.split(',').map(s => s.trim()), organizations: old?.organizations ?? [] };
    await saveMembers(actor, settings, next);
    await reply(ctx, 'Команда сохранена.');
  } catch (error) {
    log.error('Service team administration failed:', error);
    const reason = error instanceof Error ? error.message : '';
    if (reason === 'team_settings_durability_unknown') {
      await reply(ctx, 'Состав команд обновлён в работающем боте. Сохранность файла после перезапуска не подтверждена. Проверьте конфигурацию.');
      return;
    }
    const message = /^[А-ЯЁа-яё][А-ЯЁа-яёa-z_ .\/]+$/u.test(reason) ? reason : 'проверьте параметры и повторно откройте настройки';
    await reply(ctx, 'Изменение не подтверждено: ' + message, { parse_mode: undefined });
  }
}
