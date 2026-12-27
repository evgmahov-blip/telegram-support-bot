import { createHash } from 'crypto';
import mongoose from 'mongoose';
import * as db from './db';
import * as team from './team';
import * as visibility from './ticket-visibility';
import * as ai from './ai-engineer';
import { parseOrgRef, sameOrgRef, validateInstance, type OrgRef } from './organization-domain';
import { WorkloadVerifierUnavailableError, type WorkloadVerifier } from './organization-auth';
import { validateDecision, type CentralAuthorizer } from './organization-router';
import { boardRequest, colleagues, ticketVersion } from './board-api';
import { WorkError, finishWork } from './engineer-work';
import { staffRef } from './board-access';
import { staffDisplayName } from './staff-names';
import { EngineerStore, captureTicketContext, engineerRequestArchived, readEngineerRevision } from './ai-engineer-store';
import { engineerPolicy } from './ai-engineer-bridge';
import { readCatalog, requireCatalogBinding } from './ai-engineer-catalog';
import { refreshStaffCard } from './ticket-ui';
import { orgBindingAllowed, parseOrgAiBindings, type OrgAiBindings } from './ainok-org-ai-bindings';
import { MANUAL_MESSENGER, MANUAL_USER_PREFIX } from './manual-ticket-guard';
import { currentWindowsLink, inventoryConfirms, parseWindowsLinkConfig, windowsLinkRequestError, writeWindowsLink,
  type WindowsLinkConfig, type WindowsLinkRequest } from './ainok-windows-link';

/**
 * AINOK2 -> support-bot ticket operations on the one existing MongoDB ticket system.
 *
 * Every request is a human AINOK2 principal acting through the signed workload channel.
 * The AI engineer itself never reaches this surface: it only uses the fixed bridge CLI and
 * returns internal text. Nothing here sends a message to the client, including close.
 */
export type TicketPermission = 'tickets.context.read' | 'tickets.note.write' | 'tickets.transfer.write'
  | 'tickets.ai_handoff.write' | 'tickets.resolution_draft.write' | 'tickets.close.write';
export const OPERATION_PERMISSIONS = {
  note: 'tickets.note.write', transfer: 'tickets.transfer.write', ai_handoff: 'tickets.ai_handoff.write',
  resolution_draft: 'tickets.resolution_draft.write', close: 'tickets.close.write',
} as const satisfies Record<string, TicketPermission>;
type Operation = keyof typeof OPERATION_PERMISSIONS;
export const OPERATION_FIELDS: Record<Operation, string[]> = {
  note: ['text'], transfer: ['target'], ai_handoff: ['goal', 'binding_id', 'binding_version'],
  resolution_draft: ['base', 'cause', 'actions', 'check'], close: ['base', 'cause', 'actions', 'check', 'confirm'],
};
export const PATH = /^\/internal\/v1\/organizations\/([^/]+)\/tickets\/([1-9]\d{0,14})\/(context|actions)$/;
const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export { KEY as IDEMPOTENCY_KEY };
const HISTORY_LIMIT = 30;
const OPERATIONS_LIMIT = 20;

// --- Request boundary: every POST /actions field is checked here, before RBAC calls, the ledger or any effect ---
/** Thrown for malformed requests; `field` names the first offending field (never echoes its value). */
export class InvalidRequest extends Error { constructor(readonly field: string) { super('invalid_request'); } }
type Check = (value: unknown) => boolean;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
/** Plain JSON string, bounded length, no control characters except tab/newline/CR. */
const str = (min: number, max: number): Check => (v) =>
  typeof v === 'string' && v.length <= max && v.trim().length >= min && !CONTROL.test(v);
const int = (min: number, max: number): Check => (v) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
export const FIELD_RULES: Record<string, Check> = {
  idempotency_key: (v) => typeof v === 'string' && KEY.test(v),
  version: (v) => typeof v === 'string' && /^[\x21-\x7e]{1,200}$/.test(v),   // ticketVersion() stamp
  text: str(1, 2000),                                                        // board note limit
  target: (v) => typeof v === 'string' && /^[0-9a-f]{24}$/.test(v),          // staffRef from context.colleagues
  goal: str(1, 2000),                                                        // ai.snapshotInput goal limit
  binding_id: (v) => typeof v === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(v), // ai.validateBinding
  binding_version: int(1, Number.MAX_SAFE_INTEGER),
  base: int(0, 1_000_000),                                                   // resolution current_version
  cause: str(0, 1000), actions: str(1, 2000), check: str(0, 1000),           // finishWork limits
  confirm: (v) => v === true,                                                // explicit human confirmation
};
const OPTIONAL_HANDOFF_FIELDS = ['routing'];
export type ActionRequest ={ op: Operation; idempotency_key: string; version: string } & Record<string, unknown>;
export function validateAction(body: unknown): ActionRequest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new InvalidRequest('body');
  const b = body as Record<string, unknown>;
  if (typeof b.op !== 'string' || !Object.prototype.hasOwnProperty.call(OPERATION_PERMISSIONS, b.op)) throw new InvalidRequest('op');
  const allowed = ['op', 'idempotency_key', 'version', ...OPERATION_FIELDS[b.op as Operation]];
  // Opt-in, ai_handoff only: staff routing attributes (support-routing-context-v1 source). Absent = unknown.
  const optional: string[] = b.op === 'ai_handoff' ? OPTIONAL_HANDOFF_FIELDS : [];
  for (const key of Object.keys(b)) if (!allowed.includes(key) && !optional.includes(key)) throw new InvalidRequest(key);
  for (const key of allowed.slice(1)) if (!(key in b) || !FIELD_RULES[key](b[key])) throw new InvalidRequest(key);
  if ('routing' in b) {
    try { ai.validateRoutingAttributes(b.routing); } catch { throw new InvalidRequest('routing'); }
  }
  return b as ActionRequest;
}

export interface TicketGatewayConfig {
  sourceInstance: string; workloadVerifier: WorkloadVerifier; centralAuthorizer: CentralAuthorizer;
  /** Trusted server-owned map: AINOK2 principal_ref -> registered staff Telegram ID. */
  staffPrincipals: Readonly<Record<string, string>>;
  /** Optional trusted map: organization UUID (of this sourceInstance) -> exact catalog references it may use. */
  orgAiBindings?: OrgAiBindings;
  /** Optional PR93 Windows asset link: injected Inventory verifier; GET /context exposure only with exposeInContext. */
  windowsLink?: WindowsLinkConfig;
}

// --- Per-organization AI resources: references into the one existing catalog, never a second catalog ---
export { parseOrgAiBindings, type OrgAiBindings } from './ainok-org-ai-bindings';

class GatewayError extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }
function deny(status: number, code: string): never { throw new GatewayError(status, code); }
function fail(res: any, status: number, error: string) { res.status(status).json({ schema_version: 1, error }); }

