import { randomUUID } from 'crypto';
import * as log from './logger';
import { Context, Messenger } from './interfaces';
import * as db from './db';
import { canPerformAction, getStaffRole } from './team';
import { reply } from './middleware';
import { readRoutingSettings, saveRoutingSetting } from './routing-settings';
import { organizationTeam, validateServiceTeams } from './service-teams';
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
      const changed = await db.ClientProfile.updateOne({
        userid, messenger: Messenger.TELEGRAM, organization: profile.organization, org_input: null,
        $or: version === 0 ? [{ org_binding_version: 0 }, { org_binding_version: { $exists: false } }] : [{ org_binding_version: version }],
      }, { $set: { service_org_ref: org }, $inc: { org_binding_version: 1 },
        $push: { service_org_audit: { actor, at: new Date(), before: profile.service_org_ref ?? null, after: org } } });
      if (!changed.modifiedCount) throw new Error('Профиль изменился');
      await reply(ctx, 'Привязка для новых заявок сохранена.'); return;
    }
    const settings = await readRoutingSettings(actor);
    if (mode === 'org') {
      const [teamId, name, ...rest] = input.split('|').map(v => v.trim());
      const target = settings.service_teams.find(t => t.id === teamId);
      if (!target || !name || name.length > 180 || rest.length) {
        await reply(ctx, 'Формат: /service_org КОД_КОМАНДЫ | Название организации или существующий ИНСТАНС/UUID'); return;
      }
      const existing = settings.service_teams.flatMap(t => t.organizations)
        .find(o => o.instance + '/' + o.id === name || o.name?.toLowerCase() === name.toLowerCase());
      if (!existing && name.length > 80) throw new Error('Название организации длиннее 80 символов');
      if (!existing && name.includes('/')) throw new Error('Неизвестный идентификатор организации');
      const org = existing ?? { authority: 'support-bot' as const, instance: 'service-queue', id: randomUUID(), name };
      const unchanged = target.organizations.some(o => o.id === org.id && o.instance === org.instance);
      if (!unchanged) {
        const all = settings.service_teams.map(t => ({ ...t, organizations: t.id === teamId ? [...t.organizations, org]
          : t.organizations.filter(o => !(o.id === org.id && o.instance === org.instance)) }));
        await saveRoutingSetting(actor, settings.etag, 'service_teams', all);
      }
      await reply(ctx, `Организация закреплена за командой ${target.name}. Для проверки контакта: /service_contact TELEGRAM_ID ${org.instance}/${org.id}`, { parse_mode: undefined }); return;
    }
    if (!input) {
      const names = settings.service_teams.map(t => t.id + ' — ' + t.name + '\n' + t.organizations.map(o => (o.name ?? '') + ' ' + o.instance + '/' + o.id).join('\n')).join('\n');
      await reply(ctx, (names ? names + '\n' : '') + 'Создать или изменить команду:\n/service_team КОД | Название | ID инженеров через запятую\nЗакрепить организацию: /service_org КОД | Название\nПроверить контакт: /service_contact TELEGRAM_ID ИНСТАНС/UUID', { parse_mode: undefined }); return;
    }
    const parts = input.split('|').map(v => v.trim());
    if (parts.length !== 3) throw new Error('Проверьте формат /service_team');
    const [id, name, members] = parts;
    const old = settings.service_teams.find(t => t.id === id);
    const next = { id, name, members: members.split(',').map(s => s.trim()), organizations: old?.organizations ?? [] };
    if (!next.members.every(m => getStaffRole(m))) throw new Error('Требуются действующие инженеры');
    if (old) {
      const removed = old.members.filter(m => !next.members.includes(m));
      if (removed.length && await db.Supportee.exists({ 'routing.team_id': id, status: { $in: ['open','waiting_user'] },
        $or: [{ assigned_to: { $in: removed } }, { 'routing.offered_to': { $in: removed } }] })) throw new Error('Сначала передайте активные заявки исключаемых инженеров');

    }
    const all = validateServiceTeams([...settings.service_teams.filter(t => t.id !== id), next]);
    await saveRoutingSetting(actor, settings.etag, 'service_teams', all);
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
