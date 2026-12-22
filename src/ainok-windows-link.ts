import { randomUUID } from 'crypto';
import * as db from './db';
import { parseOrgRef, sameOrgRef, validatePrincipalRef, type OrgRef } from './organization-domain';

/**
 * PR93 PL09: authoritative link of ONE open ticket to a verified Inventory Windows asset + installation, for deep
 * diagnostics only. Stored on the existing ticket document (windows_link, windows_link_revision, windows_link_audit).
 * Written only through the in-process host primitive of the ticket gateway; read only via GET /context when the
 * trusted binding opts in. Never rendered to Telegram, the AI engineer context or the client.
 */
export const WINDOWS_LINK_SYMPTOMS = ['performance', 'storage', 'printing', 'network', 'general'] as const;
export type WindowsLinkSymptom = typeof WINDOWS_LINK_SYMPTOMS[number];
/** The PR93 wire shape (exactly these keys). */
export interface WindowsTicketLink {
  asset_id: string; installation_id: string; symptom: WindowsLinkSymptom;
  link_revision: number; org_binding_version: number; ai_epoch: number;
}
/**
 * The only accepted verifier interface. An adapter declares it explicitly to show it consumes the scoped context;
 * a verifier without it (including the earlier one-argument form) is refused at construction, never called.
 */
export const INVENTORY_VERIFIER_INTERFACE = 'pl09.inventory_verifier.principal_operation.v1';
/** read: GET /context reconfirmation; link: the link write. Fixed by the calling path, never taken from a request. */
export type InventoryOperation = 'read' | 'link';
/**
 * Trusted call context, passed separately from the unchanged #74 request: the principal_ref that authorize() just
 * admitted on this path and the path's operation. No Telegram ID, project, rights or body data.
 */
export interface InventoryCallContext { readonly principal_ref: string; readonly operation: InventoryOperation }
/** Trusted host adapter to Inventory. Must return exactly {org_ref, asset_id, installation_id} of a same-org record. */
export interface InventoryVerifier {
  readonly interface_version: typeof INVENTORY_VERIFIER_INTERFACE;
  verify(request: { org_ref: OrgRef; asset_id: string; installation_id: string }, context: InventoryCallContext): Promise<unknown>;
}
export interface WindowsLinkConfig { inventory: InventoryVerifier; /** Opt-in for GET /context; off by default. */ exposeInContext?: boolean }

const CONFIG_KEYS = ['inventory', 'exposeInContext'];
/**
 * Validate the trusted binding once at construction. Absent: feature off (undefined). Anything else must be exactly
 * the current shape: no unknown (stale) keys, the declared scoped interface and a two-parameter verify(); otherwise
 * it throws and the caller closes the gateway. Returns a frozen copy, so later mutation of the binding is ignored.
 */
export function parseWindowsLinkConfig(value: unknown): Readonly<WindowsLinkConfig> | undefined {
  if (value === undefined) return undefined;
  const invalid = () => new Error('invalid windows link binding');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const c = value as Record<string, unknown>;
  if (Object.keys(c).some((k) => !CONFIG_KEYS.includes(k))) throw invalid();
  if (c.exposeInContext !== undefined && typeof c.exposeInContext !== 'boolean') throw invalid();
  const inventory = c.inventory as Record<string, unknown> | null | undefined;
  if (!inventory || typeof inventory !== 'object' || inventory.interface_version !== INVENTORY_VERIFIER_INTERFACE) throw invalid();
  const verify = inventory.verify;
  if (typeof verify !== 'function' || verify.length !== 2) throw invalid();
  const adapter: InventoryVerifier = Object.freeze({
    interface_version: INVENTORY_VERIFIER_INTERFACE,
    verify: (verify as InventoryVerifier['verify']).bind(inventory),
  });
  return Object.freeze({ inventory: adapter, exposeInContext: c.exposeInContext === true });
}