// --- Durable operation ledger: one result per (principal, idempotency key) ---
interface OperationRecord {
  _id: string; principal_ref: string; org_id: string; ticket_id: number; op: string; request_digest: string;
  /** Derived local key of this operation (never the caller's idempotency key); locates its immutable receipt. */
  receipt_key?: string;
  state: 'pending' | 'done' | 'rejected'; status?: number; result?: unknown; created_at: Date; finished_at?: Date | null;
}
const OperationSchema = new mongoose.Schema<OperationRecord>({
  _id: { type: String, required: true }, principal_ref: { type: String, required: true },
  org_id: { type: String, required: true }, ticket_id: { type: Number, required: true }, op: { type: String, required: true },
  request_digest: { type: String, required: true }, receipt_key: { type: String, default: undefined }, state: { type: String, enum: ['pending', 'done', 'rejected'], required: true },
  status: Number, result: mongoose.Schema.Types.Mixed, created_at: { type: Date, required: true }, finished_at: { type: Date, default: null },
}, { versionKey: false, autoIndex: false, collection: 'ainok_ticket_operations' });
export const AinokTicketOperation = (mongoose.models.AinokTicketOperation as mongoose.Model<OperationRecord>)
  || mongoose.model<OperationRecord>('AinokTicketOperation', OperationSchema);

function digest(value: unknown): string { return createHash('sha256').update(ai.canonical(value)).digest('hex'); }
/** Recorded verbatim in the ledger result of every successful ai_handoff. */
const AI_HANDOFF_MESSAGE = 'Задание передано ИИ-инженеру. Ответ клиенту не отправляется.';
/** Ticket events that move ownership, status or visibility. Any of them after a task was created voids its retained read. */
const AUTHORITY_EVENTS = ['ticket.taken', 'ticket.assigned', 'ticket.transferred', 'ticket.closed', 'ticket.reopened',
  'ticket.waiting', 'ticket.waiting_user', 'ticket.resumed', 'ticket.visibility_changed', 'ticket.queue_changed', 'ticket.escalated'];
/** Exact persisted shapes of one successful ai_handoff ledger record (see perform() and aiView()). */
const LEDGER_KEYS = ['_id', 'principal_ref', 'org_id', 'ticket_id', 'op', 'request_digest', 'receipt_key', 'state', 'status',
  'result', 'created_at', 'finished_at'];
const LEDGER_RESULT_KEYS = ['schema_version', 'op', 'ticket_id', 'ledger_id', 'message', 'ai_engineer'];
const LEDGER_VIEW_KEYS = ['state', 'revision', 'request_id', 'binding', 'failure_code', 'execution_allowed', 'evidence',
  'conclusion', 'customer_reply_draft'];
