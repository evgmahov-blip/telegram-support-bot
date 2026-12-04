import { randomUUID } from 'crypto';
import * as db from './db';
import { Messenger } from './interfaces';
import { canPerformAction, getStaffRole } from './team';
import { saveRoutingSetting, SettingsSnapshot } from './routing-settings';
import { ServiceTeam, validateServiceTeams } from './service-teams';
import type { RoutingOrgRef } from './routing-contract';

export function resolveOrganization(settings: SettingsSnapshot, name: string) {
  const existing = settings.service_teams.flatMap(t => t.organizations)
    .find(o => o.instance + '/' + o.id === name || o.name?.toLowerCase() === name.toLowerCase());
  if (!existing && name.length > 80) throw new Error('Название организации длиннее 80 символов');
  if (!existing && name.includes('/')) throw new Error('Неизвестный идентификатор организации');
  return existing ?? { authority: 'support-bot' as const, instance: 'service-queue', id: randomUUID(), name };
}

export async function attachOrganization(actor: string, settings: SettingsSnapshot, target: ServiceTeam, org: ServiceTeam['organizations'][number]) {
  const teamId = target.id;
  const unchanged = target.organizations.some(o => o.id === org.id && o.instance === org.instance);
  if (!unchanged) {
    const all = settings.service_teams.map(t => ({ ...t, organizations: t.id === teamId ? [...t.organizations, org]
      : t.organizations.filter(o => !(o.id === org.id && o.instance === org.instance)) }));
    await saveRoutingSetting(actor, settings.etag, 'service_teams', all);
  }
}

export async function saveMembers(actor: string, settings: SettingsSnapshot, next: ServiceTeam) {
  const id = next.id, old = settings.service_teams.find(t => t.id === id);
  if (!next.members.every(m => getStaffRole(m))) throw new Error('Требуются действующие инженеры');
  if (old) {
    const removed = old.members.filter(m => !next.members.includes(m));
    if (removed.length && await db.Supportee.exists({ 'routing.team_id': id, status: { $in: ['open','waiting_user'] },
      $or: [{ assigned_to: { $in: removed } }, { 'routing.offered_to': { $in: removed } }] })) throw new Error('Сначала передайте активные заявки исключаемых инженеров');
  }
  const all = validateServiceTeams([...settings.service_teams.filter(t => t.id !== id), next]);
  await saveRoutingSetting(actor, settings.etag, 'service_teams', all);
}

export async function bindContact(actor: string, profile: Pick<db.IClientProfile, 'userid' | 'messenger' | 'organization' | 'org_input' | 'service_org_ref'>, org: RoutingOrgRef | null, version: number) {
  if (!canPerformAction(actor, 'manage_team')) throw new Error('settings_forbidden');
  if (!profile.organization || profile.org_input || profile.messenger !== Messenger.TELEGRAM) throw new Error('Профиль изменился');
  const userid = profile.userid;
  const changed = await db.ClientProfile.updateOne({
    userid, messenger: Messenger.TELEGRAM, organization: profile.organization, org_input: null,
    $or: version === 0 ? [{ org_binding_version: 0 }, { org_binding_version: { $exists: false } }] : [{ org_binding_version: version }],
  }, { $set: { service_org_ref: org }, $inc: { org_binding_version: 1 },
    $push: { service_org_audit: { actor, at: new Date(), before: profile.service_org_ref ?? null, after: org } } });
  if (!changed.modifiedCount) throw new Error('Профиль изменился');
}