export type WindowsLinkRequest = {
  op: 'link' | 'unlink'; org_id: string; version: string;
  expected_link_revision: number; org_binding_version: number; ai_epoch: number;
  asset_id?: string; installation_id?: string; symptom?: WindowsLinkSymptom;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const id = (v: unknown) => typeof v === 'string' && UUID.test(v);
const nonneg = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const RULES: Record<string, (v: unknown) => boolean> = {
  org_id: id, version: (v) => typeof v === 'string' && /^[\x21-\x7e]{1,200}$/.test(v),
  expected_link_revision: nonneg, org_binding_version: nonneg, ai_epoch: nonneg,
  // AINOK #93, workstation_binding._ASSET_ID / _ID. Asset IDs remain strings above 2^53.
  asset_id: (v) => typeof v === 'string' && /^[1-9][0-9]{0,17}$/.test(v),
  installation_id: (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v), symptom: (v) => (WINDOWS_LINK_SYMPTOMS as readonly unknown[]).includes(v),
};
const COMMON = ['op', 'org_id', 'version', 'expected_link_revision', 'org_binding_version', 'ai_epoch'];
const FIELDS = { link: [...COMMON, 'asset_id', 'installation_id', 'symptom'], unlink: COMMON };

/** Exact key set and types; returns the first offending field (never its value) or null. */
export function windowsLinkRequestError(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'body';
  const b = body as Record<string, unknown>;
  if (b.op !== 'link' && b.op !== 'unlink') return 'op';
  const allowed = FIELDS[b.op];
  for (const k of Object.keys(b)) if (!allowed.includes(k)) return k;
  for (const k of allowed.slice(1)) if (!Object.prototype.hasOwnProperty.call(b, k) || !RULES[k](b[k])) return k;
  return null;
}

/**
 * Fresh Inventory confirmation that asset + installation belong to exactly this OrgRef, asked on behalf of the
 * authorized principal for one operation. The request stays the exact #74 body; the context is a separate argument.
 * Any doubt (malformed principal or operation, verifier error, any other answer) is false.
 */
export async function inventoryConfirms(inventory: InventoryVerifier, org: OrgRef, asset_id: string, installation_id: string,
  principal_ref: string, operation: InventoryOperation): Promise<boolean> {
  try {
    if (inventory.interface_version !== INVENTORY_VERIFIER_INTERFACE || (operation !== 'read' && operation !== 'link')) return false;
    const context: InventoryCallContext = Object.freeze({ principal_ref: validatePrincipalRef(principal_ref), operation });
    const r = await inventory.verify({ org_ref: { ...org }, asset_id, installation_id }, context) as Record<string, unknown> | null;
    if (!r || typeof r !== 'object' || Object.keys(r).sort().join(',') !== 'asset_id,installation_id,org_ref') return false;
    return sameOrgRef(parseOrgRef(r.org_ref, org.instance), org) && r.asset_id === asset_id && r.installation_id === installation_id;
  } catch { return false; }
}

const revisionOf = (t: { windows_link_revision?: unknown }) => {
  const r = t.windows_link_revision ?? 0;
  return nonneg(r) ? r as number : NaN;
};
const STORED_KEYS = ['ai_epoch', 'asset_id', 'installation_id', 'link_revision', 'linked_at', 'linked_by', 'org_binding_version',
  'org_id', 'owner', 'routing_version', 'status', 'symptom'].join(',');

/**
 * Write the link (or remove it) in ONE CAS on the ticket: updated_at (= version stamp time), status, owner, visibility,
 * exact organization_ref + binding version, ai_epoch, routing version/team and the monotonic windows_link_revision.
 * Every write (link, relink, unlink) increments the revision, so a stale caller can never re-match after A-B-A.
 * The audit entry is pushed in the same write. Returns the updated ticket or null (nothing written).
 */
export async function writeWindowsLink(t: db.ISupportee, org: OrgRef, actor: string, req: WindowsLinkRequest, now = new Date())
  : Promise<db.ISupportee | null> {
  const current = revisionOf(t);
  if (!Number.isSafeInteger(current + 1) || current !== req.expected_link_revision) return null;
  const next = current + 1;
  const before = (t.windows_link ?? null) as Record<string, unknown> | null;
  const link = req.op === 'link' ? { asset_id: req.asset_id, installation_id: req.installation_id, symptom: req.symptom,
    link_revision: next, org_binding_version: req.org_binding_version, ai_epoch: req.ai_epoch, org_id: org.id,
    owner: t.assigned_to, status: t.status, routing_version: t.routing?.version ?? null, linked_by: actor, linked_at: now } : null;
  const brief = (l: Record<string, unknown> | null) => l ? { asset_id: l.asset_id, installation_id: l.installation_id,
    symptom: l.symptom, link_revision: l.link_revision } : null;
  return await db.Supportee.findOneAndUpdate({
    ticketId: t.ticketId, updated_at: t.updated_at, status: t.status, assigned_to: t.assigned_to ?? null,
    common_visible: t.common_visible === true ? true : { $ne: true },
    'organization_ref.authority': org.authority, 'organization_ref.instance': org.instance, 'organization_ref.id': org.id,
    $expr: { $and: [
      { $eq: [{ $ifNull: ['$ai_epoch', 0] }, req.ai_epoch] },
      { $eq: [{ $ifNull: ['$organization_binding_version', 0] }, req.org_binding_version] },
      { $eq: [{ $ifNull: ['$windows_link_revision', 0] }, current] },
      { $eq: [{ $ifNull: ['$routing.version', null] }, t.routing?.version ?? null] },
      { $eq: [{ $ifNull: ['$routing.team_id', null] }, t.routing?.team_id ?? null] },
    ] },
  }, {
    $set: { windows_link: link, windows_link_revision: next },
    $push: { windows_link_audit: { event_id: randomUUID(), action: req.op === 'unlink' ? 'unlinked' : before ? 'changed' : 'linked',
      actor, at: now, org_id: org.id, from: brief(before), to: brief(link) } },
  }, { new: true }) as db.ISupportee | null;
}

/**
 * The stored link, only while it is still current for this exact ticket state and reader: active ticket, well-formed
 * record, same revision, organization, binding version, ai_epoch, owner, status and routing version as when linked,
 * and the reader is the staff member who linked it. Anything else (unlinked, closed, stale, malformed) is null.
 */
export function currentWindowsLink(t: db.ISupportee, org: OrgRef, reader: string): WindowsTicketLink | null {
  const l = t.windows_link as Record<string, unknown> | null | undefined;
  if (!l || typeof l !== 'object' || Object.keys(l).sort().join(',') !== STORED_KEYS) return null;
  if (!['open', 'waiting_user'].includes(t.status) || !t.assigned_to) return null;
  if (!RULES.asset_id(l.asset_id) || !RULES.installation_id(l.installation_id) || !RULES.symptom(l.symptom) || !nonneg(l.org_binding_version) || !nonneg(l.ai_epoch)
    || !nonneg(l.link_revision) || (l.link_revision as number) < 1 || l.link_revision !== revisionOf(t)) return null;
  if (l.org_id !== org.id || l.org_binding_version !== (t.organization_binding_version ?? 0) || l.ai_epoch !== (t.ai_epoch ?? 0)
    || l.owner !== t.assigned_to || l.status !== t.status || l.routing_version !== (t.routing?.version ?? null)
    || l.linked_by !== reader) return null;
  return { asset_id: l.asset_id as string, installation_id: l.installation_id as string, symptom: l.symptom as WindowsLinkSymptom,
    link_revision: l.link_revision as number, org_binding_version: l.org_binding_version as number, ai_epoch: l.ai_epoch as number };
}