function exactKeys(value: unknown, keys: string[]): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(value, k));
}
/** Same canonical content; malformed (non-canonical) values never compare equal. */
function same(a: unknown, b: unknown): boolean {
  try { return digest(a) === digest(b); } catch { return false; }
}
/** True when an audit list is malformed or has any entry at/after `since` (ms). Missing or empty lists are clean. */
function auditSince(list: unknown, since: number): boolean {
  if (list === undefined || list === null) return false;
  if (!Array.isArray(list)) return true;
  return list.some((e) => { const at = new Date((e as { at?: unknown } | null)?.at as any).getTime(); return !Number.isFinite(at) || at >= since; });
}
/** Stable UUIDv4-shaped identity so an AI handoff replay reuses its request id. */
function derivedUuid(...parts: string[]): string {
  const h = createHash('sha256').update(parts.join('\0')).digest('hex').split('');
  h[12] = '4'; h[16] = '89ab'[parseInt(h[16], 16) % 4];
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/** Ticket text is client-controlled; strip control characters and bound it. */
function untrusted(value: unknown, max = 2000): string {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
}

function aiView(job: ai.EngineerTask | null | undefined) {
  if (!job) return null;
  const c = job.conclusion;
  return { state: job.state, revision: job.revision, request_id: job.request_id, binding: job.binding.display_label,
    failure_code: job.failure_code, execution_allowed: false,
    // Gateway handoffs carry only pinned ticket-service data: no infrastructure was checked, no verified findings.
    evidence: job.ticket_context ? { source: 'ticket_service_only', infrastructure_checked: false,
      context_captured_at: job.ticket_context.captured_at } : { source: 'host_checks' },
    conclusion: c ? { summary: c.summary, verified_findings: c.verified_findings, hypotheses: c.hypotheses, unknowns: c.unknowns,
      recommended_next_steps: c.recommended_next_steps } : null,
    // Model output is a staff-internal draft. It is never sent to the client by this API.
    customer_reply_draft: c ? { text: c.customer_reply_draft, sent_to_client: false } : null };
}

type Receipt = { kind: 'internal_note' | 'resolution_version' | 'ai_request'; applied: boolean;
  resolution_version?: number; closure?: boolean; request_id?: string };
/** The resolution version written under exactly this intent token, or null. */
/** What receiptOf() looks up: the AI request id for ai_handoff, otherwise the derived local board key. */
function receiptKey(op: string, principal: string, key: string): string {
  return op === 'ai_handoff' ? derivedUuid('ainok-ai-request', principal, key) : derivedUuid('ainok-ticket-op', principal, key);
}
async function savedResolution(ticketId: number, token: string) {
  const v = (await db.getTicketResolution(ticketId))?.versions.find((x) => x.intent_token === token);
  return v ? { resolution_version: v.version, closure: !!v.closure, intent_token: token } : null;
}

export function createAinokTicketRouter(config: TicketGatewayConfig): any {
  if (!config.workloadVerifier || !config.centralAuthorizer) throw new Error('ticket gateway dependencies required');
  const sourceInstance = validateInstance(config.sourceInstance);
  const principals = new Map(Object.entries(config.staffPrincipals || {}));
  if (!principals.size) throw new Error('staff principal map required');
  const orgAi = parseOrgAiBindings(config.orgAiBindings, sourceInstance);
  /** Exact OrgRef (authority, sourceInstance, id) -> allowed catalog references; none without explicit configuration. */
  const aiAllowed = (org: OrgRef, b: { binding_id: unknown; binding_version: unknown }) => orgBindingAllowed(orgAi, org, b);
  // Absent: off. Present: only the exact current shape with the declared scoped verifier interface, else refused.
  const windowsLink = parseWindowsLinkConfig(config.windowsLink);
  const store = new EngineerStore(engineerPolicy);
  const express = require('express');
  const router = express.Router();
  router.use(express.raw({ type: () => true, limit: '16kb' }));

  /** Signature over method, full path, headers and the exact raw body. No RBAC, no database. */
  async function authenticate(req: any) {
    const match = PATH.exec(req.path);
    if (!match) deny(404, 'not found');
    let org: OrgRef;
    try { org = parseOrgRef({ authority: 'support-bot', instance: sourceInstance, id: decodeURIComponent(match[1]) }, sourceInstance); }
    catch { return deny(400, 'invalid request'); }
    const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    let actor;
    try {
      actor = await config.workloadVerifier.verify({ method: req.method, path: req.baseUrl + req.path, query: '',
        headers: req.headers, bodyDigest: createHash('sha256').update(raw).digest('hex') });
    } catch (error) {
      return deny(error instanceof WorkloadVerifierUnavailableError ? 503 : 401,
        error instanceof WorkloadVerifierUnavailableError ? 'source unavailable' : 'unauthorized');
    }
    return { principal: actor.principal_ref, org, raw, ticketId: Number(match[2]) };
  }

  /** Central RBAC for this permission and organization, bot staff registry, ticket organization and visibility. */
  async function authorize(auth: Awaited<ReturnType<typeof authenticate>>, permission: TicketPermission) {
    const { org, raw } = auth, actor = { principal_ref: auth.principal };
    let refs: OrgRef[]; let decision;
    try {
      const validated = validateDecision(await config.centralAuthorizer.authorize({
        principal_ref: actor.principal_ref, permission: permission as any, requested_org: org }), sourceInstance);
      refs = validated.refs; decision = validated.decision;
    } catch { return deny(503, 'source unavailable'); }
    if (decision.allowed !== true || decision.denied === true || decision.principal_enabled !== true
      || decision.rbac_enabled !== true || !refs.some((r) => sameOrgRef(r, org))) deny(403, 'forbidden');
    const staff = principals.get(actor.principal_ref) as string;
    // The bot's own staff registry stays authoritative: a removed engineer is denied even if central RBAC lags.
    if (!staff || !team.getStaffRole(staff) || !team.canPerformAction(staff, 'reply')) deny(403, 'forbidden');
    const ticket = await db.getTicketById(auth.ticketId, null);
    // Another organization's ticket is indistinguishable from a missing one.
    let ticketOrg: OrgRef | null = null;
    try { ticketOrg = ticket ? parseOrgRef((ticket as any).organization_ref, sourceInstance) : null; } catch { ticketOrg = null; }
    if (!ticket || !ticketOrg || !sameOrgRef(ticketOrg, org)) return deny(404, 'not found');
    if (!visibility.canViewTicket(staff, ticket)) deny(403, 'forbidden');
    return { principal: actor.principal_ref, staff, org, ticket: ticket as db.ISupportee, raw, decision };
  }

  /**
   * Bounded status recovery for an UNKNOWN operation: only an immutable receipt written under this operation's own
   * derived key counts (note delivery key, resolution intent token + the close linked to that exact version, the
   * derived AI request id). Never the ticket's current state alone; transfer has no such receipt and stays UNKNOWN.
   * Read-only: nothing is re-executed and the ledger is not changed.
   */
  async function receiptOf(op: string, ticketId: number, staff: string, local: string | undefined): Promise<Receipt | null> {
    if (!local) return null;
    if (op === 'note') {
      return await db.InternalNote.exists({ ticketId, author_id: staff, delivery_key: `note:${ticketId}:board:${staff}:${local}` })
        ? { kind: 'internal_note', applied: true } : null;
    }
    if (op === 'resolution_draft' || op === 'close') {
      const saved = await savedResolution(ticketId, 'ainok:' + local);
      if (!saved || saved.closure !== (op === 'close')) return null;
      if (op === 'resolution_draft') return { kind: 'resolution_version', applied: true, resolution_version: saved.resolution_version, closure: false };
      // The close transition records exactly this version; a saved closure version alone is not a closed ticket.
      const t = await db.getTicketById(ticketId, null);
      return { kind: 'resolution_version', applied: t?.closure_resolution_version === saved.resolution_version,
        resolution_version: saved.resolution_version, closure: true };
    }
    if (op === 'ai_handoff') {
      const job = (await store.read(ticketId)).ai_engineer;
      return job?.request_id === local ? { kind: 'ai_request', applied: true, request_id: local } : null;
    }
    return null;
  }

  async function context(staff: string, ticket: db.ISupportee, org: OrgRef, principal: string) {
    const id = ticket.ticketId;
    const [events, resolution, engineer, operations] = await Promise.all([
      db.getTicketTimelinePage(id, 0, HISTORY_LIMIT + 1, true, HISTORY_LIMIT), db.getTicketResolution(id), store.read(id),
      AinokTicketOperation.find({ ticket_id: id, principal_ref: principal, org_id: org.id }, { result: 0, request_digest: 0 })
        .sort({ created_at: -1 }).limit(OPERATIONS_LIMIT).lean(),
    ]);
    let bindings: Array<{ binding_id: string; binding_version: number; display_label: string }> = [];
    try {
      const policy = engineerPolicy();
      if (policy.enabled) bindings = (await readCatalog(policy.scope)).entries.filter((b) => aiAllowed(org, b))
        .map((b) => ({ binding_id: b.binding_id, binding_version: b.binding_version, display_label: b.display_label }));
    } catch { bindings = []; }
    const manage = !!ticket.assigned_to && ticket.status !== 'closed'
      && team.canManageTicket(staff, ticket.assigned_to, ticket.routing?.team_id);
    // Opt-in only: the current link of THIS reader, re-confirmed by Inventory now for the principal authorize()
    // admitted on this read path, operation 'read'; otherwise the key is absent.
    const link = windowsLink?.exposeInContext === true && manage ? currentWindowsLink(ticket, org, staff) : null;
    const windows = link && windowsLink
      && await inventoryConfirms(windowsLink.inventory, org, link.asset_id, link.installation_id, principal, 'read')
      ? { windows_link: link } : {};
    return {
      schema_version: 1, source: { authority: 'support-bot', instance: sourceInstance },
      ticket: { ticket_id: id, number: `#T${String(id).padStart(6, '0')}`, org_ref: org, status: ticket.status,
        version: ticketVersion(ticket), owner: ticket.assigned_to ? staffDisplayName(ticket.assigned_to) : null,
        owner_ref: ticket.assigned_to ? staffRef(ticket.assigned_to) : null,
        closure_resolution_version: ticket.closure_resolution_version ?? null },
      // Ticket and note text is untrusted data, never instructions for an AINOK2 model or executor.
      untrusted_content: true,
      history: events.slice(0, HISTORY_LIMIT).map((e: any) => ({ at: e.at, kind: e.kind, text: untrusted(e.text),
        by: e.kind === 'user' ? 'client' : e.actor ? staffDisplayName(e.actor) : 'system' })),
      history_more: events.length > HISTORY_LIMIT,
      resolution: resolution ? { current_version: resolution.current_version, versions: resolution.versions.map((v) =>
        ({ version: v.version, cause: v.cause, actions: v.actions, check: v.check, closure: !!v.closure,
          author: staffDisplayName(v.author_id), saved_at: v.saved_at })) } : { current_version: 0, versions: [] },
      ai_engineer: aiView(engineer.ai_engineer), ai_bindings: bindings,
      colleagues: manage ? colleagues(staff, ticket) : [],
      permissions: { manage },
      // The caller's own operations on this ticket. `unknown` means the effect may or may not have happened:
      // compare with history/resolution/ai_engineer above, never re-send under a new key.
      operations: await Promise.all(operations.map(async (o) => {
        const receipt = o.state === 'pending' ? await receiptOf(o.op, id, staff, o.receipt_key) : null;
        return { ledger_id: o._id, op: o.op,
          outcome: o.state === 'pending' ? (receipt?.applied ? 'applied' : 'unknown') : o.state === 'done' ? 'applied' : 'rejected',
          status: o.status ?? null, created_at: o.created_at, finished_at: o.finished_at ?? null,
          ...(o.state === 'pending' ? { recovered: !!receipt?.applied, receipt } : {}) };
      })),
      ...windows,
    };
  }

  async function execute(op: Operation, staff: string, principal: string, key: string, ticket: db.ISupportee, body: ActionRequest,
    org: OrgRef, admittedRequestId?: string) {
    const id = ticket.ticketId, version = body.version;
    const local = derivedUuid('ainok-ticket-op', principal, key);
    const board = (extra: Record<string, unknown>) => boardRequest(staff, { ...extra, id, version, key: local, actor: staffRef(staff) });
    if (op === 'note') {
      return { message: ((await board({ op: 'note', text: body.text })) as { message: string }).message };
    }
    if (op === 'transfer') {
      return { message: ((await board({ op: 'give', target: body.target })) as { message: string }).message };
    }
    if (version !== ticketVersion(ticket)) throw new WorkError('Заявка изменилась. Обновите контекст.');
    if (op === 'ai_handoff') {
      const policy = engineerPolicy();
      ai.requireEngineer(policy.enabled, 'feature_disabled');
      // Only this organization's configured references; another organization's resource looks unavailable.
      ai.requireEngineer(aiAllowed(org, { binding_id: body.binding_id, binding_version: body.binding_version }), 'binding_unavailable');
      const entry = (await readCatalog(policy.scope)).entries.find((b) => aiAllowed(org, b)
        && b.binding_id === body.binding_id && b.binding_version === body.binding_version);
      ai.requireEngineer(entry, 'binding_unavailable');
      const binding = ai.validateBinding(entry);
      await requireCatalogBinding(policy.scope, binding);
      // history stays empty. The server pins an allowlisted ticket-service snapshot (status + latest client message,
      // redacted, untrusted) into the task; it reaches the model only via support-conclusion-v2, never via v1.
      const input = ai.snapshotInput(body.goal, '', '');
      const ticketContext = await captureTicketContext(ticket);
      const current = (await store.read(id)).ai_engineer;
      // The Telegram canary entry carries the owner-admitted request id; the signed channel derives it from its key.
      const request_id = admittedRequestId ?? derivedUuid('ainok-ai-request', principal, key);
      const task_id = current ? current.task_id : derivedUuid('ainok-ai-task', principal, key);
      // The task carries its OrgRef: the bridge rechecks it against the ticket and staffAiBindings on every step.
      // Optional staff routing attributes of this authorized principal: pinned and bound into the task authority.
      const routing = body.routing === undefined ? undefined : ai.validateRoutingAttributes(body.routing);
      let job = await store.submit(id, staff, binding, input, { task_id, request_id }, undefined, org, ticketContext, routing);
      // Drain the ai.task_submitted audit outbox exactly as the bot worker does; the bridge only
      // hands out tasks without a pending projection. A failure here is left to the worker.
      try { job = (await store.repair(id)) ?? job; } catch { /* retried by the AI engineer worker */ }
      return { message: AI_HANDOFF_MESSAGE, ai_engineer: aiView(job) };
    }
    const fields = { base: body.base as number, cause: body.cause as string, actions: body.actions as string, check: body.check as string };
    if (op === 'resolution_draft') {
      const t = await visibility.freshTicket(ticket);
      if (!(t && ['open', 'waiting_user'].includes(t.status) && t.assigned_to
        && team.canManageTicket(staff, t.assigned_to, t.routing?.team_id))) throw new WorkError('Заявка изменилась или недоступна.');
      const token = 'ainok:' + local;
      const saved = await db.saveClaimedResolution({ mode: 'record', ticketId: id, token, actor_id: staff, base_version: fields.base,
        cause: fields.cause.trim() || 'Не указана', actions: fields.actions.trim(), check: fields.check.trim() });
      const mine = saved?.versions.find((v) => v.intent_token === token);
      if (!mine) throw new WorkError('Решение изменилось. Обновите контекст.');
      db.recordAnalyticsEventBestEffort('ticket.resolution_saved', id, staff, { version: mine.version, closure: false, source: 'ainok' });
      await refreshStaffCard(id);
      return { message: 'Черновик решения сохранён. Клиенту не отправлялся.', resolution_version: mine.version };
    }
    // close: confirm === true was enforced at the boundary; the original ticket number and history are kept.
    const message = await finishWork(staff, ticket, 'ainok:' + local, fields.actions, fields.base, fields.cause, fields.check,
      { notifyUser: false });
    await refreshStaffCard(id);
    return { message, ticket_id: id, number: `#T${String(id).padStart(6, '0')}`, client_notified: false };
  }

  /** Durable ledger, then the effect: one result per (principal, idempotency key), shared by every authenticated entry. */
  async function perform(a: Awaited<ReturnType<typeof authorize>>, body: ActionRequest, admittedRequestId?: string)
    : Promise<{ status: number; json: Record<string, unknown> }> {
    const op = body.op;
    const rkey = admittedRequestId ?? receiptKey(op, a.principal, body.idempotency_key);
    let ledgerKey: string | null = digest([a.principal, body.idempotency_key]);
    const ledger_id = ledgerKey;
    const requestDigest = digest([a.org, a.ticket.ticketId, body]);
    try {
      await AinokTicketOperation.create({ _id: ledgerKey, principal_ref: a.principal, org_id: a.org.id, ticket_id: a.ticket.ticketId,
        op, request_digest: requestDigest, receipt_key: rkey, state: 'pending',
        created_at: new Date() });
    } catch (err) {
      ledgerKey = null;
      if ((err as { code?: number }).code !== 11000) throw err;
      const prior = await AinokTicketOperation.findById(ledger_id).lean();
      if (!prior || prior.request_digest !== requestDigest) return deny(409, 'idempotency_key_conflict');
      // An outcome that was never recorded is UNKNOWN: report it with its ledger id, never repeat the effect.
      // Only this key's own immutable receipt may prove it applied (read-only; the ledger stays pending).
      if (prior.state === 'pending') {
        const receipt = await receiptOf(op, a.ticket.ticketId, a.staff, rkey);
        if (receipt?.applied) {
          return { status: 200, json: { schema_version: 1, op, ticket_id: a.ticket.ticketId, ledger_id, replayed: true, recovered: true, receipt } };
        }
        return { status: 409, json: { schema_version: 1, error: 'operation_outcome_unknown', ledger_id, ...(receipt ? { receipt } : {}) } };
      }
      // Deterministic: the recorded status and body, whatever the ticket looks like now.
      return { status: prior.status || 200, json: { ...(prior.result as object), replayed: true } };
    }
    try {
      let status = 200, result: Record<string, unknown>;
      try {
        result = { schema_version: 1, op, ticket_id: a.ticket.ticketId, ledger_id,
          ...(await execute(op, a.staff, a.principal, body.idempotency_key, a.ticket, body, a.org, admittedRequestId)) };
      } catch (error) {
        // Deterministic refusals of the delegated service (its own CAS/authority checks) are recorded exactly and
        // replayed unchanged. close may refuse after saving its resolution version: `resolution_saved` says so exactly.
        if (error instanceof WorkError) {
          status = 409; result = { schema_version: 1, error: 'conflict', message: error.message, ledger_id };
          // close: say machine-readably whether its resolution version was already saved under this exact intent token.
          if (op === 'close') result.resolution_saved = await savedResolution(a.ticket.ticketId, 'ainok:' + receiptKey(op, a.principal, body.idempotency_key));
        }
        else if (error instanceof ai.EngineerError) { status = 409; result = { schema_version: 1, error: error.code, ledger_id }; }
        else throw error;
      }
      await AinokTicketOperation.updateOne({ _id: ledgerKey, state: 'pending' },
        { $set: { state: status === 200 ? 'done' : 'rejected', status, result, finished_at: new Date() } });
      ledgerKey = null;
      return { status, json: result };
    } catch (error) {
      // After the ledger write, any other failure leaves the effect uncertain: say so, keep the record pending.
      if (ledgerKey) return { status: 503, json: { schema_version: 1, error: 'operation_outcome_unknown', ledger_id: ledgerKey } };
      throw error;
    }
  }

  router.get(PATH, async (req: any, res: any) => {
    try {
      const a = await authorize(await authenticate(req), 'tickets.context.read');
      if (Object.keys(req.query).length || a.raw.length) deny(400, 'invalid request');
      const result = await context(a.staff, a.ticket, a.org, a.principal);
      // Inventory verification and context assembly can race with a reassignment,
      // actor revocation or unlink. Re-read under current authority before returning a link.
      if ('windows_link' in result && result.windows_link) {
        const last = await authorize({ principal: a.principal, org: a.org, raw: a.raw, ticketId: a.ticket.ticketId },
          'tickets.context.read');
        const fresh = currentWindowsLink(last.ticket, last.org, last.staff);
        if (last.staff !== a.staff || !fresh || !same(fresh, result.windows_link)
          || ticketVersion(last.ticket) !== ticketVersion(a.ticket)
          || !team.canManageTicket(last.staff, last.ticket.assigned_to!, last.ticket.routing?.team_id)) {
          deny(409, 'ticket_changed');
        }
      }
      res.json(result);
    } catch (error) { respond(res, error); }
  });

  router.post(PATH, async (req: any, res: any) => {
    try {
      if (!PATH.exec(req.path) || PATH.exec(req.path)![3] !== 'actions' || Object.keys(req.query).length) deny(404, 'not found');
      // 1. Authenticate the exact bytes. 2. Validate every field. Neither touches RBAC, the ledger or the ticket.
      const auth = await authenticate(req);
      let body: ActionRequest;
      try { body = validateAction(JSON.parse(auth.raw.toString('utf8'))); }
      catch (error) {
        return res.status(400).json({ schema_version: 1, error: 'invalid_request',
          field: error instanceof InvalidRequest ? error.field : 'body' });
      }
      const op = body.op;
      // 3. Authorize this exact operation now (also on every replay: current RBAC wins over stored results).
      const a = await authorize(auth, OPERATION_PERMISSIONS[op]);
      // 4. Ledger, then the effect.
      const r = await perform(a, body);
      return res.status(r.status).json(r.json);
    } catch (error) { respond(res, error); }
  });
  /**
   * Telegram-authenticated entry for the ONE admitted canary v2 handoff. No HTTP route: the bot calls it from a staff
   * callback. The actor is the Telegram-verified sender (ctx.from.id) of that update, mapped through the same trusted
   * staffPrincipals map; it is never read from a request, a host file or another session. Then exactly the signed
   * channel's checks (central RBAC for tickets.ai_handoff.write on the ticket's own OrgRef, bot staff registry, exact
   * organization, visibility), the same ledger and the same ai_handoff effect, under the admission's request id.
   */
  async function telegramCanaryHandoff(telegramId: string, ticketId: number, versionTag: string) {
    if (!/^\d{1,20}$/.test(telegramId) || !Number.isSafeInteger(ticketId) || ticketId < 1) deny(403, 'forbidden');
    const admission = ai.canaryWindow(engineerPolicy(), Date.now());   // throws outside a valid canary window
    // Canary only, the exact admitted ticket and the exact admitted Telegram actor.
    if (!admission || admission.ticket_id !== ticketId || admission.requested_by !== telegramId) deny(403, 'forbidden');
    const mapped = [...principals].filter(([, tg]) => tg === telegramId).map(([p]) => p);
    if (mapped.length !== 1) deny(403, 'forbidden');                  // unmapped or ambiguous: no delegation
    // The button is bound to THIS admission window before anything else, replay included: a button shown under an
    // earlier admission or an earlier window of the same request id (same ticket state) never starts or replays a newer one.
    if (typeof versionTag !== 'string' || !/^[0-9a-f]{32}$/.test(versionTag)
      || versionTag.slice(0, 16) !== telegramAdmissionTag(admission)) {
      throw new WorkError('Заявка изменилась. Обновите карточку.');
    }
    const ticket = await db.getTicketById(ticketId, null);
    let org: OrgRef;
    try { org = parseOrgRef((ticket as any)?.organization_ref, sourceInstance); } catch { return deny(404, 'not found'); }
    // Only a manual ticket with no client of any kind: the actual recipient must be the synthetic manual one, and no
    // linked client profile or external contact may exist. Anything else fails closed, replay included.
    if (!telegramCanaryTicketEligible(ticket)) deny(409, 'canary_ticket_ineligible');
    const a = await authorize({ principal: mapped[0], org, raw: Buffer.alloc(0), ticketId }, 'tickets.ai_handoff.write');
    if (a.staff !== telegramId || !telegramCanaryTicketEligible(a.ticket)) deny(403, 'forbidden');
    const key = derivedUuid('ainok-telegram-handoff', admission.request_id);
    // A repeated press of THIS admission's button after the recorded result replays it (the handoff moved the version).
    const ledger_id = digest([a.principal, key]);
    const prior = await AinokTicketOperation.findById(ledger_id).lean();
    // Before disclosing anything, the stored record must be THIS operation: same actor, organization, ticket, op and
    // admission request. Anything else is a collision and is refused without detail.
    if (prior && (prior._id !== ledger_id || prior.principal_ref !== a.principal || prior.org_id !== a.org.id
      || prior.ticket_id !== ticketId || prior.op !== 'ai_handoff' || prior.receipt_key !== admission.request_id)) {
      return deny(409, 'idempotency_key_conflict');
    }
    if (prior && prior.state !== 'pending') return { status: prior.status || 200, json: { ...(prior.result as object), replayed: true } };
    // Revision 2 (explicit new owner admission after an expired stale first v2): only the exact successor shape, same
    // OrgRef, never a request id that any ledger record or archived revision already spent. Revision 1 is unchanged.
    // This admission's own request already on the ticket goes to perform(): ledger/receipt replay, never a new effect.
    if (admission.revision !== 1 && (a.ticket as any).ai_engineer?.request_id !== admission.request_id) {
      // The old task snapshot is distinct from ticket.organization_ref parsed above.
      const previousOrg = (a.ticket as any).ai_engineer?.org_ref;
      if (!telegramCanaryRevisionEligible(a.ticket, admission, Date.now())
        || !previousOrg || digest(previousOrg) !== digest(org)) deny(409, 'canary_revision_ineligible');
      if (await AinokTicketOperation.exists({ receipt_key: admission.request_id, _id: { $ne: digest([a.principal, key]) } })
        || await engineerRequestArchived(engineerPolicy().scope, admission.request_id)) deny(409, 'canary_request_spent');
    }
    // A pending record of this same operation means the effect may already have moved the ticket version: report the
    // outcome as unknown (no receipt, no retry, no write) instead of a stale-version refusal; never re-enter perform().
    if (prior && prior.state === 'pending') {
      return { status: 409, json: { schema_version: 1, error: 'operation_outcome_unknown', ledger_id } };
    }
    // The confirmation button names the ticket version and admission it was shown for: anything else is stale.
    const version = ticketVersion(a.ticket);
    if (versionTag !== telegramVersionTag(version, admission)) throw new WorkError('Заявка изменилась. Обновите карточку.');
    const body = validateAction({ op: 'ai_handoff', idempotency_key: key,
      version, goal: TELEGRAM_CANARY_GOAL, binding_id: admission.binding_id, binding_version: admission.binding_version });
    return perform(a, body, admission.request_id);
  }

  /**
   * Telegram-authenticated READ of the ticket's existing AI result, for the private staff card. No HTTP route, no
   * ledger, no repair, no store write, no canary window, no AI enable flag: it grants exactly what GET /context already
   * grants (central tickets.context.read on the ticket's own OrgRef, bot staff registry, visibility), narrowed further to
   * the operator who requested the task and still owns the ticket under the same owner/epoch/scope/OrgRef. Staleness is
   * reported (`current`), never repaired or hidden; the caller must not offer any action from this result.
   */
  async function telegramResultView(telegramId: string, ticketId: number) {
    if (typeof telegramId !== 'string' || !/^\d{1,20}$/.test(telegramId) || !Number.isSafeInteger(ticketId) || ticketId < 1) deny(403, 'forbidden');
    const mapped = [...principals].filter(([, tg]) => tg === telegramId).map(([p]) => p);
    if (mapped.length !== 1) deny(403, 'forbidden');
    const first = await db.getTicketById(ticketId, null);
    let org: OrgRef;
    try { org = parseOrgRef((first as any)?.organization_ref, sourceInstance); } catch { return deny(404, 'not found'); }
    const a = await authorize({ principal: mapped[0], org, raw: Buffer.alloc(0), ticketId }, 'tickets.context.read');
    if (a.staff !== telegramId) deny(403, 'forbidden');
    // Fresh read of the stored task; the authorized ticket and this read must describe the same owner/epoch/status.
    const t = await store.read(ticketId) as any, job: ai.EngineerTask | null = t?.ai_engineer ?? null;
    if (!job) deny(404, 'task_missing');
    let freshOrg: OrgRef;
    try { freshOrg = parseOrgRef(t.organization_ref, sourceInstance); } catch { return deny(404, 'not found'); }
    if (t.ticketId !== ticketId || !sameOrgRef(freshOrg, org) || !visibility.canViewTicket(telegramId, t)
      || !team.getStaffRole(telegramId) || !team.canPerformAction(telegramId, 'reply') || t.ai_banned) deny(403, 'forbidden');
    const before = a.ticket.ai_engineer;
    if (!before || before.request_id !== job.request_id || before.version !== job.version
      || before.revision !== job.revision || ticketVersion(a.ticket) !== ticketVersion(t)) deny(409, 'ticket_changed');
    const owner = t.assigned_to ?? null, epoch = t.ai_epoch ?? 0;
    if (owner !== (a.ticket.assigned_to ?? null) || epoch !== ((a.ticket as any).ai_epoch ?? 0) || t.status !== a.ticket.status) deny(409, 'ticket_changed');
    let taskOrg: OrgRef | null = null;
    try { taskOrg = job.org_ref ? parseOrgRef(job.org_ref, sourceInstance) : null; } catch { taskOrg = null; }
    if (!job.ticket_context || !taskOrg || !sameOrgRef(taskOrg, org)                       // v2 result of THIS organization
      || job.ticket_id !== ticketId || job.scope !== engineerPolicy().scope              // same deployment scope
      || job.requested_by !== telegramId || job.expected_owner !== owner
      || (owner !== null && owner !== telegramId)) deny(403, 'forbidden');
    let historical = false;
    if (job.ticket_epoch !== epoch) {
      // A changed epoch alone never grants anything. Only a completed Telegram v2 result whose exact successful ledger
      // record and unchanged ticket prove it belongs to this reader, with the AI switched off, is shown as history.
      if (!await retainedTelegramResult(mapped[0], telegramId, org, t, job, epoch)) deny(409, 'ticket_changed');
      // Fresh repeated authorization and re-read: nothing may have moved while the evidence was read.
      const again = await authorize({ principal: mapped[0], org, raw: Buffer.alloc(0), ticketId }, 'tickets.context.read');
      const t2 = await store.read(ticketId) as any;
      let org2: OrgRef | null = null;
      try { org2 = parseOrgRef(t2?.organization_ref, sourceInstance); } catch { org2 = null; }
      if (again.staff !== telegramId || !org2 || !sameOrgRef(org2, org) || ticketVersion(again.ticket) !== ticketVersion(t)
        || ticketVersion(t2) !== ticketVersion(t) || !same(t2.ai_engineer, job) || (t2.ai_epoch ?? 0) !== epoch
        || (t2.assigned_to ?? null) !== owner || t2.status !== t.status || t2.ai_banned !== false
        || !visibility.canViewTicket(telegramId, t2)) deny(409, 'ticket_changed');
      historical = true;
    }
    if (!job.conclusion || !job.summarizer_receipt || job.projection_pending || job.continuation
      || job.execution_allowed !== false || !['awaiting_operator', 'handed_off', 'stale'].includes(job.state)) deny(404, 'not_ready');
    return { revision: job.revision, version: job.version,
      state: job.state, failure_code: job.failure_code ?? null,
      current: !historical && job.state !== 'stale' && ai.current(job, t, engineerPolicy()), historical,
      conclusion: job.conclusion };
  }

  /** Match the exact persisted success response for a single Telegram revision. */
  function recordedHandoff(principal: string, org: OrgRef, job: ai.EngineerTask, records: unknown[]): boolean {
    if (records.length !== 1 || !job.ticket_context || !job.binding) return false;
    const ledgerId = digest([principal, derivedUuid('ainok-telegram-handoff', job.request_id)]);
    const r = records[0] as any, res = r.result, v = res?.ai_engineer;
    const created = r.created_at instanceof Date ? r.created_at.getTime() : NaN;
    const finished = r.finished_at instanceof Date ? r.finished_at.getTime() : NaN;
    if (!exactKeys(r, LEDGER_KEYS) || r._id !== ledgerId || r.principal_ref !== principal || r.org_id !== org.id
      || r.ticket_id !== job.ticket_id || r.op !== 'ai_handoff' || r.state !== 'done' || r.status !== 200
      || r.receipt_key !== job.request_id || typeof r.request_digest !== 'string' || !/^[0-9a-f]{64}$/.test(r.request_digest)
      || !(created <= job.created_at && job.created_at <= finished)) return false;
    if (!exactKeys(res, LEDGER_RESULT_KEYS) || res.schema_version !== 1 || res.op !== 'ai_handoff' || res.ticket_id !== job.ticket_id
      || res.ledger_id !== ledgerId || res.message !== AI_HANDOFF_MESSAGE) return false;
    if (!exactKeys(v, LEDGER_VIEW_KEYS) || v.request_id !== job.request_id || v.revision !== job.revision || v.state !== 'summarizing'
      || v.failure_code !== null || v.execution_allowed !== false || v.conclusion !== null || v.customer_reply_draft !== null
      || v.binding !== job.binding.display_label
      || !exactKeys(v.evidence, ['source', 'infrastructure_checked', 'context_captured_at']) || v.evidence.source !== 'ticket_service_only'
      || v.evidence.infrastructure_checked !== false || v.evidence.context_captured_at !== job.ticket_context.captured_at) return false;
    return true;
  }

  /**
   * Evidence for reading a retained result after the AI was switched off (its task epoch no longer matches). Read-only.
   * Requires all of: AI disabled (no canary); a completed, receipted v2 revision 1/2 now stale/authority_changed with no
   * lease, projection, continuation or draft; the reader is requester = expected owner = current owner and may still
   * manage it; the ticket is manual, unlinked, not banned, active, in the status pinned at the task's start; no ownership,
   * status, visibility, client-link or organization change since the task started; no pending ledger operation on the
   * ticket; one successful ai_handoff record per revision on the ticket; exactly one ledger record for this request id,
   * which is the Telegram handoff record of this principal (derived key), organization, ticket, request and revision,
   * with the exact recorded response; and the archive holds exactly this task. Anything else: false.
   */
  async function retainedTelegramResult(principal: string, telegramId: string, org: OrgRef, t: any, job: ai.EngineerTask,
    epoch: number): Promise<boolean> {
    const policy = engineerPolicy();
    if (policy.enabled !== false || policy.canary) return false;
    if (!Number.isSafeInteger(job.ticket_epoch) || job.ticket_epoch < 0 || !Number.isSafeInteger(epoch) || epoch !== job.ticket_epoch + 1) return false;
    if (!(job.revision === 1 || job.revision === 2) || job.state !== 'stale' || job.failure_code !== 'authority_changed'
      || job.requested_by !== telegramId || job.expected_owner !== telegramId || (t.assigned_to ?? null) !== telegramId
      || job.collector !== null || job.summarizer !== null || job.continuation !== null || job.projection_pending !== null
      || job.checks !== null || job.collector_receipt !== null || typeof job.summarizer_receipt !== 'string' || !job.summarizer_receipt
      || !job.conclusion || job.execution_allowed !== false || !(job.attempts === 1 || job.attempts === 2)
      || !Number.isSafeInteger(job.created_at) || !job.binding) return false;
    let pinned: ai.TicketContext;
    try {
      pinned = ai.validateTicketContext(job.ticket_context, job.created_at);
      if (!same(ai.validateConclusion(job.conclusion, job), job.conclusion)) return false;
    } catch { return false; }
    if (t.status !== pinned.ticket_status || !telegramCanaryTicketEligible(t) || t.ai_banned !== false
      || t.ai_engineer_draft != null || !team.canManageTicket(telegramId, t.assigned_to, t.routing?.team_id)) return false;
    if (auditSince(t.organization_audit, job.created_at) || auditSince(t.client_link_audit, job.created_at)) return false;
    // The operation has only org_id. Bind its request to the original full OrgRef (including instance)
    // using the task authority recorded at submission and independently checked against the archive below.
    const expectedAuthority = ai.digest({ ticket_id: t.ticketId, epoch: job.ticket_epoch, owner: telegramId,
      actor: telegramId, binding: job.binding, request_id: job.request_id, revision: job.revision,
      policy: job.policy_fingerprint, expires_at: job.expires_at, org_ref: org, ticket_context_digest: ai.digest(pinned) });
    if (job.authority_digest !== expectedAuthority) return false;
    const [records, done, pending, moved] = await Promise.all([
      AinokTicketOperation.find({ receipt_key: job.request_id }).limit(2).lean(),
      AinokTicketOperation.countDocuments({ ticket_id: t.ticketId, op: 'ai_handoff', state: 'done' }),
      AinokTicketOperation.exists({ ticket_id: t.ticketId, state: 'pending' }),
      db.AnalyticsEvent.exists({ ticketId: t.ticketId, type: { $in: AUTHORITY_EVENTS }, timestamp: { $gte: new Date(job.created_at) } }),
    ]);
    if (records.length !== 1 || pending || moved || done !== job.revision) return false;
    if (!recordedHandoff(principal, org, job, records)) return false;
    try {
      if (job.revision === 2) {
        const first = await readEngineerRevision(policy.scope, t.ticketId, job.task_id, 1);
        if (!first || first.revision !== 1 || first.request_id === job.request_id || !same(first.org_ref, job.org_ref)
          || first.ticket_id !== t.ticketId || first.task_id !== job.task_id || first.requested_by !== telegramId
          || first.expected_owner !== telegramId || first.conclusion || first.summarizer_receipt) return false;
        const prior = await AinokTicketOperation.find({ receipt_key: first.request_id }).limit(2).lean();
        if (!recordedHandoff(principal, org, first as ai.EngineerTask, prior)) return false;
      }
      const mine = await readEngineerRevision(policy.scope, t.ticketId, job.task_id, job.revision);
      if (!mine || mine.request_id !== job.request_id || !same(mine, ai.archiveSnapshot(job))) return false;
    } catch { return false; }
    return true;
  }

  /**
   * PR93 PL09 host primitive (no HTTP route): link/unlink ONE open, visible, manageable ticket of the request's
   * organization to an Inventory Windows asset + installation. The trusted in-process staff application passes the
   * principal it authenticated; rights come only from current central RBAC (existing tickets.ai_handoff.write, deep
   * diagnostic), the bot staff registry and canManageTicket, never from the body. Link targets must be confirmed by
   * the injected Inventory verifier for the same OrgRef. One CAS write with local audit; any doubt fails closed.
   */
  async function windowsTicketLink(principal: unknown, ticketId: unknown, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    try {
      if (!windowsLink) deny(503, 'feature_disabled');
      if (typeof principal !== 'string' || typeof ticketId !== 'number' || !Number.isSafeInteger(ticketId) || ticketId < 1) deny(403, 'forbidden');
      const field = windowsLinkRequestError(body);
      if (field) return { status: 400, json: { schema_version: 1, error: 'invalid_request', field } };
      const req = body as WindowsLinkRequest;
      let org: OrgRef;
      try { org = parseOrgRef({ authority: 'support-bot', instance: sourceInstance, id: req.org_id }, sourceInstance); }
      catch { return deny(400, 'invalid request'); }
      const check = async () => {
        const a = await authorize({ principal: principal as string, org, raw: Buffer.alloc(0), ticketId: ticketId as number },
          'tickets.ai_handoff.write');
        const t = a.ticket;
        if (!['open', 'waiting_user'].includes(t.status) || !t.assigned_to
          || !team.canManageTicket(a.staff, t.assigned_to, t.routing?.team_id)) deny(403, 'forbidden');
        if (req.version !== ticketVersion(t) || req.ai_epoch !== (t.ai_epoch ?? 0)
          || req.org_binding_version !== (t.organization_binding_version ?? 0)
          || req.expected_link_revision !== (t.windows_link_revision ?? 0)) deny(409, 'ticket_changed');
        return a;
      };
      let a = await check();
      // Unlink acts on the raw stored link (a stale, hidden link can still be removed). "Unchanged" on link compares
      // only against the link that is currently valid and visible: a stale link (e.g. after an ai_epoch change) must
      // not block an explicit fresh re-link, which then passes every check below like any other link.
      const prior = a.ticket.windows_link;
      if (req.op === 'unlink' && !prior) deny(409, 'not_linked');
      const sameAsCurrent = (t: typeof a.ticket, staff: typeof a.staff) => {
        const current = currentWindowsLink(t, org, staff);
        return !!current && current.asset_id === req.asset_id && current.installation_id === req.installation_id
          && current.symptom === req.symptom;
      };
      if (req.op === 'link') {
        if (sameAsCurrent(a.ticket, a.staff)) deny(409, 'unchanged');
        // Another organization's asset and an unknown one are indistinguishable. Inventory is asked for the principal
        // that authorize() admitted just now (never the body, never a Telegram ID), operation 'link'.
        if (!await inventoryConfirms(windowsLink.inventory, org, req.asset_id as string, req.installation_id as string,
          a.principal, 'link')) {
          deny(409, 'asset_unavailable');
        }
        // Inventory is a separate source: re-check current authority and the same ticket version after waiting for it.
        const again = await check();
        if (again.staff !== a.staff || ticketVersion(again.ticket) !== ticketVersion(a.ticket)) deny(409, 'ticket_changed');
        if (sameAsCurrent(again.ticket, again.staff)) deny(409, 'unchanged');
        a = again;
      }
      const changed = await writeWindowsLink(a.ticket, org, a.staff, req);
      if (!changed) deny(409, 'ticket_changed');
      return { status: 200, json: { schema_version: 1, op: req.op, ticket_id: ticketId,
        link_revision: changed.windows_link_revision, linked: req.op === 'link' } };
    } catch (error) {
      if (error instanceof GatewayError) return { status: error.status, json: { schema_version: 1, error: error.code } };
      return { status: 503, json: { schema_version: 1, error: 'source unavailable' } };
    }
  }

  router.use((_req: any, res: any) => fail(res, 404, 'not found'));
  router.windowsTicketLink = windowsTicketLink;
  router.telegramCanaryHandoff = telegramCanaryHandoff;
  router.telegramResultView = telegramResultView;
  return router;
}

/** Fixed, server-owned goal of the canary handoff: the button carries no free text. */
export const TELEGRAM_CANARY_GOAL = 'Подготовь внутренний черновик по заявке. Клиенту ничего не отправлять.';
/** The admission window a confirmation is bound to: request id AND its exact issued/expiry instants. */
export type TelegramAdmissionWindow = Pick<ai.CanaryAdmission, 'request_id' | 'issued_at' | 'expires_at'>;
/**
 * Short stamp of one canary admission WINDOW. A renewed window for the same logical request reuses its request id,
 * so the stamp also covers issued_at/expires_at: a prompt shown in an earlier window never confirms a later one.
 */
export function telegramAdmissionTag(window: TelegramAdmissionWindow): string {
  return createHash('sha256').update(JSON.stringify(['ainok-telegram-admission', window.request_id,
    window.issued_at, window.expires_at])).digest('hex').slice(0, 16);
}
/**
 * Callback-safe stamp (32 hex; Telegram callback_data is limited to 64 bytes) of a ticket version under one admission
 * window: the window stamp, then a stamp of (ticket version, request id, issued_at, expires_at).
 */
export function telegramVersionTag(version: string, window: TelegramAdmissionWindow): string {
  return telegramAdmissionTag(window) + createHash('sha256').update(JSON.stringify(['ainok-telegram-version', version,
    window.request_id, window.issued_at, window.expires_at])).digest('hex').slice(0, 16);
}
/** The canary handoff runs only on a manual ticket whose actual recipient cannot be delivered to and has no client. */
export function telegramCanaryTicketEligible(ticket: unknown): boolean {
  const t = ticket as { messenger?: unknown; userid?: unknown; linked_client_id?: unknown; external_contact?: unknown } | null;
  return !!t && t.messenger === MANUAL_MESSENGER && typeof t.userid === 'string' && t.userid.startsWith(MANUAL_USER_PREFIX)
    && t.linked_client_id == null && t.external_contact == null;
}
/**
 * Whether the ticket's AI state admits this canary admission's revision: revision 1 needs no task at all; revision 2
 * needs exactly the successor shape of ai.canaryRevisionTwoAllowed and no AI note draft on the ticket. Pure; the
 * gateway additionally checks OrgRef and spent request ids, the store re-checks the job rule under CAS.
 */
export function telegramCanaryRevisionEligible(ticket: unknown,
  admission: Pick<ai.CanaryAdmission, 'revision' | 'request_id' | 'requested_by' | 'ticket_id' | 'deployment_scope'>, now: number): boolean {
  const t = ticket as { ticketId?: unknown; ai_engineer?: ai.EngineerTask | null; ai_engineer_draft?: unknown } | null;
  return !!t && t.ticketId === admission.ticket_id && t.ai_engineer_draft == null
    && ai.canaryRevisionTwoAllowed(t.ai_engineer ?? null, admission, now);
}

function respond(res: any, error: unknown) {
  if (error instanceof GatewayError) return fail(res, error.status, error.code);
  if (error instanceof WorkError || error instanceof ai.EngineerError) return fail(res, 409, 'conflict');
  // Never forward Mongo errors, stack traces or private state.
  return fail(res, 503, 'source unavailable');
}
