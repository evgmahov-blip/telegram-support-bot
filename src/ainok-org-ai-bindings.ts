import { parseOrgRef, sameOrgRef, type OrgRef } from './organization-domain';

/**
 * Per-organization AI resources for AINOK2 gateway tasks: organization UUID (of the binding's sourceInstance)
 * -> exact references into the one existing AI catalog. Configuration only; no second catalog or registry.
 */
export type OrgAiBindings = Readonly<Record<string, ReadonlyArray<{ binding_id: string; binding_version: number }>>>;
export type AiRef = { binding_id: string; binding_version: number };
export type ParsedOrgAiBindings = Map<string, { org: OrgRef; refs: readonly AiRef[] }>;

/** Absent map: no organization has AI resources. A malformed map throws (callers fail closed). */
export function parseOrgAiBindings(value: unknown, sourceInstance: string): ParsedOrgAiBindings {
  const out: ParsedOrgAiBindings = new Map();
  if (value === undefined || value === null) return out;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid organization AI binding map');
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 1000) throw new Error('invalid organization AI binding map');
  for (const [id, refs] of entries) {
    const org = parseOrgRef({ authority: 'support-bot', instance: sourceInstance, id }, sourceInstance);
    if (org.id !== id || !Array.isArray(refs) || refs.length > 100) throw new Error('invalid organization AI binding map');
    const seen = new Set<string>();
    const list = refs.map((r) => {
      if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).sort().join(',') !== 'binding_id,binding_version'
        || typeof r.binding_id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(r.binding_id)
        || !Number.isSafeInteger(r.binding_version) || r.binding_version < 1
        || seen.has(`${r.binding_id}@${r.binding_version}`)) throw new Error('invalid organization AI binding map');
      seen.add(`${r.binding_id}@${r.binding_version}`);
      return Object.freeze({ binding_id: r.binding_id as string, binding_version: r.binding_version as number });
    });
    out.set(org.id, Object.freeze({ org, refs: Object.freeze(list) }));
  }
  return out;
}

/** True only if the exact OrgRef is configured and lists this exact catalog reference. */
export function orgBindingAllowed(map: ParsedOrgAiBindings | null, org: OrgRef, b: { binding_id: unknown; binding_version: unknown }): boolean {
  const entry = map?.get(org.id);
  return !!entry && sameOrgRef(entry.org, org)
    && entry.refs.some((r) => r.binding_id === b.binding_id && r.binding_version === b.binding_version);
}
