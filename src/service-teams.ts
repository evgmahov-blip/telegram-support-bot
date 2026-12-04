import cache from './cache';
import type { RoutingOrgRef } from './routing-contract';

/** IDs are stable callback and database keys. Display names can change. */
export interface ServiceTeam {
  id: string;
  name: string;
  members: string[];
  organizations: Array<RoutingOrgRef & { name?: string }>;
}

export function serviceTeams(): ServiceTeam[] {
  return validateServiceTeams(cache.config.service_teams ?? []);
}

export function memberTeams(actor: string): string[] {
  return serviceTeams().filter(t => t.members.includes(actor)).map(t => t.id);
}

export function organizationTeam(org: RoutingOrgRef): ServiceTeam | undefined {
  return serviceTeams().find(t => t.organizations.some(ref =>
    ref.authority === org.authority && ref.instance === org.instance && ref.id === org.id));
}

export function validateServiceTeams(value: unknown): ServiceTeam[] {
  if (!Array.isArray(value)) throw new Error('teams_invalid');
  const ids = new Set<string>();
  const orgs = new Set<string>();
  for (const t of value) {
    if (!t || typeof t.id !== 'string' || !/^[a-z][a-z0-9_-]{0,15}$/.test(t.id) || ids.has(t.id)
      || typeof t.name !== 'string' || !t.name.trim() || t.name.length > 64
      || !Array.isArray(t.members) || !t.members.length
      || !t.members.every((id: unknown) => typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id))
      || new Set(t.members).size !== t.members.length || !Array.isArray(t.organizations)) throw new Error('teams_invalid');
    ids.add(t.id);
    for (const ref of t.organizations) {
      if (!ref || ref.authority !== 'support-bot' || typeof ref.instance !== 'string'
        || !/^[A-Za-z0-9_.-]{1,128}$/.test(ref.instance)
        || typeof ref.id !== 'string' || (ref.name !== undefined && (typeof ref.name !== 'string' || !ref.name.trim() || ref.name.length > 80))
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ref.id)) throw new Error('teams_invalid_org');
      const key = ref.instance + '/' + ref.id;
      if (orgs.has(key)) throw new Error('organization_has_two_teams');
      orgs.add(key);
    }
  }
  return value;
}
